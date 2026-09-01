import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  firstIssueMessage,
  nullable,
  tierCreateSchema,
  tierUpdateSchema,
} from "@/lib/validations";
import { tierCapacityConflictMessage, toTierDto, type TierDto } from "@/app/api/_dto";

/**
 * POST  /api/events/[id]/tiers — create a TicketType. MANAGER+.
 * PATCH /api/events/[id]/tiers — edit one, identified by `id` in the body. MANAGER+.
 *
 * **`quantityHeld` and `quantitySold` are never written here.** They belong to
 * `src/lib/inventory.ts` (phase 3) and are not even accepted by the schemas, so an extra key
 * in the body is stripped rather than honoured.
 *
 * `quantityTotal` is this route's to set. Reducing it below `quantitySold + quantityHeld`
 * would violate the CHECK constraint from migration 0001 and surface as a 500, so it is
 * refused as a 409 carrying the real numbers instead.
 */

type Ctx = { params: Promise<{ id: string }> };

/** Scopes the event by org before anything touches a tier. TicketType has no `orgId` of its
 *  own — it inherits tenancy through Event, so this is the isolation boundary. */
async function findOwnedEvent(eventId: string, orgId: string) {
  return prisma.event.findFirst({
    where: { id: eventId, orgId },
    select: { id: true },
  });
}

export const POST = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id: eventId } = await ctx.params;

    const raw = await req.json().catch(() => null);
    const parsed = tierCreateSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(firstIssueMessage(parsed.error), 400);
    }
    const input = parsed.data;

    const event = await findOwnedEvent(eventId, session.orgId);
    if (!event) return apiError("Event not found", 404);

    const tier = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: input.name,
        description: nullable(input.description),
        pricePaise: input.pricePaise,
        sortOrder: input.sortOrder ?? 0,
        groupName: nullable(input.groupName) ?? null,
        groupSortOrder: input.groupSortOrder ?? 0,
        minAgeYears: nullable(input.minAgeYears) ?? null,
        quantityTotal: input.quantityTotal,
        minPerOrder: input.minPerOrder ?? 1,
        maxPerOrder: input.maxPerOrder ?? 10,
        salesStartAt: input.salesStartAt ? new Date(input.salesStartAt) : null,
        salesEndAt: input.salesEndAt ? new Date(input.salesEndAt) : null,
        hidden: input.hidden ?? false,
        inviteOnly: input.inviteOnly ?? false,
        includesMeal: input.includesMeal ?? false,
        // quantityHeld / quantitySold are left at their schema defaults of 0. This route
        // never names them.
      },
    });

    return apiOk<TierDto>(toTierDto(tier), 201);
  }
);

export const PATCH = withApiErrors(
  async (req: NextRequest, ctx: Ctx): Promise<Response> => {
    const session = await requireRole("MANAGER");
    const { id: eventId } = await ctx.params;

    const raw = await req.json().catch(() => null);
    const parsed = tierUpdateSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(firstIssueMessage(parsed.error), 400);
    }
    const input = parsed.data;

    const event = await findOwnedEvent(eventId, session.orgId);
    if (!event) return apiError("Event not found", 404);

    const existing = await prisma.ticketType.findFirst({
      where: { id: input.id, eventId: event.id },
      select: { id: true, quantityHeld: true, quantitySold: true },
    });
    if (!existing) return apiError("Ticket type not found", 404);

    if (input.quantityTotal !== undefined) {
      // One conditional UPDATE, the same shape as the hold in CLAUDE.md "Inventory": Postgres
      // serializes it on the row, so a hold taken between the read above and this write cannot
      // slip a reduction past the floor. Zero rows affected means the floor was crossed.
      const rows = await prisma.$executeRaw`
        UPDATE "TicketType"
        SET "quantityTotal" = ${input.quantityTotal}, "updatedAt" = now()
        WHERE id = ${existing.id}
          AND ${input.quantityTotal} >= "quantitySold" + "quantityHeld"`;

      if (rows === 0) {
        const now = await prisma.ticketType.findUnique({
          where: { id: existing.id },
          select: { quantityHeld: true, quantitySold: true },
        });
        return apiError(tierCapacityConflictMessage(now ?? existing), 409);
      }
    }

    const tier = await prisma.ticketType.update({
      where: { id: existing.id },
      data: {
        name: input.name,
        description: nullable(input.description),
        pricePaise: input.pricePaise,
        sortOrder: input.sortOrder,
        // `null` (from an emptied box) ungroups the tier; `undefined` leaves it alone.
        groupName: nullable(input.groupName),
        groupSortOrder: input.groupSortOrder,
        minAgeYears: nullable(input.minAgeYears),
        minPerOrder: input.minPerOrder,
        maxPerOrder: input.maxPerOrder,
        salesStartAt: input.salesStartAt ? new Date(input.salesStartAt) : nullable(input.salesStartAt),
        salesEndAt: input.salesEndAt ? new Date(input.salesEndAt) : nullable(input.salesEndAt),
        hidden: input.hidden,
        inviteOnly: input.inviteOnly,
        // Undefined leaves it untouched. Flipping it off does NOT retract coupons already
        // minted — `markOrderPaid()` read it at payment time and the rows exist.
        includesMeal: input.includesMeal,
        archivedAt:
          input.archived === undefined ? undefined : input.archived ? new Date() : null,
        // quantityTotal was handled by the conditional UPDATE above; quantityHeld and
        // quantitySold are not this route's to write at all.
      },
    });

    return apiOk<TierDto>(toTierDto(tier));
  }
);
