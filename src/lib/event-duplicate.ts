import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { slugify } from "@/lib/validations";

/**
 * Duplicate an event: the same trip run again next weekend, without rebuilding its tiers,
 * questions and promo codes by hand.
 *
 * Callable from a route, a script or a cron unchanged -- no Request objects in here.
 *
 * **What is copied is configuration. What is never copied is anything that happened.** Orders,
 * tickets, holds, transfers, refunds, settlements, notification logs and invites belong to the
 * source event's history and are not touched.
 *
 * One `$transaction` is fine here: this is not the money path, nothing takes a tier lock, and a
 * half-duplicated event (tiers without their questions) is worse than none.
 */

export type DuplicateEventInput = {
  orgId: string;
  sourceEventId: string;
  startsAt: Date;
  endsAt?: Date | null;
  title?: string | null;
};

export type DuplicateEventResult =
  | { ok: true; eventId: string }
  | { ok: false; code: "NOT_FOUND" | "INVALID_INPUT" | "SLUG_EXHAUSTED"; error: string };

/**
 * Event columns that are NOT copied. This is a **denylist on purpose**: a column added to
 * `Event` later (a group URL, a new setting) is carried over automatically, instead of being
 * silently dropped by an allowlist nobody remembered to extend. The cost is that a future
 * column which must not be copied has to be added here -- so anything credential-shaped,
 * identity-shaped or derived goes on this list, and the test asserts the ones that matter.
 */
export const EVENT_NOT_COPIED = [
  "id", // new row
  "orgId", // set explicitly from the caller, never from the source row
  "slug", // globally unique public URL
  "status", // always DRAFT: a duplicate is never live until somebody publishes it
  "publishedAt",
  "cancelledAt",
  "createdAt",
  "updatedAt",
  // A door PIN is a shared credential handed to volunteers for ONE event. Copying the hash
  // would let last month's volunteers scan this month's door.
  "scannerPinHash",
  "scannerPinSetAt",
] as const;

const MAX_SLUG_ATTEMPTS = 25;

function shiftDate(d: Date | null, deltaMs: number): Date | null {
  return d ? new Date(d.getTime() + deltaMs) : null;
}

async function pickSlug(base: string): Promise<string | null> {
  for (let i = 1; i <= MAX_SLUG_ATTEMPTS; i++) {
    const candidate = i === 1 ? base : `${base.slice(0, 74)}-${i}`;
    const taken = await prisma.event.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
  return null;
}

export async function duplicateEvent(input: DuplicateEventInput): Promise<DuplicateEventResult> {
  const { orgId, sourceEventId } = input;

  // Org-scoped read: a source in another organization is indistinguishable from a missing one.
  const source = await prisma.event.findFirst({
    where: { id: sourceEventId, orgId },
    include: {
      ticketTypes: { where: { archivedAt: null }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
      fields: { where: { archivedAt: null }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
      promoCodes: { where: { orgId }, orderBy: { id: "asc" } },
    },
  });
  if (!source) return { ok: false, code: "NOT_FOUND", error: "Event not found" };

  const startsAt = input.startsAt;
  const duration = source.endsAt.getTime() - source.startsAt.getTime();
  const endsAt = input.endsAt ?? new Date(startsAt.getTime() + duration);
  if (!(endsAt.getTime() > startsAt.getTime())) {
    return { ok: false, code: "INVALID_INPUT", error: "The event must end after it starts" };
  }
  const delta = startsAt.getTime() - source.startsAt.getTime();

  const title = input.title?.trim() || source.title;
  const baseSlug = slugify(`${title} ${startsAt.toISOString().slice(0, 10)}`);
  if (baseSlug.length < 3) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      error: "Choose a title with at least 3 letters or numbers",
    };
  }

  // Copy the event row minus the denylist. Relation arrays are stripped first.
  const {
    ticketTypes: sourceTiers,
    fields: sourceFields,
    promoCodes: sourcePromos,
    ...scalars
  } = source;
  const eventData: Record<string, unknown> = { ...scalars };
  for (const key of EVENT_NOT_COPIED) delete eventData[key];

  // The slug check is a read, so two simultaneous duplicates can race to the same candidate;
  // the unique index decides and the loser retries with the next suffix.
  for (let attempt = 0; attempt < 3; attempt++) {
    const slug = await pickSlug(baseSlug);
    if (!slug) break;
    try {
      const eventId = await prisma.$transaction(async (tx) => {
        const created = await tx.event.create({
          data: {
            ...(eventData as Omit<
              Prisma.EventUncheckedCreateInput,
              "orgId" | "slug" | "title" | "startsAt" | "endsAt"
            >),
            orgId,
            slug,
            title,
            status: "DRAFT",
            startsAt,
            endsAt,
            registrationClosesAt: shiftDate(source.registrationClosesAt, delta),
          },
          select: { id: true },
        });

        // Tiers one at a time: the new ids are needed to remap the questions scoped to them.
        const idMap = new Map<string, string>();
        for (const t of sourceTiers) {
          const tier = await tx.ticketType.create({
            data: {
              eventId: created.id,
              name: t.name,
              description: t.description,
              pricePaise: t.pricePaise,
              sortOrder: t.sortOrder,
              groupName: t.groupName,
              groupSortOrder: t.groupSortOrder,
              quantityTotal: t.quantityTotal,
              quantityHeld: 0,
              quantitySold: 0,
              minPerOrder: t.minPerOrder,
              maxPerOrder: t.maxPerOrder,
              salesStartAt: shiftDate(t.salesStartAt, delta),
              salesEndAt: shiftDate(t.salesEndAt, delta),
              hidden: t.hidden,
              inviteOnly: t.inviteOnly,
              minAgeYears: t.minAgeYears,
              includesMeal: t.includesMeal,
            },
            select: { id: true },
          });
          idMap.set(t.id, tier.id);
        }

        for (const f of sourceFields) {
          // A stale id would scope a question to a tier on another event. A scoped id whose
          // tier was archived (so not copied) is dropped; if that empties the list the question
          // would silently widen to every tier, so it is skipped instead.
          const remapped = f.ticketTypeIds.flatMap((id) => {
            const mapped = idMap.get(id);
            return mapped ? [mapped] : [];
          });
          if (f.ticketTypeIds.length > 0 && remapped.length === 0) continue;
          await tx.registrationField.create({
            data: {
              eventId: created.id,
              label: f.label,
              helpText: f.helpText,
              type: f.type,
              scope: f.scope,
              required: f.required,
              sortOrder: f.sortOrder,
              options: f.options ?? Prisma.JsonNull,
              maxLength: f.maxLength,
              semantic: f.semantic,
              optionLimits: f.optionLimits ?? Prisma.JsonNull,
              ticketTypeIds: remapped,
            },
          });
        }

        for (const p of sourcePromos) {
          await tx.promoCode.create({
            data: {
              orgId,
              eventId: created.id,
              code: p.code,
              type: p.type,
              valuePaise: p.valuePaise,
              valueBps: p.valueBps,
              minQuantity: p.minQuantity,
              maxRedemptions: p.maxRedemptions,
              redemptions: 0,
              startsAt: shiftDate(p.startsAt, delta),
              endsAt: shiftDate(p.endsAt, delta),
              active: p.active,
            },
          });
        }

        return created.id;
      });
      return { ok: true, eventId };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue;
      throw err;
    }
  }
  return {
    ok: false,
    code: "SLUG_EXHAUSTED",
    error: "Could not find a free URL for this event - give it a different title",
  };
}
