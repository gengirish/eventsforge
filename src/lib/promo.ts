import { Prisma, type PromoType } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Promo codes. BLUEPRINT.md §4.6, CLAUDE.md "Inventory — the non-negotiable pattern"
 * (the same conditional-update rule, applied to a different counter).
 *
 * ── The cap is a counter, so it gets the counter treatment ────────────────────
 *
 * `PromoCode.redemptions` against `maxRedemptions` is structurally the same problem as
 * `quantityHeld` against `quantityTotal`, and it has the same and only correct answer: one
 * conditional UPDATE, which Postgres serializes on the row.
 *
 *   UPDATE "PromoCode" SET "redemptions" = "redemptions" + 1
 *   WHERE "id" = $1 AND ("maxRedemptions" IS NULL OR "redemptions" < "maxRedemptions")
 *
 * Zero rows affected means exhausted. A read-then-write — `findUnique`, compare, `update` —
 * gives fifty concurrent buyers fifty reads of `redemptions = 4` against a cap of 5 and fifty
 * successful increments. That is not a theoretical interleaving; it is the default outcome
 * under READ COMMITTED, because each read is taken from a snapshot that predates every other
 * transaction's write. `tests/unit/promo.test.ts` runs exactly that race against real
 * Postgres.
 *
 * The **whole** validity check rides on that statement, not just the cap: `active`, `startsAt`
 * and `endsAt` are predicates on the UPDATE too. A code deactivated by an organizer between
 * the price quote and the order write must not be redeemed, and re-reading it in application
 * code before the write reintroduces exactly the race the statement exists to close.
 *
 * ── Redemption timing, and why it is at order creation ────────────────────────
 *
 * `redeemPromoCode()` runs when the PENDING order is written, not when payment lands. The
 * alternative — quote the discount at checkout and increment at payment — can only fail *after*
 * the buyer has paid, at which point there are two options and both are wrong: honour a
 * discount past its cap, or charge a buyer more than the amount they agreed to. Reserving up
 * front moves the failure to the one moment where a refusal is harmless.
 *
 * The cost is that an abandoned checkout holds a redemption until the order is cancelled, and
 * `releasePromoRedemption()` is the compensation.
 *
 * **It is deliberately NOT on the same path that releases the inventory hold, and this comment
 * used to claim it was.** `reapExpiredHolds()` returns seats without touching the order, so for
 * a long time the only caller of the release was the Razorpay `payment.failed` webhook — which
 * fires when a buyer *starts* paying and fails, and never when they simply close the tab. Seats
 * came back; redemptions did not. On a capped code every abandoned cart permanently shrank the
 * supply, with nothing to show for it.
 *
 * The two now have separate compensations on purpose, because they answer to different clocks.
 * A seat must come back the moment a hold lapses, or a sold-out event stays sold out. A
 * redemption must NOT, because `consumeHold()` accepts an expired-but-unreaped hold and the
 * order may still be paid — so releasing it at lapse would let a code be over-redeemed. The
 * redemption is freed by `releaseAbandonedPromos()` in `src/lib/reconcile.ts`, a full
 * `PROMO_RELEASE_GRACE_MS` after the hold's own expiry.
 *
 * Both are conditional updates; neither can go negative.
 *
 * ── Arithmetic ───────────────────────────────────────────────────────────────
 *
 * All paise, all `Int`. `computeDiscountPaise()` is pure and clamped into `[0, subtotal]` at
 * both ends, so no combination of a corrupt `valueBps`, a negative `valuePaise` or a hostile
 * subtotal can produce a discount larger than the cart or a negative total.
 *
 * ── One set of lines, two jobs ───────────────────────────────────────────────
 *
 * `minQuantity` gates on a ticket count and `FLAT_PER_TICKET` discounts per ticket, and both are
 * derived from **the same cart lines under the same sanitisation** — otherwise a code passes its
 * gate on tickets it then does not discount, or discounts tickets that could not have unlocked
 * it. `countPaidTickets()` is the gate's number; `perTicketDiscountPaise()` walks the same lines
 * with the same skip rule (`isPaidLine()`). Nothing in this file counts tickets any other way.
 *
 * Both consider tickets on **paid tiers only**, which is the rule the flat platform fee already
 * uses (`computeOrderMoney()` in `src/lib/checkout.ts`). A free crew ticket in the cart can
 * therefore neither unlock "₹100 off per head for 5 or more" nor earn its own ₹100 — the offer
 * is on what people pay for, and a ₹0 ticket was never part of that.
 *
 * ── A per-ticket discount is capped at each ticket's own price ──────────────
 *
 * "₹100 off per ticket" on a ₹1 ticket is ₹1 off that ticket, never ₹100 off the cart. The
 * discount is `Σ min(valuePaise, unitPricePaise) × quantity` over paid lines, *then* clamped to
 * the subtotal. It used to be `valuePaise × count`, capped only at the subtotal, which let the
 * surplus from a cheap tier leak onto an expensive one: ₹500/head on 4 × ₹100 + 1 × ₹2000 summed
 * to ₹2500 — the whole cart — took the FREE path and gave the ₹2000 ticket away. With the
 * per-line cap it is 4 × ₹100 + ₹500 = ₹900.
 *
 * **A cheap paid tier still counts towards `minQuantity`, on purpose.** "₹100 off per head for 5
 * or more" means five people, and a child's ₹1 ticket is a person. Excluding cheap tiers from the
 * gate would need a threshold nobody configured. It is not an exploit *because of* the per-line
 * cap: four ₹1 tickets can unlock the code, but each earns at most ₹1, so padding a cart with
 * cheap seats buys the expensive ticket exactly its own `valuePaise` off and nothing more.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type PromoTx = Prisma.TransactionClient;

