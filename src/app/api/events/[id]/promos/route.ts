import type { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  firstIssueMessage,
  nullable,
  promoCreateSchema,
  promoUpdateSchema,
} from "@/lib/validations";
import { toPromoDto, type PromoDto } from "@/app/api/_dto";

/**
 * GET   /api/events/[id]/promos — list this event's codes. MANAGER+.
 * POST  /api/events/[id]/promos — create one. MANAGER+.
 * PATCH /api/events/[id]/promos — edit one, identified by `id` in the body. MANAGER+.
 *
 * `src/lib/promo.ts` has redeemed codes since it shipped, and `/api/checkout/hold` has called
 * it — but nothing ever wrote a `PromoCode` row. This is the missing writer.
 *
 * **`redemptions` is never written here.** It belongs to the conditional UPDATE inside
 * `redeemPromoCode()`, which is what makes the cap hold under concurrency, and the schemas do
 * not accept it — an extra key in the body is stripped rather than honoured. The same rule, and
 * the same reasoning, as `quantityHeld` / `quantitySold` on the tiers route.
 *
 * **Codes are event-scoped here, never org-wide.** `PromoCode.eventId` is nullable and
 * `findPromoCode()` prefers an event-scoped row over an org-wide one, but this route always
 * sets `eventId`. An org-wide code is a materially different blast radius — it discounts every
 * event the organization will ever run, including ones that do not exist yet — and it should
 * not be reachable by opening one event's promo panel. When there is a screen whose subject is
 * the organization, that is where a nullable `eventId` belongs.
 *
 * There is deliberately **no DELETE**. Redeemed codes are referenced by `Order.promoCodeId`
 * (`onDelete: SetNull`), so deleting one silently erases why an order was discounted — the
 * money is already in the ledger and the explanation would not be. `active: false` is the
 * off switch, and it is the one `redeemPromoCode()` checks inside its UPDATE.
 */

type Ctx = { params: Promise<{ id: string }> };

/**
 * Scopes the event by org before anything touches a code. `PromoCode` carries its own `orgId`,
 * but the event is still the boundary being asserted here: without this, a MANAGER could attach
 * a code to another organization's event id.
 */
async function findOwnedEvent(eventId: string, orgId: string) {
  return prisma.event.findFirst({
    where: { id: eventId, orgId },
    select: { id: true },
  });
}

/**
 * The value column has to match the type, and on a PATCH neither one is necessarily in the
 * body. `promoUpdateSchema` can only check a payload that carries both; this checks the row as
 * it will be *after* the merge, which is the only version that matters.
 *
 * Without it, switching an existing FLAT code to PERCENT without supplying `valueBps` saves
 * cleanly and produces a code that validates, applies, and discounts nothing —
 * `computeDiscountPaise()` switches on `type` and finds the value in the other column.
 */
function effectiveValueIsSet(
  type: "PERCENT" | "FLAT" | "FLAT_PER_TICKET",
  valueBps: number | null,
  valuePaise: number | null
): boolean {
  return type === "PERCENT" ? valueBps != null : valuePaise != null;
}

/** The types that read `valuePaise` rather than `valueBps`. */
function usesPaise(type: "PERCENT" | "FLAT" | "FLAT_PER_TICKET"): boolean {
  return type === "FLAT" || type === "FLAT_PER_TICKET";
}

