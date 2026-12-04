import { Prisma, type Event } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { calendarDateIn } from "@/lib/registration-forms";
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
 *
 * **Promo codes are copied INACTIVE.** A code is a credential: a private 100% comp code shared
 * in last run's WhatsApp group would otherwise be valid again, with a refilled redemption cap,
 * on the new run. The organizer switches on the ones they want.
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

/** Typed against `Event`, so a typo in the list below is a compile error rather than a no-op. */
type EventColumn = keyof Event;

/**
 * Event columns that are NOT copied. This is a **denylist on purpose**: a column added to
 * `Event` later (a new setting, a new default) is carried over automatically, instead of being
 * silently dropped by an allowlist nobody remembered to extend. The cost is that a future
 * column which must not be copied has to be added here.
 *
 * **The rule: holder-only links and credentials never travel to a new run.** Anything that
 * grants access to people who held a ticket for the previous run, or reveals them to the next
 * run's buyers, is excluded. A group link is therefore the opposite of "copy automatically":
 * copying it would put the next run's buyers into the last run's chat and show them its members'
 * phone numbers. Anything identity-shaped or derived goes here too.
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
  // Revealed only to ticket holders: the previous run's meeting link is not this run's.
  "onlineUrl",
  // Holder-only chat group: copying it joins new buyers to the old group.
  "attendeeGroupUrl",
] as const satisfies readonly EventColumn[];

const MAX_SLUG_ATTEMPTS = 25;
// Slug limit is 80. Reserve 11 for "-YYYY-MM-DD" and 3 for a "-NN" collision suffix, so neither
// can be truncated away by a long title.
const TITLE_PART_MAX = 66;

function shiftDate(d: Date | null, deltaMs: number): Date | null {
  return d ? new Date(d.getTime() + deltaMs) : null;
}

async function pickSlug(base: string): Promise<string | null> {
  for (let i = 1; i <= MAX_SLUG_ATTEMPTS; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`; // base <= 77 chars: suffix fits in 80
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

  // A copy must never hold a value the create/update routes would refuse. An explicit short
  // `endsAt` can strand shifted dates after the event: `deadlineWithinEvent` requires
  // registrationClosesAt <= endsAt (inclusive); tier windows need salesEnd > salesStart.
  const clampToEnd = (d: Date | null): Date | null =>
    d && d.getTime() > endsAt.getTime() ? endsAt : d;
  const tierWindow = (t: { salesStartAt: Date | null; salesEndAt: Date | null }) => {
    const end = clampToEnd(shiftDate(t.salesEndAt, delta));
    let start = shiftDate(t.salesStartAt, delta);
    // A window opening at or after the end could never sell; keep it a valid (start < end)
    // window a minute before the end instead of an inverted one.
    const latest = end ?? endsAt;
    if (start && start.getTime() >= latest.getTime()) {
      start = new Date(latest.getTime() - 60_000);
    }
    return { salesStartAt: start, salesEndAt: end };
  };

  const title = input.title?.trim() || source.title;
  // The slug date is the event's own calendar day, not the UTC one: 00:30 IST on 1 Nov is
  // 31 Oct in UTC. `calendarDateIn` is what checkout uses for the same question.
  const localDay = calendarDateIn(startsAt, source.timezone);
  // A title in another script ("दिवाली मेला") or a very short one ("AI!") slugifies to nothing
  // usable. Never refuse a duplicate over that: fall back to the source slug, stripped of the
  // date and collision suffixes a previous duplicate appended, and finally to "event".
  const clean = (s: string) => s.slice(0, TITLE_PART_MAX).replace(/-+$/g, "");
  let titlePart = clean(slugify(title));
  if (titlePart.length < 3) {
    titlePart = clean(source.slug.replace(/(-\d{4}-\d{2}-\d{2})(-\d+)?$/, "").replace(/-\d+$/, ""));
  }
  if (titlePart.length < 3) titlePart = "event";
  const baseSlug = `${titlePart}-${localDay}`;

  // Copy the event row minus the denylist. Relation arrays are stripped first.
  const {
    ticketTypes: sourceTiers,
    fields: sourceFields,
    promoCodes: sourcePromos,
    ...scalars
  } = source;
  const eventData: Record<string, unknown> = { ...scalars };
  for (const key of EVENT_NOT_COPIED) delete eventData[key];
  // The IntelliForge gateway was retired for new choices on 2026-12-04 (`GATEWAY_RETIRED`). A
  // straggler still on it may be duplicated, and a copy is a NEW event, so it lands on Direct UPI
  // like every migrated event. The copy is a DRAFT; publishing it still requires a collection VPA.
  if (eventData.paymentMode === "GATEWAY") eventData.paymentMode = "UPI_VPA";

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
            registrationClosesAt: clampToEnd(shiftDate(source.registrationClosesAt, delta)),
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
              // quantityHeld/quantitySold are left to their column defaults (0): only
              // src/lib/inventory.ts may write the counters, and a test greps for it.
              quantityTotal: t.quantityTotal,
              minPerOrder: t.minPerOrder,
              maxPerOrder: t.maxPerOrder,
              ...tierWindow(t),
              hidden: t.hidden,
              inviteOnly: t.inviteOnly,
              minAgeYears: t.minAgeYears,
              includesMeal: t.includesMeal,
            },
            select: { id: true },
          });
          idMap.set(t.id, tier.id);
        }

        // Questions and promos need no ids back, so each is one statement instead of one Neon
        // round trip per row.
        const fieldRows: Prisma.RegistrationFieldCreateManyInput[] = [];
        for (const f of sourceFields) {
          // A stale id would scope a question to a tier on another event. A scoped id whose
          // tier was archived (so not copied) is dropped; if that empties the list the question
          // would silently widen to every tier, so it is skipped instead.
          const remapped = f.ticketTypeIds.flatMap((id) => {
            const mapped = idMap.get(id);
            return mapped ? [mapped] : [];
          });
          if (f.ticketTypeIds.length > 0 && remapped.length === 0) continue;
          fieldRows.push({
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
          });
        }
        if (fieldRows.length > 0) await tx.registrationField.createMany({ data: fieldRows });

        if (sourcePromos.length > 0) {
          await tx.promoCode.createMany({
            data: sourcePromos.map((p) => ({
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
              // Always off: a code shared with last run's crew (CREW100) must not become
              // valid again, with a refilled cap, on this run. The organizer re-enables it.
              active: false,
            })),
          });
        }

        return created.id;
        // Tiers stay one round trip each (their new ids remap the questions), so the default 5s
        // interactive timeout is tight over Neon. A half-copied event is worse than a slow one.
      }, { timeout: 20_000, maxWait: 10_000 });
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