export type PromoRecord = {
  id: string;
  code: string;
  type: PromoType;
  valuePaise: number | null;
  valueBps: number | null;
  /** NULL means no minimum. A gate on `countPaidTickets()`, never a partial discount. */
  minQuantity: number | null;
  maxRedemptions: number | null;
  redemptions: number;
  eventId: string | null;
};

export type PromoFailureReason =
  | "NOT_FOUND"
  | "INACTIVE"
  | "NOT_STARTED"
  | "EXPIRED"
  | "WRONG_EVENT"
  | "EXHAUSTED"
  /** Configured with neither a percentage nor an amount — an organizer mistake, not a race. */
  | "MISCONFIGURED"
  /** The code is valid but worth nothing on this cart (e.g. a flat code on a ₹0 subtotal). */
  | "NO_DISCOUNT"
  /**
   * The cart holds fewer tickets on paid tiers than the code's `minQuantity`. Distinct from
   * `NO_DISCOUNT` because the buyer's fix is different — add tickets — and the message names
   * the number so they know how many.
   */
  | "BELOW_MIN_QUANTITY";

export type PromoFailure = {
  ok: false;
  reason: PromoFailureReason;
  message: string;
  /** Present only for `BELOW_MIN_QUANTITY`: the code's minimum, for a UI that wants the number. */
  minQuantity?: number;
};

export type PromoValidation = { ok: true; promo: PromoRecord; discountPaise: number } | PromoFailure;

export type PromoRedemption =
  | { ok: true; promoId: string; redemptions: number }
  | { ok: false; reason: PromoFailureReason; message: string };

const PROMO_MESSAGES: Record<PromoFailureReason, string> = {
  NOT_FOUND: "That promo code is not valid for this event",
  INACTIVE: "That promo code is no longer active",
  NOT_STARTED: "That promo code is not active yet",
  EXPIRED: "That promo code has expired",
  WRONG_EVENT: "That promo code is not valid for this event",
  EXHAUSTED: "That promo code has been fully redeemed",
  MISCONFIGURED: "That promo code is not usable",
  NO_DISCOUNT: "That promo code does not reduce this order",
  // Fallback only; `belowMinQuantity()` is the real producer and names the number.
  BELOW_MIN_QUANTITY: "This code needs more tickets on paid ticket types",
};

function fail(reason: PromoFailureReason): PromoFailure {
  return { ok: false, reason, message: PROMO_MESSAGES[reason] };
}

/** The buyer-facing refusal for a cart under the minimum. Says how many, and of what. */
export function belowMinQuantityMessage(minQuantity: number): string {
  const noun = minQuantity === 1 ? "ticket" : "tickets";
  return `This code needs at least ${minQuantity} ${noun} on paid ticket types`;
}