export const GET = withApiErrors(async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id: eventId } = await ctx.params;

  const event = await findOwnedEvent(eventId, session.orgId);
  if (!event) return apiError("Event not found", 404);

  const promos = await prisma.promoCode.findMany({
    where: { eventId: event.id, orgId: session.orgId },
    // `createdAt` alone is not unique. An `id` tiebreaker makes the order total, for the same
    // reason the order list carries one — this list is unpaged today, but a non-total sort is
    // the kind of thing that only starts hurting once it is.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });

  return apiOk<PromoDto[]>(promos.map(toPromoDto));
});

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id: eventId } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = promoCreateSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  const event = await findOwnedEvent(eventId, session.orgId);
  if (!event) return apiError("Event not found", 404);

  try {
    const promo = await prisma.promoCode.create({
      data: {
        orgId: session.orgId,
        eventId: event.id,
        code: input.code,
        type: input.type,
        // Only the column matching the type is written. Storing both would leave a stale
        // number in the other one, and `computeDiscountPaise()` reads whichever the type names
        // — so a later type flip would silently resurrect a value nobody re-approved.
        valueBps: input.type === "PERCENT" ? (input.valueBps ?? null) : null,
        // FLAT and FLAT_PER_TICKET both read `valuePaise` (once per order / x ticket count).
        // `PromoCode_flat_per_ticket_value` rejects a FLAT_PER_TICKET row without it.
        valuePaise: usesPaise(input.type) ? (input.valuePaise ?? null) : null,
        minQuantity: input.minQuantity ?? null,
        maxRedemptions: input.maxRedemptions ?? null,
        startsAt: input.startsAt ? new Date(input.startsAt) : null,
        endsAt: input.endsAt ? new Date(input.endsAt) : null,
        active: input.active ?? true,
      },
    });
    return apiOk<PromoDto>(toPromoDto(promo), 201);
  } catch (err) {
    /*
     * `@@unique([eventId, code])`. `withApiErrors()` maps P2002 to a generic 409, which here
     * would read as "conflict" over a form with one obvious cause — so it is caught and named.
     * Catching it rather than pre-reading is also what makes it correct under a double submit:
     * two requests both find nothing and only one insert survives.
     */
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return apiError(`This event already has a code called ${input.code}`, 409);
    }
    throw err;
  }
});

export const PATCH = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id: eventId } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = promoUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  const event = await findOwnedEvent(eventId, session.orgId);
  if (!event) return apiError("Event not found", 404);

  const existing = await prisma.promoCode.findFirst({
    where: { id: input.id, eventId: event.id, orgId: session.orgId },
    select: { id: true, type: true, valueBps: true, valuePaise: true },
  });
  if (!existing) return apiError("Promo code not found", 404);

  const type = input.type ?? existing.type;
  const valueBps = input.valueBps !== undefined ? input.valueBps : existing.valueBps;
  const valuePaise = input.valuePaise !== undefined ? input.valuePaise : existing.valuePaise;

  if (!effectiveValueIsSet(type, valueBps ?? null, valuePaise ?? null)) {
    return apiError(
      type === "PERCENT"
        ? "Set a percentage before switching this code to percent"
        : "Set an amount before switching this code to a flat or per-ticket discount",
      400
    );
  }

  // The schema only sees the body; a type switch onto FLAT_PER_TICKET over a stored FLAT 0 only
  // shows up in the merged state, and the DB CHECK would answer it with a 500.
  if (type === "FLAT_PER_TICKET" && (valuePaise ?? 0) < 1) {
    return apiError("A per-ticket discount must be at least 1 paise", 400);
  }

  try {
    const promo = await prisma.promoCode.update({
      where: { id: existing.id },
      data: {
        code: input.code,
        type: input.type,
        // Recomputed from the merged type, not copied from the body — the same "only the
        // matching column is populated" rule as POST, applied to a partial payload. A code
        // switched PERCENT → FLAT gets its stale `valueBps` cleared here rather than left to
        // reappear on a future switch back.
        valueBps: type === "PERCENT" ? (valueBps ?? null) : null,
        valuePaise: usesPaise(type) ? (valuePaise ?? null) : null,
        // `null` clears the minimum, `undefined` leaves it alone.
        minQuantity: input.minQuantity,
        /*
         * Lowering the cap below the count already redeemed is allowed, and does not need a
         * guard: `redeemPromoCode()`'s `redemptions < maxRedemptions` conjunct simply stops
         * matching, so the code goes quiet. Nothing is retracted — the orders that already used
         * it keep their discount, which is the only defensible answer once money has moved.
         */
        maxRedemptions: nullable(input.maxRedemptions),
        startsAt: input.startsAt ? new Date(input.startsAt) : nullable(input.startsAt),
        endsAt: input.endsAt ? new Date(input.endsAt) : nullable(input.endsAt),
        active: input.active,
        // `redemptions` is absent, here and in the schema.
      },
    });
    return apiOk<PromoDto>(toPromoDto(promo));
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return apiError(`This event already has a code called ${input.code}`, 409);
    }
    throw err;
  }
});