function belowMinQuantity(minQuantity: number): PromoFailure {
  return {
    ok: false,
    reason: "BELOW_MIN_QUANTITY",
    message: belowMinQuantityMessage(minQuantity),
    minQuantity,
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled PromoType: ${String(value)}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Arithmetic
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Round half up, in integer space.
 *
 * `numerator` and `denominator` are exact integers well under 2^53 (the schema caps an amount
 * at 100,000,000 paise and bps at 10,000, so the largest product here is 1e12). IEEE-754
 * division of two exactly-representable integers returns the correctly-rounded quotient, and a
 * non-integral true quotient differs from the nearest integer by at least `1/denominator`,
 * which is many orders of magnitude larger than an ulp at this scale. So `Math.floor` on the
 * quotient is exact — this is integer arithmetic wearing a float, not float arithmetic.
 */
function roundHalfUp(numerator: number, denominator: number): number {
  return Math.floor((numerator + Math.floor(denominator / 2)) / denominator);
}

export const BPS_DENOMINATOR = 10_000;

/** The minimum a cart line needs for the promo engine; `CartLine` satisfies it structurally. */
export type PromoCartLine = { unitPricePaise: number; quantity: number };

/**
 * The one sanitisation rule both `countPaidTickets()` and `perTicketDiscountPaise()` apply: a
 * line counts only with a positive integer quantity and a positive integer unit price. That is
 * not validation — `computeOrderMoney()` throws on a malformed line before checkout gets here —
 * it only means a malformed line can never *raise* the count or the discount.
 */
function isPaidLine(line: PromoCartLine): boolean {
  return (
    Number.isInteger(line.quantity) &&
    line.quantity > 0 &&
    Number.isInteger(line.unitPricePaise) &&
    line.unitPricePaise > 0
  );
}

/**
 * **The** ticket count for promo purposes: tickets on tiers with a non-zero unit price. It is
 * what `minQuantity` gates on, and nothing else in this file counts tickets.
 *
 * Paid tiers only, the same rule as the flat platform fee, so a free ticket never unlocks a
 * minimum. **Every** paid tier counts, however cheap — a ₹1 child's ticket is still a head in
 * "5 or more". That is intentional, and it is safe only because a `FLAT_PER_TICKET` discount is
 * capped per line at the ticket's own price (`perTicketDiscountPaise()`): cheap seats can unlock
 * a code but cannot carry its value onto a dearer ticket. Remove that cap and this count becomes
 * an exploit. See "A per-ticket discount is capped at each ticket's own price" above.
 */
export function countPaidTickets(lines: readonly PromoCartLine[]): number {
  let count = 0;
  for (const line of lines) {
    if (!isPaidLine(line)) continue;
    count += line.quantity;
  }
  return count;
}

/**
 * `FLAT_PER_TICKET`, before the subtotal clamp: `Σ min(valuePaise, unitPricePaise) × quantity`
 * over paid lines. The per-line `min` is the whole fix — without it a per-ticket value larger
 * than a cheap tier's price spills its surplus onto every other ticket in the cart.
 *
 * Exact in IEEE-754: each term is at most 1e8 paise × one cart's quantity, nowhere near 2^53.
 */
function perTicketDiscountPaise(valuePaise: number | null, lines: readonly PromoCartLine[]): number {
  const perTicket = Math.trunc(valuePaise ?? 0);
  if (!Number.isFinite(perTicket) || perTicket <= 0) return 0;
  let total = 0;
  for (const line of lines) {
    if (!isPaidLine(line)) continue;
    total += Math.min(perTicket, line.unitPricePaise) * line.quantity;
  }
  return total;
}

/**
 * The discount a code is worth against a subtotal. **Pure**, and clamped at both ends.
 *
 * PERCENT rounds half up, the single rounding rule used everywhere money is derived from a
 * percentage in this codebase (see `src/lib/checkout.ts`). A 10% code on a ₹99.99 subtotal
 * (9999 paise) is 1000 paise, not 999 — worth at most one paise either way, but it has to be
 * one rule rather than a habit, or two screens disagree by a paise and a buyer files a ticket.
 *
 * FLAT is `valuePaise` once per order. FLAT_PER_TICKET is `valuePaise` off **each paid ticket,
 * capped at that ticket's own price** (`perTicketDiscountPaise()`), then clamped to the subtotal
 * like every other type. `lines` are the cart lines the subtotal was computed from — the same
 * lines `countPaidTickets()` gates `minQuantity` on. They are required rather than defaulted:
 * they matter to one type only, which is exactly the shape of argument a caller forgets, and an
 * empty default would silently price every per-ticket code at ₹0. PERCENT and FLAT ignore them,
 * and their results are unchanged by their existence.
 *
 * The clamp is not defensive decoration:
 *   - a discount above the subtotal would produce a negative total, which is a refund issued
 *     through the checkout endpoint;
 *   - a negative discount would silently *increase* the price of the cart.
 * Both are reachable from an organizer typo (`valueBps: 15000`, `valuePaise: -500`), so the
 * clamp is where they die instead of at the payment gateway.
 */
export function computeDiscountPaise(
  promo: Pick<PromoRecord, "type" | "valueBps" | "valuePaise">,
  subtotalPaise: number,
  lines: readonly PromoCartLine[]
): number {
  if (!Number.isInteger(subtotalPaise) || subtotalPaise <= 0) return 0;

  let raw: number;
  switch (promo.type) {
    case "PERCENT":
      raw = roundHalfUp(subtotalPaise * clampBps(promo.valueBps), BPS_DENOMINATOR);
      break;
    case "FLAT":
      raw = Math.trunc(promo.valuePaise ?? 0);
      break;
    case "FLAT_PER_TICKET":
      raw = perTicketDiscountPaise(promo.valuePaise, lines);
      break;
    default:
      return assertNever(promo.type);
  }

  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(raw, subtotalPaise);
}

function clampBps(valueBps: number | null): number {
  if (valueBps === null || !Number.isFinite(valueBps)) return 0;
  return Math.min(Math.max(Math.trunc(valueBps), 0), BPS_DENOMINATOR);
}

/**
 * Whether the row's own configuration can ever discount anything — a property of the code, not
 * the cart. A FLAT_PER_TICKET code on a cart with no paid tickets is usable and merely worth
 * nothing *here* (`NO_DISCOUNT`, or `BELOW_MIN_QUANTITY` if it has a minimum), not misconfigured.
 */
function isUsable(promo: Pick<PromoRecord, "type" | "valueBps" | "valuePaise">): boolean {
  switch (promo.type) {
    case "PERCENT":
      return clampBps(promo.valueBps) > 0;
    case "FLAT":
    case "FLAT_PER_TICKET":
      return Math.trunc(promo.valuePaise ?? 0) > 0;
    default:
      return assertNever(promo.type);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Lookup and validation
// ─────────────────────────────────────────────────────────────────────────────

/** Codes are matched case-insensitively; organizers type them in whatever case they like. */
export function normalizePromoCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Find a code within an org, preferring an event-scoped code over an org-wide one.
 *
 * `PromoCode.eventId` is nullable and `@@unique([eventId, code])` does not constrain rows where
 * it is NULL (Postgres treats NULLs as distinct), so an org can hold several org-wide rows with
 * the same string. The `orderBy` makes the choice deterministic — event-scoped first, then
 * oldest — rather than leaving it to whatever the planner returns.
 */
export async function findPromoCode(args: {
  orgId: string;
  eventId: string;
  code: string;
  db?: PromoTx;
}): Promise<PromoCodeRow | null> {
  const db = args.db ?? prisma;
  const code = normalizePromoCode(args.code);
  if (!code) return null;

  const rows = await db.promoCode.findMany({
    where: {
      orgId: args.orgId,
      code: { equals: code, mode: "insensitive" },
      OR: [{ eventId: args.eventId }, { eventId: null }],
    },
    orderBy: [{ eventId: "desc" }, { createdAt: "asc" }],
    take: 5,
  });

  return rows.find((r) => r.eventId === args.eventId) ?? rows[0] ?? null;
}

type PromoCodeRow = {
  id: string;
  code: string;
  type: PromoType;
  valuePaise: number | null;
  valueBps: number | null;
  minQuantity: number | null;
  maxRedemptions: number | null;
  redemptions: number;
  eventId: string | null;
  orgId: string;
  active: boolean;
  startsAt: Date | null;
  endsAt: Date | null;
};

function toRecord(row: PromoCodeRow): PromoRecord {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    valuePaise: row.valuePaise,
    valueBps: row.valueBps,
    minQuantity: row.minQuantity,
    maxRedemptions: row.maxRedemptions,
    redemptions: row.redemptions,
    eventId: row.eventId,
  };
}

/**
 * Quote a code against a cart. **Read-only** — it moves no counter.
 *
 * This is what a "check my code" endpoint calls and what `createPendingOrder()` calls to price
 * the cart. Its answer is advisory by construction: every condition it reports is re-checked as
 * a predicate on `redeemPromoCode()`'s single UPDATE, so a code that expires, is deactivated or
 * is exhausted between the quote and the write is refused by the write. The quote exists to
 * turn "0 rows affected" into a sentence a buyer can act on, exactly as `takeHold()`'s policy
 * pass does for inventory.
 *
 * `minQuantity` is the one condition that is **not** on that UPDATE, and need not be: it is
 * measured against this cart, which cannot change between the quote and the write. It is checked
 * after every validity condition, so an expired or exhausted code never tells a buyer to add
 * tickets to unlock it.
 */
export async function validatePromoCode(args: {
  orgId: string;
  eventId: string;
  code: string;
  subtotalPaise: number;
  /**
   * The cart lines `subtotalPaise` was computed from. `minQuantity` gates on
   * `countPaidTickets(lines)` and `FLAT_PER_TICKET` is capped per line against them — passed as
   * lines, not a count, so the gate and the discount cannot be fed different carts.
   */
  lines: readonly PromoCartLine[];
  now?: Date;
  db?: PromoTx;
}): Promise<PromoValidation> {
  const row = await findPromoCode(args);
  if (!row) return fail("NOT_FOUND");
  if (row.orgId !== args.orgId) return fail("NOT_FOUND");
  if (row.eventId !== null && row.eventId !== args.eventId) return fail("WRONG_EVENT");
  if (!row.active) return fail("INACTIVE");

  const now = args.now ?? new Date();
  if (row.startsAt && row.startsAt > now) return fail("NOT_STARTED");
  if (row.endsAt && row.endsAt < now) return fail("EXPIRED");
  if (row.maxRedemptions !== null && row.redemptions >= row.maxRedemptions) {
    return fail("EXHAUSTED");
  }
  if (!isUsable(row)) return fail("MISCONFIGURED");

  // A gate, never a partial discount: one ticket short is no discount at all. The same lines go
  // to `computeDiscountPaise()` below, which is the whole of the guarantee that the gate and the
  // per-ticket discount are measured against one cart.
  const paidTicketCount = countPaidTickets(args.lines);
  if (row.minQuantity !== null && paidTicketCount < row.minQuantity) {
    return belowMinQuantity(row.minQuantity);
  }

  const discountPaise = computeDiscountPaise(row, args.subtotalPaise, args.lines);
  if (discountPaise <= 0) return fail("NO_DISCOUNT");

  return { ok: true, promo: toRecord(row), discountPaise };
}

// ─────────────────────────────────────────────────────────────────────────────
// Redemption — one statement, no read-then-write
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Claim one redemption.
 *
 * Every condition that makes a code usable is a predicate on this single UPDATE, so it is
 * authoritative: `active`, both window bounds, and the cap. Zero rows affected means the code
 * became unusable — a second statement then reads the row *only* to say which of those it was,
 * which is a message-quality question and cannot affect the outcome.
 *
 * Accepts the caller's transaction so `createPendingOrder()` can make the redemption and the
 * `Order` row share a fate: an order that is never written must not consume a redemption, and
 * a redemption that fails must not leave a discounted order behind.
 */
export async function redeemPromoCode(
  promoId: string,
  tx?: PromoTx,
  now?: Date
): Promise<PromoRedemption> {
  const db: PromoTx = tx ?? prisma;
  const at = now ?? new Date();

  const rows = await db.$queryRaw<{ redemptions: number }[]>(Prisma.sql`
    UPDATE "PromoCode"
    SET "redemptions" = "redemptions" + 1
    WHERE "id" = ${promoId}
      AND "active" = true
      AND ("startsAt" IS NULL OR "startsAt" <= ${at})
      AND ("endsAt" IS NULL OR "endsAt" >= ${at})
      AND ("maxRedemptions" IS NULL OR "redemptions" < "maxRedemptions")
    RETURNING "redemptions"
  `);

  const updated = rows[0];
  if (updated) {
    return { ok: true, promoId, redemptions: updated.redemptions };
  }

  const row = await db.promoCode.findUnique({
    where: { id: promoId },
    select: {
      active: true,
      startsAt: true,
      endsAt: true,
      maxRedemptions: true,
      redemptions: true,
    },
  });
  if (!row) return fail("NOT_FOUND");
  if (!row.active) return fail("INACTIVE");
  if (row.startsAt && row.startsAt > at) return fail("NOT_STARTED");
  if (row.endsAt && row.endsAt < at) return fail("EXPIRED");
  return fail("EXHAUSTED");
}

/**
 * Give a redemption back. The compensation for an order that never completed.
 *
 * `WHERE "redemptions" > 0` is the same guard in the other direction: a double release — a
 * cancel racing the hold-expiry cron — cannot drive the counter below zero and hand out a
 * redemption that was never taken. Returns `released: false` when nothing moved, which is a
 * no-op and not an error.
 */
export async function releasePromoRedemption(
  promoId: string,
  tx?: PromoTx
): Promise<{ released: boolean; redemptions: number | null }> {
  const db: PromoTx = tx ?? prisma;

  const rows = await db.$queryRaw<{ redemptions: number }[]>(Prisma.sql`
    UPDATE "PromoCode"
    SET "redemptions" = "redemptions" - 1
    WHERE "id" = ${promoId} AND "redemptions" > 0
    RETURNING "redemptions"
  `);

  const updated = rows[0];
  return updated
    ? { released: true, redemptions: updated.redemptions }
    : { released: false, redemptions: null };
}
