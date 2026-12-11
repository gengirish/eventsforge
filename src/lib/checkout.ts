import crypto from "node:crypto";
import { Prisma, type FeeBearer, type OrderStatus, type PaymentMode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  revalidateEventPageForEvent,
  revalidateEventPageForOrder,
} from "@/lib/revalidate-event";
import { HOLD_TTL_MINUTES, VPA_HOLD_TTL_MINUTES } from "@/lib/constants";
import { buildUpiIntentUri, isValidVpa, normalizeUtr } from "@/lib/upi";
import { buildMealCouponRows } from "@/lib/meal-coupons";
import {
  consumeHold,
  releaseHold,
  releaseHoldForOrder,
  takeHold,
  type HoldFailureReason,
  type TakeHoldInput,
  type TierAvailability,
} from "@/lib/inventory";
import {
  buildAnswerRows,
  calendarDateIn,
  normalizeE164,
  persistAnswers,
  restoreForm,
  snapshotForm,
  toFormFieldDef,
  validateSubmission,
  type AnswerRow,
  type FormFieldDef,
  type OptionUsageContext,
  type SubmissionIssue,
  type ValidatedSubmission,
} from "@/lib/registration-forms";
import {
  computeDiscountPaise,
  redeemPromoCode,
  releasePromoRedemption,
  validatePromoCode,
  type PromoFailureReason,
} from "@/lib/promo";
import {
  captureConnectedPayment,
  classifyConnectedRefusal,
  createConnectedOrder,
  createRazorpayOrder,
  fetchConnectedOrderPayments,
  fetchConnectedPayment,
  fetchRazorpayOrderPayments,
  getRazorpayKeyId,
  isRazorpayConfigured,
  type RazorpayPayment,
} from "@/lib/razorpay";
import {
  clearIssue,
  getConnectCreds,
  getConnectionStatus,
  recordIssue,
  type ConnectCredsFailure,
} from "@/lib/razorpay-connect";
import { isTestModeRefusedHere } from "@/lib/razorpay-oauth";
import { feeRateForOrder } from "@/lib/platform-fees";
import { gstRatesForOrder } from "@/lib/platform-gst";
import type { GstOverride } from "@/lib/gst-rules";
import { attributionColumns, type Attribution } from "@/lib/attribution";

/**
 * Checkout — the money path. BLUEPRINT.md §4.2, §4.6, §4.7, §5.1;
 * CLAUDE.md "Payment — dual-path idempotency".
 *
 * A bug in `src/lib/inventory.ts` sells a seat twice. A bug here charges a buyer twice or
 * issues a ticket batch twice. Everything below is arranged around three facts.
 *
 * ── 1. The `status === 'PAID'` short-circuit is a claim, not a read ───────────
 *
 * Payment is confirmed by two independent paths — the HMAC webhook and the client fallback —
 * plus a reconcile cron, and they routinely arrive within milliseconds of each other. The guard
 * that stops a duplicate from issuing a second ticket batch cannot be
 *
 *     if (order.status === "PAID") return alreadyPaid;   // ← races
 *
 * because both callers read `PENDING` from their own snapshot and both proceed. It is instead
 * the same conditional UPDATE the rest of this codebase uses for every contended counter:
 *
 *     UPDATE "Order" SET "status" = 'PAID' … WHERE "id" = $1 AND "status" = 'PENDING'
 *
 * and it is the **first** statement in the transaction. Postgres serializes the two writers on
 * the `Order` row; the loser blocks until the winner commits, then re-evaluates its predicate
 * against the committed row (READ COMMITTED / EvalPlanQual), matches nothing, and rolls back
 * having minted no tickets — because every mint is downstream of the claim. Exactly one caller
 * ever sees `rowCount = 1`, and only that caller mints, writes answers, consumes the hold and
 * fulfils.
 *
 * The cheap `findUnique` at the top is an optimisation for the common duplicate — it saves
 * opening a transaction for the tenth webhook retry — and is not load-bearing. Deleting it
 * would cost latency, not correctness. Deleting the claim would double-issue.
 *
 * Third line of defence, below both: `Ticket.code` is `${order.reference}-NN` and carries a
 * unique index, so a second batch for the same order is rejected by Postgres even if both
 * guards above were somehow bypassed. It is deterministic on purpose.
 *
 * ── 2. The transaction is a lock window measured in milliseconds ──────────────
 *
 * `consumeHold()` locks the `TicketType` rows and — with a caller-supplied transaction — holds
 * those locks until this transaction commits. They are the same locks every concurrent
 * `takeHold()` on those tiers needs. Adversarial review of phase 3 measured it: a 6-second body
 * after `consumeHold()` stalled every concurrent buyer on that tier for the full six seconds,
 * with each one pinning a pool connection against a ~10-15s Vercel wall clock.
 *
 * So the transaction body is, in this exact order, and nothing else:
 *
 *     1. claim  — one conditional UPDATE on "Order"
 *     2. mint   — ONE bulk createMany of "Ticket"
 *    2b. meals  — ONE bulk createMany of "MealCoupon", only when a tier includes a meal
 *     3. answers— persistAnswers (a loop of upserts, deliberately *before* the tier lock)
 *     4. consumeHold(holdId, tx)  ← LAST
 *
 * Step 2b is transactional with the mint on purpose: issuing coupons after the commit would let
 * a crash in between leave a valid ticket whose coupon does not exist, and the person that fails
 * is a legitimate diner turned away at a counter. It adds no I/O and is skipped entirely when no
 * tier on the order includes a meal, so the ordinary order issues exactly the statements it
 * always has.
 *
 * Every row those statements write is computed **before** the transaction opens: ticket
 * ids, tokens, codes and the full `RegistrationAnswer` row set are all built up front, which is
 * why `buildAnswerRows()` is pure and why ticket ids are generated in application code rather
 * than read back from the database. No QR, no PDF, no HTTP, no email, no blob upload appears
 * anywhere between `$transaction(` and its closing brace. Those are `fulfillOrder()`'s job,
 * after the commit, where a failure writes `Order.deliveryError` and never rolls back a paid
 * order.
 *
 * ── 3. Fees are snapshotted, never recomputed ────────────────────────────────
 *
 * `subtotalPaise`, `discountPaise`, `platformFeePaise`, `gatewayFeePaise` and `totalPaise` are
 * written once, at order creation, alongside `feeBearerSnapshot` and `platformFeeBpsSnapshot`.
 * Nothing in this module ever recomputes a historical fee from current `Organization` settings.
 * An organizer who changes their take rate on Tuesday must still see Monday's orders with
 * Monday's numbers, or every settlement conversation becomes an argument you cannot win.
 *
 * All money is `Int` paise. There is no float arithmetic in this file; the one division
 * (`roundHalfUp`) is exact integer arithmetic and says why.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Errors and tunables
// ─────────────────────────────────────────────────────────────────────────────

/** A programming error, not a buyer-facing refusal. Refusals are returned, never thrown. */
export class CheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckoutError";
  }
}

/**
 * The payment transaction's budget.
 *
 * `maxWait` covers waiting for a pooled connection under a burst of confirmations. `timeout` is
 * the body itself, which is four statements and should complete in tens of milliseconds — it is
 * set well above the expected cost only so that a *contended* `consumeHold` (waiting behind a
 * concurrent `takeHold` on the same tier) is not aborted mid-payment. It is deliberately lower
 * than inventory's `HOLD_TX_OPTIONS` so that a payment never becomes the long pole.
 */
const PAY_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

/** Order creation: no inventory lock is held here, and the body is a handful of inserts. */
const ORDER_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

/**
 * How long to hold seats for an order paid by direct UPI, given when the event *ends*.
 *
 * `VPA_HOLD_TTL_MINUTES` (3 hours) is the budget and `src/lib/constants.ts` argues the number.
 * Two bounds shape it here:
 *
 *  - **Never past the point the event stops being sellable.** That point is `endsAt`, not
 *    `startsAt`. `takeHold()` refuses with `EVENT_ENDED` on `event.endsAt <= now`, and
 *    `getAvailability()` uses the same predicate, so a seat is on sale for the whole run of a
 *    multi-day event — door sales and walk-ups are a normal case, not an exception. Clamping to
 *    `startsAt` answered a question nobody asked: for an event already underway it collapsed to
 *    the floor below, so a buyer on a five-day event got ten minutes on a rail whose entire
 *    premise is that a human reads a bank app, copies a UTR out of it, and a second human
 *    approves the credit. That is how a real order (UTR 623036447682, 2026-08-18) was reaped
 *    three seconds after expiry with the organizer's money already in their VPA and no ticket
 *    minted — and, on this rail, no gateway to refund it through.
 *  - **Never shorter than `HOLD_TTL_MINUTES`.** A zero or negative TTL writes a hold that is
 *    expired the instant it exists; the next `reapInline()` returns the seats while the buyer is
 *    still looking at the intent link, and on this rail they may have already paid.
 *
 * **The floor deliberately wins when the event ends in under `HOLD_TTL_MINUTES`.** The hold then
 * outlives the event's own sellability by a few minutes, and that is the trade chosen here:
 *
 *   - It costs nobody a seat. Once `endsAt` has passed, `takeHold()` refuses every new cart on
 *     that event outright, so seats a stale hold is still sitting on are not seats anyone is
 *     being denied — the tier is shut either way. The "reserving seats nobody can use" harm the
 *     old comment worried about only exists while the event is still selling, and inside that
 *     window this bound is exact.
 *   - The gateway rail already has this property. It passes a flat `HOLD_TTL_MINUTES` with no
 *     clamp at all, so an event ending in two minutes has always produced a ten-minute hold
 *     there. Making the UPI rail stricter than the rail with *fewer* humans in it is backwards.
 *   - The two failures are not symmetric — `src/lib/constants.ts` spells this out. Too long is
 *     an abandoned cart that self-heals on the next reap. Too short is real money sitting in the
 *     organizer's account against an order that can no longer mint.
 *
 * An invalid or non-finite date on either side falls back to `HOLD_TTL_MINUTES` rather than
 * letting `NaN` reach a hold's `expiresAt`.
 *
 * Pure, and exported so the arithmetic can be tested without a database or a clock.
 */
export function upiHoldTtlMinutes(now: Date, endsAt: Date): number {
  const minutesToEnd = Math.floor((endsAt.getTime() - now.getTime()) / 60_000);
  if (!Number.isFinite(minutesToEnd)) return HOLD_TTL_MINUTES;
  return Math.max(HOLD_TTL_MINUTES, Math.min(VPA_HOLD_TTL_MINUTES, minutesToEnd));
}

/** Unambiguous alphabet — no 0/O, no 1/I. 32 symbols, so 5 bits per character with no bias. */
const REFERENCE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const REFERENCE_LENGTH = 6;
const REFERENCE_ATTEMPTS = 6;

// ─────────────────────────────────────────────────────────────────────────────
// Fee arithmetic — pure, integer paise
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What prices an order, read once and snapshotted onto it. The rate is the *effective* one
 * (`feeRateForOrder()` — an org override or the platform rate), never a raw nullable column.
 */
export type FeeSettings = {
  platformFeeBps: number;
  platformFeeFlatPaise: number;
  feeBearer: FeeBearer;
  /**
   * The rail this order settles on. **Required, with no default**, because a default is exactly
   * how this went wrong: the fee is uncollectible on `UPI_VPA` and a caller that forgets to say
   * so silently charges a buyer for it. Same discipline `SeedEvent.paymentMode` records in the
   * e2e helpers — state anything a product default might later move under you.
   */
  paymentMode: PaymentMode;
  /**
   * GST in basis points, effective rates from `gstRatesForOrder()` (an org override or the
   * platform rate). **Required, with no default** — the `paymentMode` lesson again: a caller that
   * forgets must not silently price a cart without the tax. Pass 0 to charge none.
   *
   * `ticketGstBps` is charged on the ticket value on every rail. `feeGstBps` is charged on the
   * platform fee, so it is effectively GATEWAY-only without a rail check of its own.
   */
  ticketGstBps: number;
  feeGstBps: number;
};

export type CartLine = {
  ticketTypeId: string;
  quantity: number;
  /** Snapshotted onto `OrderItem`; the tier's price may change afterwards. */
  unitPricePaise: number;
  tierNameSnapshot: string;
};

export type OrderMoney = {
  subtotalPaise: number;
  discountPaise: number;
  platformFeePaise: number;
  /** Always 0 at creation. Razorpay reports its cut on capture; the webhook fills it in. */
  gatewayFeePaise: number;
  totalPaise: number;
  feeBearerSnapshot: FeeBearer;
  platformFeeBpsSnapshot: number;
  /** GST on the ticket value (subtotal − discount). Always inside `totalPaise`. */
  ticketGstPaise: number;
  /** The ticket GST rate actually charged; 0 when nothing was. */
  ticketGstBpsSnapshot: number;
  /** GST on `platformFeePaise`. Inside `totalPaise` only under BUYER bearing, like the fee. */
  feeGstPaise: number;
  /** The fee GST rate actually charged; 0 when no fee was. */
  feeGstBpsSnapshot: number;
  /**
   * The flat component actually charged. **Not persisted** — `Order` has no column for it
   * (see ASSUMPTIONS in the phase 5 handoff). `platformFeePaise` is the authoritative stored
   * number; this is here so a caller can itemise the fee on screen without re-deriving it.
   */
  platformFeeFlatPaise: number;
  /** Tickets on tiers with a non-zero price — the base for the flat per-ticket component. */
  paidTicketCount: number;
  ticketCount: number;
};

/**
 * Round half up, in integer space.
 *
 * `numerator` is an exact integer below 2^53 (amounts are capped at 100,000,000 paise and bps
 * at 10,000, so the largest product is 1e12). IEEE-754 division of exactly-representable
 * integers returns the correctly-rounded quotient, and a non-integral true quotient differs
 * from the nearest integer by at least `1/denominator` — many orders of magnitude more than an
 * ulp at this scale. `Math.floor` of that quotient is therefore exact. This is integer
 * arithmetic wearing a float, which is the only reason a `/` is allowed to appear in this file.
 */
function roundHalfUp(numerator: number, denominator: number): number {
  return Math.floor((numerator + Math.floor(denominator / 2)) / denominator);
}

function requireNonNegativeInt(value: number, what: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new CheckoutError(`${what} must be a non-negative whole number of paise, got ${value}`);
  }
  return value;
}

/**
 * The whole of BLUEPRINT.md §4.6 and §4.7, as one pure function.
 *
 * ```
 *   subtotal   = Σ unitPrice × quantity
 *   discount   = clamp(promo, 0, subtotal)
 *   net        = subtotal − discount
 *   platformFee= net === 0 ? 0 : roundHalfUp(net × bps / 10000) + flat × paidTickets
 *   ticketGst  = roundHalfUp(net × ticketGstBps / 10000)
 *   feeGst     = roundHalfUp(platformFee × feeGstBps / 10000)
 *   total      = net + ticketGst + (feeBearer === BUYER ? platformFee + feeGst : 0)
 * ```
 *
 * **GST is added on top, as two taxes with two owners** (owner's decision, 2026-12-09). GST on
 * tickets is the organizer's: it is charged on every rail, the buyer always pays it, and it passes
 * through to the organizer. GST on the fee is IntelliForge's and travels with the fee — who bears
 * the fee bears its GST, and a rail that charges no fee charges no fee GST. Both are computed on
 * the discounted value, so a 100% promo still produces a ₹0 total and skips the gateway.
 *
 * Four decisions in there are worth stating rather than leaving to be reverse-engineered:
 *
 *  - **The bps component is charged on the discounted subtotal**, not the gross. Taking a
 *    percentage of money nobody paid is not defensible to an organizer reading their ledger.
 *
 *  - **The flat per-ticket component applies only to tickets on paid tiers.** §4.7 says a free
 *    tier "bypasses payment entirely"; charging ₹3 to attend a free meetup would contradict it,
 *    and a mixed cart would otherwise turn a free companion ticket into a chargeable one.
 *
 *  - **A net of zero carries no platform fee at all.** This is what makes §4.7 hold end to end:
 *    a genuinely free cart, *and* a paid cart that a 100% promo code reduces to nothing, both
 *    produce `totalPaise === 0` and therefore skip Razorpay. Without it a 100% discount would
 *    still route a buyer to a payment gateway for ₹3, which is the sort of detail that gets an
 *    organizer's launch tweet quote-tweeted.
 *
 *  - **`ORGANIZER` fee bearing never changes the buyer's total.** The fee is recorded and comes
 *    out of the settlement (`organizerNetPaise`), not off the price tag.
 *
 *  - **A `UPI_VPA` order carries no platform fee at all, whatever the organization is set to.**
 *    On that rail the buyer pays the organizer's own VPA and the money never touches the
 *    IntelliForge merchant account, so there is no point at which a take rate could be deducted.
 *    Adding one anyway does not produce revenue — under `feeBearer: BUYER` it inflates the price
 *    the buyer pays and hands the surplus to the organizer, which is an overcharge routed to
 *    somebody who never asked for it. This is not hypothetical: restoring the fee on 2026-08-27
 *    turned a live ₹699 ticket into ₹722.97 and a ₹1 early-bird into ₹4.03 before anyone noticed.
 *
 *    Zeroed here rather than at the call site, so a third caller cannot forget. And the *snapshot*
 *    is zeroed with it — `platformFeeBpsSnapshot` means "what this order was actually charged",
 *    and recording 300 while charging nothing would make `order-money-card.tsx` lie about it.
 *
 *  - **Only `GATEWAY` collects a fee. Every other rail is zero, including ones not invented yet.**
 *    The test is `=== "GATEWAY"`, never `!== "UPI_VPA"`. `RAZORPAY_CONNECT` is the reason: there
 *    the buyer pays into the host's OWN Razorpay account, so exactly as on `UPI_VPA` nothing passes
 *    through IntelliForge and a fee under `feeBearer: BUYER` would be an overcharge handed to the
 *    host (PLAN-RAZORPAY-CONNECT.md, trap 1 and D1). A denylist made that rail fee-collectible by
 *    default; an allowlist makes the next rail fee-free until somebody decides otherwise.
 *
 * `gatewayFeePaise` is always 0 here. Razorpay reports its cut only on capture, so it is filled
 * in by whichever confirmation path carries the payment entity, and it never affects
 * `totalPaise` — the buyer does not pay the gateway's fee, the platform does.
 */
export function computeOrderMoney(
  lines: readonly CartLine[],
  fees: FeeSettings,
  requestedDiscountPaise = 0
): OrderMoney {
  // Validated first and zeroed second, deliberately: a corrupt fee configuration must still
  // throw on a UPI_VPA or RAZORPAY_CONNECT event rather than being masked by the rail that
  // ignores it.
  const configuredBps = requireNonNegativeInt(fees.platformFeeBps, "platformFeeBps");
  const configuredFlat = requireNonNegativeInt(fees.platformFeeFlatPaise, "platformFeeFlatPaise");

  // An ALLOWLIST of one. See the doc comment: a rail added later charges nothing until someone
  // decides it should, which is the opposite of how `!== "UPI_VPA"` behaved.
  const feeIsCollectible = fees.paymentMode === "GATEWAY";
  const bps = feeIsCollectible ? configuredBps : 0;
  const flat = feeIsCollectible ? configuredFlat : 0;

  let subtotalPaise = 0;
  let ticketCount = 0;
  let paidTicketCount = 0;

  for (const line of lines) {
    const unit = requireNonNegativeInt(line.unitPricePaise, "unitPricePaise");
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new CheckoutError(`quantity must be a positive whole number, got ${line.quantity}`);
    }
    subtotalPaise += unit * line.quantity;
    ticketCount += line.quantity;
    if (unit > 0) paidTicketCount += line.quantity;
  }

  const discountPaise = Math.min(
    Math.max(Math.trunc(requestedDiscountPaise) || 0, 0),
    subtotalPaise
  );
  const netPaise = subtotalPaise - discountPaise;

  const platformFeeFlatPaise = netPaise === 0 ? 0 : flat * paidTicketCount;
  const platformFeePaise =
    netPaise === 0 ? 0 : roundHalfUp(netPaise * bps, 10_000) + platformFeeFlatPaise;

  // GST, validated with the other inputs and computed on the discounted amounts. Each snapshot is
  // what was actually charged: a rate on a zero base charged nothing and records 0.
  const ticketGstBps = requireNonNegativeInt(fees.ticketGstBps, "ticketGstBps");
  const feeGstBps = requireNonNegativeInt(fees.feeGstBps, "feeGstBps");
  const ticketGstPaise = roundHalfUp(netPaise * ticketGstBps, 10_000);
  const feeGstPaise = roundHalfUp(platformFeePaise * feeGstBps, 10_000);

  const totalPaise =
    netPaise +
    ticketGstPaise +
    (fees.feeBearer === "BUYER" ? platformFeePaise + feeGstPaise : 0);

  return {
    subtotalPaise,
    discountPaise,
    platformFeePaise,
    gatewayFeePaise: 0,
    // Clamped for the same reason the discount is: a negative total is a refund issued through
    // the checkout endpoint. Unreachable given the clamps above, asserted anyway.
    totalPaise: Math.max(0, totalPaise),
    feeBearerSnapshot: fees.feeBearer,
    platformFeeBpsSnapshot: bps,
    ticketGstPaise,
    ticketGstBpsSnapshot: netPaise > 0 ? ticketGstBps : 0,
    feeGstPaise,
    feeGstBpsSnapshot: platformFeePaise > 0 ? feeGstBps : 0,
    platformFeeFlatPaise,
    paidTicketCount,
    ticketCount,
  };
}

/**
 * A stored platform fee split back into the two parts `computeOrderMoney()` added together: the
 * percentage of the discounted subtotal, and the flat per-ticket component. **Display only** — it
 * reads the order's own snapshot columns and never recomputes what was charged; the stored
 * `platformFeePaise` stays the authority, and the two parts always sum to it.
 *
 * It exists because the order page printed the whole fee beside the percentage alone —
 * "Platform fee (2.00%) ₹15.50" on a ₹25 cart — which QA read as a 38% fee (D9, 05/12/2026). It
 * was ₹0.50 at 2% plus ₹3 × 5 tickets. The flat rate itself is not snapshotted per order, so the
 * per-ticket part is derived as the remainder, with the same rounding the charge used.
 *
 * `null` when the snapshot cannot be split honestly (a percentage part larger than the stored
 * fee means the columns disagree); the caller then shows the fee as one line.
 */
export function splitPlatformFee(order: {
  subtotalPaise: number;
  discountPaise: number;
  platformFeePaise: number;
  platformFeeBpsSnapshot: number;
}): { percentPaise: number; perTicketPaise: number } | null {
  const net = order.subtotalPaise - order.discountPaise;
  if (order.platformFeePaise === 0) return { percentPaise: 0, perTicketPaise: 0 };
  if (net <= 0 || order.platformFeeBpsSnapshot < 0) return null;
  const percentPaise = roundHalfUp(net * order.platformFeeBpsSnapshot, 10_000);
  const perTicketPaise = order.platformFeePaise - percentPaise;
  if (perTicketPaise < 0) return null;
  return { percentPaise, perTicketPaise };
}

/**
 * `totalPaise − platformFeePaise − gatewayFeePaise − refundedPaise` (BLUEPRINT.md §4.6).
 *
 * Reads only stored columns, never `Organization`, so it reproduces the same number for a
 * historical order for ever.
 */
export function organizerNetPaise(order: {
  totalPaise: number;
  platformFeePaise: number;
  /** Required, not optional: a caller that forgot it would pay IntelliForge's GST to the organizer. */
  feeGstPaise: number;
  gatewayFeePaise: number;
  refundedPaise?: number;
  feeBearerSnapshot?: FeeBearer;
}): number {
  // Under BUYER bearing the platform fee is *inside* totalPaise; under ORGANIZER it was never
  // charged to the buyer and still has to come out of the settlement. Both subtract it — and its
  // GST, which travels with it. GST on *tickets* is not subtracted: it is the organizer's tax,
  // collected on their behalf, and it is paid out to them with the ticket money.
  return (
    order.totalPaise -
    order.platformFeePaise -
    order.feeGstPaise -
    order.gatewayFeePaise -
    (order.refundedPaise ?? 0)
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Identifiers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Application-side id, so ticket rows can be built (and their answers addressed) before the
 * transaction opens. Prisma's `createMany` does not return ids on every provider, and reading
 * them back would be a second round trip inside the lock window.
 */
function newId(): string {
  return `c${Date.now().toString(36)}${crypto.randomBytes(9).toString("hex")}`;
}

/** `EF-8KQ2M4`. 32^6 ≈ 1.07e9; a collision is a clean unique-index retry, not a corruption. */
export function generateOrderReference(): string {
  const bytes = crypto.randomBytes(REFERENCE_LENGTH);
  let out = "";
  for (let i = 0; i < REFERENCE_LENGTH; i++) {
    out += REFERENCE_ALPHABET[bytes[i] & 31];
  }
  return `EF-${out}`;
}

/** 32 random bytes, base64url. The bearer credential at `/t/[token]` (BLUEPRINT.md §4.3). */
function generateTicketToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * `EF-8KQ2M4-03`. **Deterministic on purpose**, and unique-indexed in the schema.
 *
 * A second ticket batch for the same order would collide on this index and be rejected by
 * Postgres. That is the backstop underneath the `status = 'PENDING'` claim — not the primary
 * guard, but the one that turns a hypothetical double-issue into a loud failure instead of two
 * valid QR codes for one seat.
 */
export function ticketCodeFor(reference: string, index: number): string {
  return `${reference}-${String(index + 1).padStart(2, "0")}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// The checkout envelope stored on Order.formSnapshot
// ─────────────────────────────────────────────────────────────────────────────

/** One entry per ticket the order will mint, in the exact order they will be minted. */
export type TicketPlanEntry = { ticketTypeId: string };

export type AttendeeSnapshot = {
  name: string;
  email: string | null;
  phone: string | null;
};

/**
 * What `markOrderPaid()` needs that the webhook cannot possibly carry.
 *
 * A Razorpay webhook is a payment id and an order id. Minting a ticket batch also needs the
 * attendee list and the validated registration answers, and those were supplied by the buyer
 * minutes earlier, so they have to be durable on the order. `Order.formSnapshot` is the only
 * `Json` column on `Order`, and it already exists to carry exactly this era of the checkout.
 *
 * **This is an additive extension, and it is compatible by construction.** The envelope is
 * `snapshotForm(...)` plus one extra key. `restoreForm()` parses with a non-strict Zod object,
 * so it strips `checkout` and returns precisely the snapshot it would have returned without
 * it — exports, re-validation and the order detail view are unaffected.
 * `tests/unit/checkout.test.ts` asserts that round trip rather than assuming it.
 */
export const CHECKOUT_ENVELOPE_KEY = "checkout" as const;

export type CheckoutEnvelope = {
  version: 1;
  plan: TicketPlanEntry[];
  attendees: AttendeeSnapshot[];
  submission: ValidatedSubmission;
};

type StoredFormSnapshot = Record<string, unknown> & {
  [CHECKOUT_ENVELOPE_KEY]?: CheckoutEnvelope;
};

/**
 * Exported so the organizer's order page can show what a buyer submitted before payment. The
 * answers do not exist as `RegistrationAnswer` rows until `markOrderPaid()` — this is the only
 * place they live until then — and a second parser would drift from the one the mint reads.
 */
export function readEnvelope(formSnapshot: unknown): CheckoutEnvelope | null {
  if (!formSnapshot || typeof formSnapshot !== "object") return null;
  const raw = (formSnapshot as StoredFormSnapshot)[CHECKOUT_ENVELOPE_KEY];
  if (!raw || typeof raw !== "object") return null;
  const envelope = raw as Partial<CheckoutEnvelope>;
  if (!Array.isArray(envelope.plan) || !Array.isArray(envelope.attendees)) return null;
  if (!envelope.submission || typeof envelope.submission !== "object") return null;
  return {
    version: 1,
    plan: envelope.plan,
    attendees: envelope.attendees,
    submission: {
      order: envelope.submission.order ?? {},
      tickets: envelope.submission.tickets ?? [],
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// createPendingOrder
// ─────────────────────────────────────────────────────────────────────────────

export type BuyerInput = {
  name: string;
  email: string;
  phone?: string | null;
};

export type AttendeeInput = {
  name?: string | null;
  email?: string | null;
  phone?: string | null;
};

export type CreatePendingOrderInput = {
  eventId: string;
  buyer: BuyerInput;
  items: readonly { ticketTypeId: string; quantity: number }[];
  /** Raw and untrusted. `tickets[i]` is the answer map for the i-th ticket in the plan. */
  form?: { order?: unknown; tickets?: readonly unknown[] };
  /** Positionally aligned with the ticket plan. Missing entries fall back to the buyer. */
  attendees?: readonly AttendeeInput[];
  promoCode?: string | null;
  ttlMinutes?: number;
  ipAddress?: string | null;
  userAgent?: string | null;
  /**
   * Which link brought this booking — advisory, from the buyer's browser (PLAN-ORDER-ATTRIBUTION.md).
   * Re-normalised by `attributionColumns()` before the write; never read by pricing or any gate.
   * Only public checkout sets it: comp invites and imports leave it unset, so the columns stay
   * NULL ("no link data") rather than carrying a source somebody made up.
   */
  attribution?: Attribution | null;
  now?: Date;
  /**
   * Passed straight through to `takeHold()`, plus the one gate this function checks itself
   * (`EVENT_NOT_PUBLISHED`, read before any seat is reserved). See
   * `TakeHoldInput.salesGateOverride` for what it can and cannot relax.
   *
   * `src/lib/invites.ts` is the only caller that sets it. `/api/checkout/hold` must never
   * forward a client-supplied value into this field — the override is a *decision made by an
   * authenticated organizer*, and a body key that reached it would make every gate below
   * optional at a buyer's request.
   */
  salesGateOverride?: TakeHoldInput["salesGateOverride"];
};

export type CreateOrderFailureReason =
  | HoldFailureReason
  | "EVENT_NOT_FOUND"
  | "EVENT_NOT_PUBLISHED"
  | "FORM_INVALID"
  | "PROMO_INVALID"
  /**
   * The event collects by direct UPI and its organization has no usable `collectionVpa`.
   *
   * There is no order that can be written here that anybody could ever pay: the checkout page
   * would have to render a UPI link addressed to nobody, and the seats would sit held until
   * the TTL expired. Refusing costs a buyer a page; accepting costs them a reservation against
   * an event that cannot take their money.
   *
   * Deliberately its own reason rather than folded into `EVENT_NOT_PUBLISHED`. This is the one
   * refusal in this list that is entirely the organizer's to fix, and the dashboard has to be
   * able to say so — "add your UPI id in Settings" is actionable, "not on sale" is not.
   */
  | "UPI_NOT_CONFIGURED"
  /**
   * The event sells through the organizer's own Razorpay account (`RAZORPAY_CONNECT`) and the
   * organization has no LIVE connection: never connected, disconnected, or revoked from
   * Razorpay's side. The `UPI_NOT_CONFIGURED` of the third rail, for the same reasons: refused
   * before a seat is held, gated on there being money to collect, and its own reason because it
   * is the organizer's to fix ("reconnect Razorpay in Settings"). 409 at `/api/checkout/hold`.
   */
  | "GATEWAY_NOT_CONNECTED"
  | "ORDER_WRITE_FAILED";

export type PendingOrderSummary = {
  id: string;
  reference: string;
  status: OrderStatus;
  orgId: string;
  eventId: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string | null;
  money: OrderMoney;
  /**
   * The rail this order was taken on, as written to `Order.paymentModeSnapshot`.
   *
   * Reported back so a caller does not have to re-read the event to decide what to show next —
   * a gateway order goes on to `attachRazorpayOrder()`, a UPI one to
   * `getUpiPaymentInstruction()`. It is the *snapshot*, not `Event.paymentMode`: an organizer
   * who flips the rail a second later must not change what this buyer was told to do.
   */
  paymentModeSnapshot: PaymentMode;
  promoCodeId: string | null;
  ticketCount: number;
  items: CartLine[];
  createdAt: Date;
};

export type CreatePendingOrderResult =
  | {
      ok: true;
      order: PendingOrderSummary;
      hold: { id: string; expiresAt: Date };
      /** `false` only when `totalPaise === 0`. §4.7: only a zero total skips Razorpay. */
      requiresPayment: boolean;
      promo: { id: string; code: string; discountPaise: number } | null;
    }
  | {
      ok: false;
      reason: CreateOrderFailureReason;
      message: string;
      ticketTypeId?: string;
      /** Present for every inventory refusal, so a 409 can say what is left. */
      availability?: TierAvailability[];
      /** Present for `FORM_INVALID`. */
      issues?: SubmissionIssue[];
      /** Present for `PROMO_INVALID`. */
      promoReason?: PromoFailureReason;
    };

/**
 * Validate a cart, price it, reserve the seats, and write a PENDING order.
 *
 * Order of operations, and why it is this order:
 *
 *   1. **Read** event, org fee settings, tiers and live registration fields.
 *   2. **Validate the registration form** (`validateSubmission`) — before any seat is reserved,
 *      so a buyer who mistyped their t-shirt size does not briefly consume inventory.
 *   3. **Quote the promo** (read-only).
 *   4. **Take the hold.** Inventory is the scarcest resource and the most common refusal, and
 *      `takeHold()` is all-or-nothing across tiers.
 *   5. **One transaction**: redeem the promo (conditional UPDATE), write `Order` +
 *      `OrderItem[]`, and link the hold to the order. All four share a fate.
 *   6. If step 5 fails, **release the hold** — the compensation for the one resource acquired
 *      outside the transaction.
 *
 * The promo is redeemed here rather than at payment because the alternative fails *after* the
 * buyer has paid; see `src/lib/promo.ts`.
 *
 * `Hold.orderId` is written here. That is the one `Hold` column this module touches — never
 * `Hold.status`, never any of the three counters, which stay `src/lib/inventory.ts`'s alone.
 * `TakeHoldInput.orderId` documents the link as "usually attached later, when the order row
 * exists", and BLUEPRINT.md §5.1 requires that a sold-out cart create **no order row**, so the
 * hold has to come first and the link afterwards.
 */
/**
 * How many answers already reference each capped option, for the approximate caps.
 *
 * Returns null when no live field on the event carries an `optionLimits` map, so the common case
 * — every event that does not cap anything — costs zero extra queries.
 *
 * **Counted over answers on PAID and PENDING orders**, not on tickets. A pending cart is holding
 * a size in exactly the way it is holding a seat, and ignoring it would let a rush past the cap
 * before any of them paid. Cancelled and failed orders are excluded so an abandoned cart gives
 * its size back — which is the same compensation `releaseAbandonedPromos()` performs for a promo
 * redemption, arrived at from the other direction: here the count is derived, so nothing has to
 * be released.
 *
 * The result is a snapshot and the caps are approximate by design; see `optionLimits` in the
 * schema for why making them exact would cost a lock on the money path.
 */
async function loadOptionUsage(
  eventId: string,
  fields: readonly { id: string; archivedAt: Date | null; optionLimits: unknown }[]
): Promise<OptionUsageContext | null> {
  const limits: Record<string, Record<string, number>> = {};

  for (const field of fields) {
    if (field.archivedAt !== null) continue;
    const raw = field.optionLimits;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const parsed: Record<string, number> = {};
    for (const [option, value] of Object.entries(raw as Record<string, unknown>)) {
      // Anything that is not a non-negative whole number is ignored rather than trusted. This
      // column is JSON, so it has no column type to lean on.
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        parsed[option] = value;
      }
    }
    if (Object.keys(parsed).length > 0) limits[field.id] = parsed;
  }

  const cappedFieldIds = Object.keys(limits);
  if (cappedFieldIds.length === 0) return null;

  const answers = await prisma.registrationAnswer.findMany({
    where: {
      fieldId: { in: cappedFieldIds },
      OR: [
        { order: { status: { in: ["PAID", "PENDING", "PARTIALLY_REFUNDED"] } } },
        { ticket: { order: { status: { in: ["PAID", "PENDING", "PARTIALLY_REFUNDED"] } } } },
      ],
    },
    select: { fieldId: true, value: true, valueJson: true },
  });

  const used: Record<string, Record<string, number>> = {};
  for (const answer of answers) {
    const bucket = (used[answer.fieldId] ??= {});
    // A SELECT stores its choice in `value`; a MULTISELECT stores an array in `valueJson`. Both
    // count, and a cap on a multi-select option means "this many people may pick it".
    const chosen = Array.isArray(answer.valueJson)
      ? (answer.valueJson as unknown[]).filter((v): v is string => typeof v === "string")
      : answer.value
        ? [answer.value]
        : [];
    for (const option of chosen) bucket[option] = (bucket[option] ?? 0) + 1;
  }

  return { limits, used };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cart → lines → money. Shared by createPendingOrder() and quoteOrder().
// ─────────────────────────────────────────────────────────────────────────────

type CartLineFailure = {
  ok: false;
  reason: Extract<CreateOrderFailureReason, "INVALID_QUANTITY" | "EMPTY_REQUEST" | "TIER_NOT_FOUND" | "TIER_ARCHIVED">;
  message: string;
  ticketTypeId?: string;
};

/**
 * The requested items as priced cart lines: duplicates merged exactly as `takeHold()` merges
 * them, sorted by tier id, each priced from the tier row and never from the request.
 *
 * Pure. Extracted from `createPendingOrder()` so `quoteOrder()` builds the cart the hold builds —
 * a quote assembled from a second copy of this loop is a quote that can disagree with the charge.
 */
function buildCartLines(
  ticketTypes: readonly { id: string; name: string; pricePaise: number; archivedAt: Date | null }[],
  items: readonly { ticketTypeId: string; quantity: number }[] | undefined
): { ok: true; lines: CartLine[] } | CartLineFailure {
  const merged = new Map<string, number>();
  for (const item of items ?? []) {
    if (!item?.ticketTypeId) continue;
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      return {
        ok: false,
        reason: "INVALID_QUANTITY",
        message: "Ticket quantity must be a whole number greater than zero",
        ticketTypeId: item.ticketTypeId,
      };
    }
    merged.set(item.ticketTypeId, (merged.get(item.ticketTypeId) ?? 0) + item.quantity);
  }
  if (merged.size === 0) {
    return { ok: false, reason: "EMPTY_REQUEST", message: "Select at least one ticket" };
  }

  const tiersById = new Map(ticketTypes.map((t) => [t.id, t]));
  const lines: CartLine[] = [];
  for (const [ticketTypeId, quantity] of [...merged].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const tier = tiersById.get(ticketTypeId);
    if (!tier) {
      return {
        ok: false,
        reason: "TIER_NOT_FOUND",
        message: "Ticket type not found",
        ticketTypeId,
      };
    }
    if (tier.archivedAt) {
      return {
        ok: false,
        reason: "TIER_ARCHIVED",
        message: "That ticket type is no longer available",
        ticketTypeId,
      };
    }
    lines.push({
      ticketTypeId,
      quantity,
      unitPricePaise: tier.pricePaise,
      tierNameSnapshot: tier.name,
    });
  }
  return { ok: true, lines };
}

type PricedCart =
  | {
      ok: true;
      money: OrderMoney;
      promo: { id: string; code: string; discountPaise: number } | null;
    }
  | { ok: false; reason: "PROMO_INVALID"; message: string; promoReason: PromoFailureReason };

/**
 * The org columns `priceCart()` reads: the fee override, the fee bearer and the GST overrides.
 * Spread into both `createPendingOrder()`'s and `quoteOrder()`'s selects so the two cannot drift.
 */
const PRICING_ORG_SELECT = {
  platformFeeBps: true,
  platformFeeFlatPaise: true,
  feeBearer: true,
  ticketGstBps: true,
  feeGstBps: true,
} as const;

/**
 * Fee rate, GST rates, promo quote and `computeOrderMoney()` — the whole of how a cart is priced.
 *
 * **Reads only.** `validatePromoCode()` checks a code against its cap without claiming a
 * redemption; the claim is `redeemPromoCode()`'s conditional UPDATE inside
 * `createPendingOrder()`'s transaction, and nothing here may move it. That is what lets
 * `quoteOrder()` call this freely: a quote that redeemed would let a page reload burn a capped
 * code.
 */
async function priceCart(args: {
  orgId: string;
  eventId: string;
  org: Parameters<typeof feeRateForOrder>[0] & GstOverride & { feeBearer: FeeBearer };
  paymentMode: PaymentMode;
  lines: readonly CartLine[];
  promoCode?: string | null;
  now: Date;
}): Promise<PricedCart> {
  const { lines, now } = args;

  // The org's override when it has one, else the platform rate — and the platform row is read
  // only for a GATEWAY order that needs it. `feeRateForOrder()` is the one definition; see
  // src/lib/platform-fees.ts. Read before any transaction opens, like every other input here.
  // GST likewise: the org's overrides, else the platform rates (src/lib/platform-gst.ts), read
  // beside the fee rate rather than after it.
  const [rate, gst] = await Promise.all([
    feeRateForOrder(args.org, args.paymentMode),
    gstRatesForOrder(args.org),
  ]);
  const fees: FeeSettings = {
    platformFeeBps: rate.bps,
    platformFeeFlatPaise: rate.flatPaise,
    feeBearer: args.org.feeBearer,
    // The event's rail, not the org's default. `Organization.defaultPaymentMode` only seeds new
    // events; the live rail is per event and is what `paymentModeSnapshot` records.
    paymentMode: args.paymentMode,
    ticketGstBps: gst.ticketGstBps,
    feeGstBps: gst.feeGstBps,
  };

  const gross = computeOrderMoney(lines, fees, 0);

  let promo: { id: string; code: string; discountPaise: number } | null = null;
  if (args.promoCode && args.promoCode.trim()) {
    // The SAME `lines` go to both the quote and the recompute below: the promo engine derives
    // the `minQuantity` gate (`countPaidTickets()`) and the per-line-capped `FLAT_PER_TICKET`
    // discount from them, so the two can never be measured against different carts. Paid tiers
    // only, like the flat platform fee — `gross.paidTicketCount` applies the same rule, but the
    // promo engine owns its definition.
    const quoted = await validatePromoCode({
      orgId: args.orgId,
      eventId: args.eventId,
      code: args.promoCode,
      subtotalPaise: gross.subtotalPaise,
      lines,
      now,
    });
    if (!quoted.ok) {
      return {
        ok: false,
        reason: "PROMO_INVALID",
        message: quoted.message,
        promoReason: quoted.reason,
      };
    }
    promo = {
      id: quoted.promo.id,
      code: quoted.promo.code,
      // Recomputed from the pure function rather than trusted from the quote, so the number
      // written to the order is derived from the same code path a test can exercise directly.
      // Whatever the type, the result is one number that `computeOrderMoney()` clamps and
      // `discountPaise` stores; nothing after this line knows or asks which kind of code it was.
      discountPaise: computeDiscountPaise(quoted.promo, gross.subtotalPaise, lines),
    };
  }

  return { ok: true, promo, money: computeOrderMoney(lines, fees, promo?.discountPaise ?? 0) };
}

// ─────────────────────────────────────────────────────────────────────────────
// quoteOrder — the price before "Confirm and pay", writing nothing
// ─────────────────────────────────────────────────────────────────────────────

export type QuoteFailureReason =
  | Extract<
      CreateOrderFailureReason,
      | "EVENT_NOT_FOUND"
      | "EVENT_NOT_PUBLISHED"
      | "EMPTY_REQUEST"
      | "INVALID_QUANTITY"
      | "TIER_NOT_FOUND"
      | "TIER_ARCHIVED"
      | "TIER_INVITE_ONLY"
      | "PROMO_INVALID"
    >;

export type OrderQuote = {
  money: OrderMoney;
  items: (CartLine & { lineTotalPaise: number })[];
  promo: { code: string; discountPaise: number } | null;
  paymentMode: PaymentMode;
  /** `false` only for a ₹0 total — the same rule `createPendingOrder()` reports. */
  requiresPayment: boolean;
};

export type QuoteOrderResult =
  | { ok: true; quote: OrderQuote }
  | {
      ok: false;
      reason: QuoteFailureReason;
      message: string;
      ticketTypeId?: string;
      promoReason?: PromoFailureReason;
    };

/**
 * What this cart would cost, priced by `createPendingOrder()`'s own `buildCartLines()` and
 * `priceCart()` — and **nothing written**: no hold, no order, no promo redemption, no counter.
 *
 * Advisory by construction. `/api/checkout/hold` re-prices from scratch and its numbers are the
 * ones charged; a quote can be stale by the time the buyer submits (a capped code ran out, the
 * operator moved the platform rate), and the hold's answer wins. That is why the quote carries no
 * token and the hold accepts no quoted amount.
 *
 * It deliberately does not check sales windows, per-order limits or availability. Those are
 * `takeHold()`'s, evaluated inside its conditional UPDATE, and a second read-side copy here
 * would be a check that can pass while the real one refuses.
 *
 * Refuses an unpublished event and an invite-only tier with the same reasons `/hold` gives them,
 * so this endpoint is no better an enumeration oracle than that one.
 */
export async function quoteOrder(input: {
  eventId: string;
  items: readonly { ticketTypeId: string; quantity: number }[];
  promoCode?: string | null;
  now?: Date;
}): Promise<QuoteOrderResult> {
  const now = input.now ?? new Date();

  const event = await prisma.event.findUnique({
    where: { id: input.eventId },
    select: {
      id: true,
      orgId: true,
      status: true,
      paymentMode: true,
      org: { select: PRICING_ORG_SELECT },
      ticketTypes: {
        select: { id: true, name: true, pricePaise: true, archivedAt: true, inviteOnly: true },
      },
    },
  });
  if (!event) return { ok: false, reason: "EVENT_NOT_FOUND", message: "Event not found" };
  if (event.status !== "PUBLISHED") {
    return {
      ok: false,
      reason: "EVENT_NOT_PUBLISHED",
      message: "Tickets for this event are not on sale",
    };
  }

  const built = buildCartLines(event.ticketTypes, input.items);
  if (!built.ok) return built;

  // `takeHold()` refuses an invite-only tier from public checkout; a quote for one would price a
  // comp tier nobody outside the organizer can buy. Same 404-shaped reason as `/hold`.
  const inviteOnly = event.ticketTypes.find(
    (t) => t.inviteOnly && built.lines.some((l) => l.ticketTypeId === t.id)
  );
  if (inviteOnly) {
    return {
      ok: false,
      reason: "TIER_INVITE_ONLY",
      message: "Ticket type not found",
      ticketTypeId: inviteOnly.id,
    };
  }

  const priced = await priceCart({
    orgId: event.orgId,
    eventId: event.id,
    org: event.org,
    paymentMode: event.paymentMode,
    lines: built.lines,
    promoCode: input.promoCode,
    now,
  });
  if (!priced.ok) return priced;

  return {
    ok: true,
    quote: {
      money: priced.money,
      items: built.lines.map((l) => ({ ...l, lineTotalPaise: l.unitPricePaise * l.quantity })),
      promo: priced.promo
        ? { code: priced.promo.code, discountPaise: priced.promo.discountPaise }
        : null,
      paymentMode: event.paymentMode,
      requiresPayment: priced.money.totalPaise > 0,
    },
  };
}

export async function createPendingOrder(
  input: CreatePendingOrderInput
): Promise<CreatePendingOrderResult> {
  const now = input.now ?? new Date();

  const event = await prisma.event.findUnique({
    where: { id: input.eventId },
    select: {
      id: true,
      orgId: true,
      status: true,
      // Read for the hold TTL clamp, not for display. `endsAt`, not `startsAt`: an event is
      // sellable until it ends (`takeHold()` refuses on `endsAt <= now`), so bounding a UPI
      // hold by the start time truncated every door sale to the floor. See
      // `upiHoldTtlMinutes()`.
      endsAt: true,
      timezone: true,
      // Read for the age floors, not for display: `minAgeYears` is measured "on the day of the
      // event", which is what every event with an age limit means by it.
      startsAt: true,
      paymentMode: true,
      org: {
        select: {
          ...PRICING_ORG_SELECT,
          collectionVpa: true,
        },
      },
      ticketTypes: {
        select: {
          id: true,
          name: true,
          pricePaise: true,
          archivedAt: true,
          minAgeYears: true,
        },
      },
      fields: true,
    },
  });

  if (!event) {
    return { ok: false, reason: "EVENT_NOT_FOUND", message: "Event not found" };
  }
  if (event.status !== "PUBLISHED" && input.salesGateOverride?.allowUnpublished !== true) {
    return {
      ok: false,
      reason: "EVENT_NOT_PUBLISHED",
      message: "Tickets for this event are not on sale",
    };
  }

  // The rail, resolved once and snapshotted below. Read from the event, never from
  // `Organization.defaultPaymentMode` — that only ever seeds a new event (schema, `Event.
  // paymentMode`), and reading it here would move a live event's rail the moment an org
  // changed its default.
  const paymentMode = event.paymentMode;
  // Usable, not merely present: `collectionVpa` has no DB CHECK (the NPCI handle list moves
  // faster than migrations do), so a row written by a script or before `validations.ts` existed
  // can be well-formed nonsense. The refusal itself is below, once the total is known.
  const canCollectByUpi = isValidVpa(event.org.collectionVpa ?? "");

  // Merge duplicate tier ids exactly as takeHold does, so the cart, the hold and the order
  // items cannot disagree about how many seats were asked for. Shared with `quoteOrder()`.
  const built = buildCartLines(event.ticketTypes, input.items);
  if (!built.ok) return built;
  const lines = built.lines;

  // The ticket plan: one entry per admission, in mint order. `validateSubmission`,
  // `buildAnswerRows` and the `createMany` below all index into this same list, which is what
  // keeps an attendee's answers attached to their own ticket.
  const plan: TicketPlanEntry[] = [];
  for (const line of lines) {
    for (let i = 0; i < line.quantity; i++) plan.push({ ticketTypeId: line.ticketTypeId });
  }

  const fields: FormFieldDef[] = event.fields.map(toFormFieldDef);
  const rawTicketAnswers = input.form?.tickets ?? [];

  /*
   * Which field is the date of birth is a question about the *event*, answered from the rows
   * loaded above — `FormFieldDef` carries no `semantic` on purpose. Archived fields are excluded:
   * a floor must be checked against the question buyers are being asked now.
   *
   * Null when the event asks for no birthday, which disables every age check. That is deliberate
   * — a tier carrying a floor on an event with no DOB field is a floor that cannot be evaluated,
   * and refusing every buyer on a misconfigured tier is worse than admitting one who is young.
   */
  const dateOfBirthFieldId =
    event.fields.find((f) => f.semantic === "DATE_OF_BIRTH" && f.archivedAt === null)?.id ?? null;

  const minAgeByTicketType: Record<string, number> = {};
  const tierNames: Record<string, string> = {};
  for (const tier of event.ticketTypes) {
    tierNames[tier.id] = tier.name;
    if (tier.minAgeYears !== null) minAgeByTicketType[tier.id] = tier.minAgeYears;
  }

  const optionUsage = await loadOptionUsage(event.id, event.fields);

  const submissionResult = validateSubmission(
    fields,
    {
      order: input.form?.order,
      tickets: plan.map((entry, index) => ({
        ticketTypeId: entry.ticketTypeId,
        answers: rawTicketAnswers[index],
      })),
    },
    {
      eligibility: {
        /*
         * Race day in the EVENT'S OWN ZONE, not UTC. A 05:00 IST flag-off is 23:30 UTC the
         * previous day, so reducing the instant in UTC made every entrant a year young and
         * refused anybody sitting exactly on the floor — and an early-morning race is precisely
         * the kind of event that carries an age limit.
         */
        asOfDate: calendarDateIn(event.startsAt, event.timezone),
        dateOfBirthFieldId,
        minAgeByTicketType,
        tierNames,
      },
      ...(optionUsage ? { optionUsage } : {}),
    }
  );
  if (!submissionResult.ok) {
    return {
      ok: false,
      reason: "FORM_INVALID",
      message: submissionResult.issues[0]?.message ?? "Please check the registration form",
      issues: submissionResult.issues,
    };
  }

  // Fee rate + promo quote + money, in one helper that `quoteOrder()` also calls, so the number a
  // buyer is shown before "Confirm and pay" is produced by exactly the code that prices the order.
  const priced = await priceCart({
    orgId: event.orgId,
    eventId: event.id,
    org: event.org,
    paymentMode: event.paymentMode,
    lines,
    promoCode: input.promoCode,
    now,
  });
  if (!priced.ok) return priced;
  const { promo, money } = priced;

  // A UPI_VPA event whose org has no usable collection VPA cannot take money. Refused here
  // rather than after the hold, so a misconfigured event never briefly consumes inventory —
  // and refused rather than quietly falling back to the gateway, because that would route an
  // organizer's takings through a merchant account they were never onboarded to (the schema
  // note on `Organization.defaultPaymentMode` says exactly this).
  //
  // **Gated on there being something to collect.** A ₹0 order skips payment entirely
  // (BLUEPRINT.md §4.7) and never renders an intent link, so a missing VPA is irrelevant to it.
  // Checking before the total was known would have stopped an organizer with no UPI id from
  // running a free meetup at all, and would have turned a 100% promo code — the case §4.6 is
  // careful to route *away* from a gateway — into a refusal.
  if (paymentMode === "UPI_VPA" && money.totalPaise > 0 && !canCollectByUpi) {
    return {
      ok: false,
      reason: "UPI_NOT_CONFIGURED",
      message: "This organizer has not finished setting up UPI payments for this event",
    };
  }

  // The same refusal for the third rail: an event selling through the organizer's own Razorpay
  // account, whose organization has no live connection, cannot take money. Same place, same
  // gating on there being something to collect (a ₹0 connected cart is a free cart like any
  // other and never reaches Razorpay), and before `takeHold()` so nothing is reserved.
  //
  // A cheap status read, deliberately NOT `getConnectCreds()`: that may refresh tokens under a
  // row lock with a network call inside, and this runs on the public, DoS-shaped hold endpoint.
  // A token that turns out to be dead is caught one step later by `attachRazorpayOrder()`, which
  // does need real credentials. `lastIssue` is NOT a refusal here: it is a hint recorded from a
  // past refusal, and only a later successful call can clear it, so refusing on it would make the
  // flag permanent.
  if (paymentMode === "RAZORPAY_CONNECT" && money.totalPaise > 0) {
    const connection = await getConnectionStatus(event.orgId);
    if (!connection?.connected) {
      return {
        ok: false,
        reason: "GATEWAY_NOT_CONNECTED",
        message: "This organizer's Razorpay account is not connected, so tickets cannot be sold right now",
      };
    }
    // A TEST-mode connection on a production deploy: Razorpay's test Checkout would "pay" with a
    // fake card and the webhook would mint real tickets. Refused before a seat is held; the same
    // check in `attachConnectedOrder()` catches a connection that changed after this read.
    if (isTestModeRefusedHere(connection.mode)) {
      return {
        ok: false,
        reason: "GATEWAY_NOT_CONNECTED",
        message: CONNECTED_TEST_MODE_MESSAGE,
      };
    }
  }

  // 4. The seats. All-or-nothing across tiers; a rollback inside takeHold returns everything.
  //
  // The TTL is the one thing the rail changes about the hold. `takeHold()` already takes
  // `ttlMinutes`; nothing in `src/lib/inventory.ts` needs to know this rail exists, and it must
  // not — the three counters and the reap are its alone.
  //
  // `RAZORPAY_CONNECT` takes the gateway TTL, not the UPI one: Razorpay Checkout confirms in
  // seconds through a webhook, and the long UPI window exists only because a human has to read
  // a bank app on that rail.
  const held = await takeHold({
    eventId: event.id,
    items: lines.map((l) => ({ ticketTypeId: l.ticketTypeId, quantity: l.quantity })),
    ttlMinutes:
      input.ttlMinutes ??
      (paymentMode === "UPI_VPA" ? upiHoldTtlMinutes(now, event.endsAt) : HOLD_TTL_MINUTES),
    ...(input.salesGateOverride ? { salesGateOverride: input.salesGateOverride } : {}),
  });
  if (!held.ok) {
    return {
      ok: false,
      reason: held.reason,
      message: held.message,
      ...(held.ticketTypeId ? { ticketTypeId: held.ticketTypeId } : {}),
      availability: held.availability,
    };
  }

  // The seats are taken: tell the public page. Not inside takeHold() (that module knows nothing
  // of routes) and not in a transaction — it never throws and is only a cache hint.
  await revalidateEventPageForEvent(event.id);

  const buyerPhone = input.buyer.phone?.trim() ? normalizeE164(input.buyer.phone) : null;
  const attendees: AttendeeSnapshot[] = plan.map((_, index) => {
    const supplied = input.attendees?.[index];
    return {
      name: supplied?.name?.trim() || input.buyer.name,
      email: supplied?.email?.trim() || input.buyer.email,
      phone: supplied?.phone?.trim() ? normalizeE164(supplied.phone) : buyerPhone,
    };
  });

  const envelope: CheckoutEnvelope = {
    version: 1,
    plan,
    attendees,
    submission: submissionResult.value,
  };
  const formSnapshot = {
    ...snapshotForm(fields, { ticketTypeIds: lines.map((l) => l.ticketTypeId), capturedAt: now }),
    [CHECKOUT_ENVELOPE_KEY]: envelope,
  };

  // 5. Order + items + promo redemption + hold link, atomically.
  let created: { id: string; reference: string; createdAt: Date } | null = null;
  let promoFailure: { message: string; reason: PromoFailureReason } | null = null;

  try {
    created = await prisma.$transaction(async (tx) => {
      if (promo) {
        const redeemed = await redeemPromoCode(promo.id, tx, now);
        if (!redeemed.ok) {
          promoFailure = { message: redeemed.message, reason: redeemed.reason };
          throw new PromoRollback();
        }
      }

      for (let attempt = 1; attempt <= REFERENCE_ATTEMPTS; attempt++) {
        const reference = generateOrderReference();
        try {
          const order = await tx.order.create({
            data: {
              orgId: event.orgId,
              eventId: event.id,
              reference,
              status: "PENDING",
              buyerName: input.buyer.name.trim(),
              buyerEmail: input.buyer.email.trim().toLowerCase(),
              buyerPhone,
              subtotalPaise: money.subtotalPaise,
              discountPaise: money.discountPaise,
              platformFeePaise: money.platformFeePaise,
              gatewayFeePaise: money.gatewayFeePaise,
              totalPaise: money.totalPaise,
              feeBearerSnapshot: money.feeBearerSnapshot,
              platformFeeBpsSnapshot: money.platformFeeBpsSnapshot,
              ticketGstPaise: money.ticketGstPaise,
              ticketGstBpsSnapshot: money.ticketGstBpsSnapshot,
              feeGstPaise: money.feeGstPaise,
              feeGstBpsSnapshot: money.feeGstBpsSnapshot,
              // EXPLICIT, never the column default. The default is `GATEWAY` and that is the
              // *backfill* value for rows written before the rail existed (see the schema note
              // and the upi_vpa_collection migration) — leaning on it would silently record
              // every direct-UPI order as a gateway one, and with it every downstream refund
              // eligibility decision.
              paymentModeSnapshot: paymentMode,
              formSnapshot: formSnapshot as unknown as Prisma.InputJsonValue,
              promoCodeId: promo?.id ?? null,
              ipAddress: input.ipAddress ?? null,
              userAgent: input.userAgent ?? null,
              // Advisory marketing data. This is the hold transaction, not the four-statement
              // payment transaction, so it costs no time inside any tier lock.
              ...attributionColumns(input.attribution),
              items: {
                create: lines.map((l) => ({
                  ticketTypeId: l.ticketTypeId,
                  quantity: l.quantity,
                  unitPricePaise: l.unitPricePaise,
                  tierNameSnapshot: l.tierNameSnapshot,
                })),
              },
            },
            select: { id: true, reference: true, createdAt: true },
          });

          // The link, and the only `Hold` column this module writes.
          await tx.hold.update({ where: { id: held.hold.id }, data: { orderId: order.id } });
          return order;
        } catch (err) {
          if (isUniqueViolation(err, "reference") && attempt < REFERENCE_ATTEMPTS) continue;
          throw err;
        }
      }
      throw new CheckoutError("could not allocate a unique order reference");
    }, ORDER_TX_OPTIONS);
  } catch (err) {
    // 6. Compensate: the hold is the one resource taken outside the transaction.
    await releaseHoldQuietly(held.hold.id, event.id);
    if (promoFailure) {
      const failure: { message: string; reason: PromoFailureReason } = promoFailure;
      return {
        ok: false,
        reason: "PROMO_INVALID",
        message: failure.message,
        promoReason: failure.reason,
      };
    }
    if (err instanceof PromoRollback) {
      return { ok: false, reason: "PROMO_INVALID", message: "That promo code is no longer valid" };
    }
    return {
      ok: false,
      reason: "ORDER_WRITE_FAILED",
      message: err instanceof Error ? err.message : "Could not create the order",
    };
  }

  return {
    ok: true,
    order: {
      id: created.id,
      reference: created.reference,
      status: "PENDING",
      orgId: event.orgId,
      eventId: event.id,
      buyerName: input.buyer.name.trim(),
      buyerEmail: input.buyer.email.trim().toLowerCase(),
      buyerPhone,
      money,
      paymentModeSnapshot: paymentMode,
      promoCodeId: promo?.id ?? null,
      ticketCount: plan.length,
      items: lines,
      createdAt: created.createdAt,
    },
    hold: { id: held.hold.id, expiresAt: held.hold.expiresAt },
    // §4.7: only a zero total skips Razorpay. A mixed cart above zero does not.
    requiresPayment: money.totalPaise > 0,
    promo,
  };
}

/** Thrown inside the order transaction to roll it back. Never escapes this module. */
class PromoRollback extends Error {
  constructor() {
    super("promo redemption refused");
    this.name = "PromoRollback";
  }
}

function isUniqueViolation(err: unknown, field: string): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code !== "P2002") return false;
  const target = err.meta?.target;
  if (Array.isArray(target)) return target.includes(field);
  return typeof target === "string" ? target.includes(field) : true;
}

async function releaseHoldQuietly(holdId: string, eventId: string): Promise<void> {
  try {
    const released = await releaseHold(holdId);
    if (released.seatsReturned > 0) {
      await revalidateEventPageForEvent(eventId, { seatsReturned: true });
    }
  } catch (err) {
    // The hold expires on its own within the TTL and the reap returns the seats, so a failed
    // compensation costs availability for minutes, not correctness. Losing the original error
    // behind this one would cost a diagnosis.
    console.error("[checkout] releasing the hold after a failed order write failed:", err);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Razorpay order attachment
// ─────────────────────────────────────────────────────────────────────────────

export type AttachRazorpayResult =
  | {
      ok: true;
      razorpayOrderId: string;
      amountPaise: number;
      /**
       * The Razorpay Checkout `key` for THIS order. On `GATEWAY` the platform's publishable key
       * id; on `RAZORPAY_CONNECT` the host's OAuth `publicToken` (`rzp_(test|live)_oauth_…`) for
       * the account the order was created in. Opening Checkout with the wrong one fails, because
       * the order id only exists in one account.
       */
      keyId: string | null;
      alreadyAttached: boolean;
    }
  | {
      ok: false;
      reason:
        | "ORDER_NOT_FOUND"
        | "ORDER_NOT_PENDING"
        | "FREE_ORDER"
        | "NOT_CONFIGURED"
        | "GATEWAY_ERROR"
        /**
         * `RAZORPAY_CONNECT` only: no usable connection for the organization (never connected,
         * revoked, refresh token expired), or a DIFFERENT Razorpay account is connected now than
         * the one this order was already created in. The host must reconnect. 409.
         */
        | "GATEWAY_NOT_CONNECTED"
        /**
         * `RAZORPAY_CONNECT` only: Razorpay refused to create the order in the host's account
         * (HTTP 401 → `AUTH`, 400/403 → `ACCOUNT`, most likely KYC not finished). Recorded on
         * the connection via `recordIssue()` so the settings card can say what to fix. 409.
         */
        | "GATEWAY_ACCOUNT_REFUSED";
      message: string;
    };

/** Buyer-facing refusal for a TEST-mode connection on a production deploy. See `isTestModeRefusedHere()`. */
const CONNECTED_TEST_MODE_MESSAGE =
  "This organizer's Razorpay account is connected in test mode, so it cannot take real payments yet";

/** Buyer-facing text for a connected-rail credential failure. Never names a token or a reason code. */
function connectedCredsMessage(reason: ConnectCredsFailure | "ACCOUNT_CHANGED"): string {
  switch (reason) {
    case "NOT_CONNECTED":
    case "REFRESH_EXPIRED":
    case "ACCOUNT_CHANGED":
      return "This organizer's Razorpay account is not connected, so this payment cannot be taken right now";
    case "NOT_CONFIGURED":
      return "Payments are not configured";
    case "REFRESH_FAILED":
      return "Could not reach Razorpay. Please try again in a moment";
  }
}

/**
 * Create (or return) the Razorpay order for a PENDING order.
 *
 * Idempotent: `Order.razorpayOrderId` is unique and the write is conditional on it still being
 * null, so a double-submit from the client returns the first gateway order rather than creating
 * a second one for the same cart.
 *
 * Returns `NOT_CONFIGURED` rather than throwing when Razorpay has no credentials — the app is
 * expected to boot and to serve free events with the integration entirely unset.
 */
export async function attachRazorpayOrder(orderId: string): Promise<AttachRazorpayResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      orgId: true,
      status: true,
      reference: true,
      totalPaise: true,
      razorpayOrderId: true,
      razorpayAccountId: true,
      paymentModeSnapshot: true,
      eventId: true,
    },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  // The third rail never touches the platform key pair. Decided by the SNAPSHOT, never by
  // `Event.paymentMode`, for the reason the hold route gives: the rail was fixed when the order
  // was written. Everything below this branch is the GATEWAY path, unchanged.
  if (order.paymentModeSnapshot === "RAZORPAY_CONNECT") return attachConnectedOrder(order);

  if (order.razorpayOrderId) {
    return {
      ok: true,
      razorpayOrderId: order.razorpayOrderId,
      amountPaise: order.totalPaise,
      keyId: getRazorpayKeyId(),
      alreadyAttached: true,
    };
  }
  if (order.status !== "PENDING") {
    return { ok: false, reason: "ORDER_NOT_PENDING", message: "This order is no longer open" };
  }
  if (order.totalPaise === 0) {
    return {
      ok: false,
      reason: "FREE_ORDER",
      message: "A ₹0 order does not use Razorpay — confirm it directly",
    };
  }
  if (!isRazorpayConfigured()) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "Payments are not configured" };
  }

  const gateway = await createRazorpayOrder({
    amountPaise: order.totalPaise,
    receipt: order.reference,
    notes: { orderId: order.id, eventId: order.eventId, reference: order.reference },
  });
  if (!gateway.ok) {
    return {
      ok: false,
      reason: gateway.reason === "NOT_CONFIGURED" ? "NOT_CONFIGURED" : "GATEWAY_ERROR",
      message: gateway.message,
    };
  }

  const updated = await prisma.order.updateMany({
    where: { id: order.id, razorpayOrderId: null, status: "PENDING" },
    data: { razorpayOrderId: gateway.value.id },
  });
  if (updated.count === 0) {
    // Another request attached one first. Return theirs; ours is an orphan gateway order,
    // which costs nothing and expires on Razorpay's side.
    const fresh = await prisma.order.findUnique({
      where: { id: order.id },
      select: { razorpayOrderId: true },
    });
    if (fresh?.razorpayOrderId) {
      return {
        ok: true,
        razorpayOrderId: fresh.razorpayOrderId,
        amountPaise: order.totalPaise,
        keyId: getRazorpayKeyId(),
        alreadyAttached: true,
      };
    }
    return { ok: false, reason: "ORDER_NOT_PENDING", message: "This order is no longer open" };
  }

  return {
    ok: true,
    razorpayOrderId: gateway.value.id,
    amountPaise: order.totalPaise,
    keyId: getRazorpayKeyId(),
    alreadyAttached: false,
  };
}

/**
 * `attachRazorpayOrder()` on the `RAZORPAY_CONNECT` rail: the Razorpay order is created in the
 * HOST's account, as the host, with their OAuth access token. PLAN-RAZORPAY-CONNECT.md, "Money
 * path".
 *
 * Three properties the GATEWAY branch does not need:
 *
 *  - **`razorpayOrderId` and `razorpayAccountId` are written by ONE conditional UPDATE.** The CHECK
 *    `Order_connect_account` forbids a connected order carrying a gateway order id without the
 *    account that holds it, and the account is what the partner webhook scopes on and what a
 *    refund must be sent to. Two statements could commit the first without the second.
 *  - **The Checkout key is the host's `publicToken`**, not the platform key id.
 *  - **An already-attached order is only re-offered against the SAME account.** A host who
 *    disconnected and connected a different Razorpay account cannot have Checkout opened against
 *    an order id that lives in the old one; that is refused as `GATEWAY_NOT_CONNECTED`.
 *
 * A Razorpay refusal (401 / 400 / 403) is recorded on the connection with `recordIssue()`, and a
 * success clears it. Never throws; every failure is a typed refusal the hold route maps to a 409,
 * 502 or 503 with a message a buyer can read.
 */
async function attachConnectedOrder(order: {
  id: string;
  orgId: string;
  status: OrderStatus;
  reference: string;
  totalPaise: number;
  razorpayOrderId: string | null;
  razorpayAccountId: string | null;
  eventId: string;
}): Promise<AttachRazorpayResult> {
  if (!order.razorpayOrderId) {
    if (order.status !== "PENDING") {
      return { ok: false, reason: "ORDER_NOT_PENDING", message: "This order is no longer open" };
    }
    if (order.totalPaise === 0) {
      return {
        ok: false,
        reason: "FREE_ORDER",
        message: "A ₹0 order does not use Razorpay — confirm it directly",
      };
    }
  }

  const creds = await getConnectCreds(order.orgId);
  if (!creds.ok) {
    return {
      ok: false,
      reason:
        creds.reason === "NOT_CONFIGURED"
          ? "NOT_CONFIGURED"
          : creds.reason === "REFRESH_FAILED"
            ? "GATEWAY_ERROR"
            : "GATEWAY_NOT_CONNECTED",
      message: connectedCredsMessage(creds.reason),
    };
  }
  // Before EITHER path below, so an order attached earlier is not re-offered to Checkout either.
  if (isTestModeRefusedHere(creds.mode)) {
    return { ok: false, reason: "GATEWAY_NOT_CONNECTED", message: CONNECTED_TEST_MODE_MESSAGE };
  }

  // Already attached (a retried /hold for the same order). Hand back the key of the account that
  // holds this order, and only if it is still the connected one.
  if (order.razorpayOrderId) {
    if (order.razorpayAccountId !== creds.accountId) {
      return {
        ok: false,
        reason: "GATEWAY_NOT_CONNECTED",
        message: connectedCredsMessage("ACCOUNT_CHANGED"),
      };
    }
    return {
      ok: true,
      razorpayOrderId: order.razorpayOrderId,
      amountPaise: order.totalPaise,
      keyId: creds.publicToken,
      alreadyAttached: true,
    };
  }

  const gateway = await createConnectedOrder(creds, {
    amountPaise: order.totalPaise,
    receipt: order.reference,
    notes: { orderId: order.id, eventId: order.eventId, reference: order.reference },
  });
  if (!gateway.ok) {
    const issue = classifyConnectedRefusal(gateway.status, "createOrder");
    if (issue) {
      await recordIssue(order.orgId, issue);
      return {
        ok: false,
        reason: "GATEWAY_ACCOUNT_REFUSED",
        message:
          issue === "AUTH"
            ? "This organizer's Razorpay account needs to be reconnected before tickets can be sold"
            : "This organizer's Razorpay account cannot accept payments yet",
      };
    }
    return { ok: false, reason: "GATEWAY_ERROR", message: gateway.message };
  }
  await clearIssue(order.orgId);

  // ONE statement for both columns — see the doc comment and `Order_connect_account`.
  const updated = await prisma.order.updateMany({
    where: { id: order.id, razorpayOrderId: null, status: "PENDING" },
    data: { razorpayOrderId: gateway.value.id, razorpayAccountId: creds.accountId },
  });
  if (updated.count === 0) {
    // Another request attached one first. Return theirs if it lives in the account we hold a key
    // for; ours is an orphan Razorpay order in the host's account, which costs nothing and
    // expires on Razorpay's side.
    const fresh = await prisma.order.findUnique({
      where: { id: order.id },
      select: { razorpayOrderId: true, razorpayAccountId: true },
    });
    if (fresh?.razorpayOrderId && fresh.razorpayAccountId === creds.accountId) {
      return {
        ok: true,
        razorpayOrderId: fresh.razorpayOrderId,
        amountPaise: order.totalPaise,
        keyId: creds.publicToken,
        alreadyAttached: true,
      };
    }
    if (fresh?.razorpayOrderId) {
      return {
        ok: false,
        reason: "GATEWAY_NOT_CONNECTED",
        message: connectedCredsMessage("ACCOUNT_CHANGED"),
      };
    }
    return { ok: false, reason: "ORDER_NOT_PENDING", message: "This order is no longer open" };
  }

  return {
    ok: true,
    razorpayOrderId: gateway.value.id,
    amountPaise: order.totalPaise,
    keyId: creds.publicToken,
    alreadyAttached: false,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Connected-rail confirmation — the client fallback for RAZORPAY_CONNECT
// ─────────────────────────────────────────────────────────────────────────────

export type ConfirmConnectedFailureReason =
  /** No such order. 404. */
  | "ORDER_NOT_FOUND"
  /** The order is not on the `RAZORPAY_CONNECT` rail. The route never sends one here. 409. */
  | "WRONG_RAIL"
  /** The Razorpay order id presented is not the one attached to this order (or none is). 409. */
  | "ORDER_MISMATCH"
  /** We could not obtain the host's credentials right now. The webhook will still settle it. 502. */
  | "ACCOUNT_UNAVAILABLE"
  /** The host is now connected to a different account than the one holding this payment. 409. */
  | "ACCOUNT_MISMATCH"
  /** The host's account has no such payment. 404. */
  | "PAYMENT_NOT_FOUND"
  /** Razorpay could not be asked, or refused the call. 502. */
  | "GATEWAY_ERROR"
  /** Razorpay's own record is not `captured` (after a capture attempt, for `authorized`). 400. */
  | "NOT_CAPTURED"
  /** Razorpay's own record names a different order, amount or currency. 409. */
  | "PAYMENT_MISMATCH";

export type ConfirmConnectedResult =
  | { ok: true; paid: MarkOrderPaidResult }
  | { ok: false; reason: ConfirmConnectedFailureReason; message: string };

/**
 * The connected rail's half of `POST /api/checkout/confirm`.
 *
 * **The Checkout HMAC is not used at all.** Razorpay's documentation disagrees about which secret
 * signs the Checkout callback for an OAuth-created order, and the platform secret certainly does
 * not, so a signature here proves nothing either way. Instead the payment is fetched FROM THE
 * HOST'S ACCOUNT with their token, and Razorpay's own record must say:
 *
 *     status = captured, order_id = Order.razorpayOrderId, amount = Order.totalPaise, currency INR
 *
 * The server's read is the proof; nothing in the request body is believed except as an id to look
 * up. An `authorized` payment is captured first (with the host's token, for the order's full
 * amount) and then RE-FETCHED; only a `captured` answer proceeds.
 *
 * Fetched with the account snapshotted on the order (`razorpayAccountId`), and refused when the
 * organization is now connected to a different account: our token cannot read the other one, and
 * the partner webhook (scoped by `account_id`, needing no token) is what settles that payment.
 *
 * Funnels into `markOrderPaid()` like every other path, with the captured amount passed through so
 * its `AMOUNT_MISMATCH` guard is a second line behind the check here.
 */
export async function confirmConnectedPayment(input: {
  orderId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
}): Promise<ConfirmConnectedResult> {
  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      orgId: true,
      status: true,
      totalPaise: true,
      razorpayOrderId: true,
      razorpayAccountId: true,
      paymentModeSnapshot: true,
    },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };
  if (order.paymentModeSnapshot !== "RAZORPAY_CONNECT") {
    return { ok: false, reason: "WRONG_RAIL", message: "This order is not paid through a connected account" };
  }
  // Strict: on this rail an order with no attached gateway order cannot be confirmed by the
  // client at all, so "the ids match" can never be satisfied vacuously.
  if (!order.razorpayOrderId || order.razorpayOrderId !== input.razorpayOrderId) {
    return { ok: false, reason: "ORDER_MISMATCH", message: "That payment does not belong to this order" };
  }

  const creds = await getConnectCreds(order.orgId);
  if (!creds.ok) {
    return {
      ok: false,
      reason: "ACCOUNT_UNAVAILABLE",
      message:
        "We could not confirm this payment with the organizer's Razorpay account right now. " +
        "If you were charged, your tickets will arrive once it is confirmed.",
    };
  }
  if (creds.accountId !== order.razorpayAccountId) {
    return {
      ok: false,
      reason: "ACCOUNT_MISMATCH",
      message:
        "The organizer's Razorpay account changed after this checkout started. If you were " +
        "charged, your tickets will arrive once the payment is confirmed.",
    };
  }

  const fetched = await fetchConnectedPayment(creds, input.razorpayPaymentId);
  if (!fetched.ok) {
    if (fetched.reason === "NOT_FOUND") {
      return { ok: false, reason: "PAYMENT_NOT_FOUND", message: "That payment could not be found" };
    }
    const issue = classifyConnectedRefusal(fetched.status);
    if (issue === "AUTH") await recordIssue(order.orgId, issue);
    return {
      ok: false,
      reason: "GATEWAY_ERROR",
      message:
        "Could not reach the payment gateway. Your tickets will arrive shortly if the payment succeeded.",
    };
  }

  // Which order, how much, which currency: checked on the first read so nothing is captured for
  // a payment that belongs elsewhere, and again on the final one below.
  const mismatch = connectedPaymentMismatch(fetched.value, order);
  if (mismatch) return { ok: false, reason: "PAYMENT_MISMATCH", message: mismatch };

  let payment: RazorpayPayment = fetched.value;
  if (payment.status === "authorized" && order.status === "PENDING") {
    // Money held, not taken. Capture it as the host, then trust only a fresh read.
    await captureConnectedPayment(creds, { paymentId: payment.id, amountPaise: order.totalPaise });
    const refetched = await fetchConnectedPayment(creds, payment.id);
    if (!refetched.ok) {
      return {
        ok: false,
        reason: "GATEWAY_ERROR",
        message:
          "Could not reach the payment gateway. Your tickets will arrive shortly if the payment succeeded.",
      };
    }
    payment = refetched.value;
  }

  const finalMismatch = connectedPaymentMismatch(payment, order);
  if (finalMismatch) return { ok: false, reason: "PAYMENT_MISMATCH", message: finalMismatch };
  if (payment.status !== "captured") {
    // Fail closed. The partner webhook settles it if it is real.
    return { ok: false, reason: "NOT_CAPTURED", message: "This payment could not be verified" };
  }

  const paid = await markOrderPaid({
    orderId: order.id,
    reason: "CLIENT",
    payment: {
      razorpayPaymentId: payment.id,
      method: payment.method,
      gatewayFeePaise: payment.feePaise,
      amountPaise: payment.amountPaise,
    },
    // Razorpay's own record, read with the host's token, says `captured`. A FAILED/CANCELLED
    // order (a failed first attempt) gets this payment recorded and refunded, never dropped.
    paymentCaptured: true,
    fulfill: true,
  });
  return { ok: true, paid };
}

/** Null when Razorpay's record of a payment agrees with the order on order id, amount and currency. */
function connectedPaymentMismatch(
  payment: RazorpayPayment,
  order: { razorpayOrderId: string | null; totalPaise: number }
): string | null {
  if (!payment.orderId || payment.orderId !== order.razorpayOrderId) {
    return "That payment does not belong to this order";
  }
  if (payment.amountPaise !== order.totalPaise) {
    return "The paid amount does not match this order";
  }
  if (payment.currency !== "INR") {
    return "The payment currency does not match this order";
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// markOrderPaid — the single entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Which path is confirming. Recorded for diagnostics only.
 *
 * **Nothing downstream may branch on it.** BLUEPRINT.md §4.7 requires that a free order be
 * indistinguishable from a paid one to every later query, export and check-in; the same holds
 * for a webhook versus a client fallback. The reason exists so a human reading a log can tell
 * which path won the race, not so code can behave differently when it did.
 */
export type MarkPaidReason = "WEBHOOK" | "CLIENT" | "FREE" | "MANUAL" | "RECONCILE";

export type PaymentDetails = {
  razorpayPaymentId?: string | null;
  method?: string | null;
  /** Razorpay's cut in paise, from the captured payment entity. Never affects `totalPaise`. */
  gatewayFeePaise?: number | null;
  /**
   * The amount the gateway says was captured. When supplied it must equal `Order.totalPaise`
   * exactly, or nothing is minted.
   */
  amountPaise?: number | null;
};

export type MarkOrderPaidInput = {
  /** Either the internal id or the gateway order id; the webhook only has the latter. */
  orderId?: string;
  razorpayOrderId?: string;
  reason: MarkPaidReason;
  payment?: PaymentDetails;
  /**
   * Who is standing behind this payment, when a human is.
   *
   * Lands on `Order.verifiedByAdminId` / `verifiedAt` / `verificationNote`, **set by the same
   * conditional claim UPDATE that flips the status** — not by a second statement, because the
   * transaction body is exactly four statements and it holds the `TicketType` row locks
   * (BLUEPRINT.md §4.2 "the payment transaction is a lock window").
   *
   * These columns were accepted and silently discarded from the day this argument was added
   * until the UPI rail gave them somewhere to go. On the gateway rail the audit trail is the
   * gateway's; on the manual and direct-UPI rails a person's judgement is the *only* evidence
   * the money arrived, and losing the record of whose judgement it was is losing the whole
   * trail.
   *
   * `at` is stamped whenever this envelope is present or the reason is `MANUAL`, including
   * when `adminId` is null — a script that marks an order paid is still a human act, and "we
   * do not know who" is a better record than "this never happened".
   */
  manual?: { adminId?: string | null; note?: string | null };
  /**
   * Require that the order still carries a payment *claim* at the moment the status is
   * claimed. Off by default, so no existing caller changes behaviour.
   *
   * When set, the conditional claim UPDATE gains `AND "paymentClaimedAt" IS NOT NULL` — the
   * predicate itself, not a read above it. Only `verifyUpiPayment()` sets it, and the reason is
   * a reproducible double-spend on the direct-UPI rail:
   *
   *     verify reads the claim → rejectUpiClaim() commits, NULLing upiUtr and paymentClaimedAt
   *                            → verify's claim UPDATE latches on status='PENDING' alone and wins
   *
   * Both applied. The order ended PAID with a ticket batch while its own record said the claim
   * had been rejected and held no payment reference at all — and because `Order_org_utr_unique`
   * is **partial** (`WHERE "upiUtr" IS NOT NULL`), NULLing the reference *released* it, so a
   * second order could claim the same twelve digits and also be verified. One bank credit, two
   * admissions, on the rail that has no gateway to notice. Observed 12/12.
   *
   * It is a named flag rather than an inference from `reason === "MANUAL"` or from
   * `payment.method === "upi"` because both are wrong: genuinely offline money — cash, a
   * payment link, a bank transfer an organizer settles by hand — is `MANUAL` with a legitimately
   * NULL `paymentClaimedAt` and must still mint, and `method` is free text that Razorpay also
   * emits for gateway-routed UPI. Only the caller that is verifying a claim knows that a claim
   * is what it is verifying.
   */
  requirePaymentClaim?: boolean;
  /**
   * The caller has verified **with the gateway** that `payment.razorpayPaymentId` was CAPTURED:
   * money was taken. Off by default, so no existing caller changes behaviour.
   *
   * When set and the order can no longer take the payment because it is `FAILED` or `CANCELLED`
   * (checked on the status read AND on a lost claim, so the race is covered too), the payment is
   * escalated exactly like a `HOLD_EXPIRED` one: recorded on the order, `deliveryError` naming it,
   * and a PENDING full-value `Refund` queued. Nothing is minted and the order stays closed.
   *
   * Why: Razorpay Checkout lets a buyer retry on the SAME Razorpay order. A failed first attempt
   * fires `payment.failed`, which cancels the order (and releases the seats and the promo); a
   * successful retry then captured real money against an order `markOrderPaid()` refused, and
   * nothing recorded or returned it. One flag rather than an inference from `reason`, for the
   * reason `requirePaymentClaim` gives: nothing may branch on `MarkPaidReason`, and only the
   * caller knows it asked the gateway.
   */
  paymentCaptured?: boolean;
  /** Best-effort delivery after the commit. Off for tests and for bulk backfills. */
  fulfill?: boolean;
  now?: Date;
};

export type MarkOrderPaidFailureReason =
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_PAYABLE"
  | "PAYMENT_ID_REQUIRED"
  | "FREE_REASON_ON_PAID_ORDER"
  | "AMOUNT_MISMATCH"
  | "NO_HOLD"
  | "HOLD_EXPIRED"
  | "HOLD_EMPTY"
  | "HOLD_RELEASED"
  | "HOLD_NOT_FOUND"
  | "NO_ORDER_ITEMS"
  | "INVENTORY_MISMATCH"
  | "WRITE_FAILED";

/**
 * What was recorded when a payment could not be turned into tickets. See
 * `escalateUnfulfillablePayment()`.
 */
export type PaymentEscalation = {
  orderId: string;
  cause: MarkOrderPaidFailureReason;
  /** True when *this* call recorded it; false when it had already been recorded. */
  recorded: boolean;
  /** The PENDING `Refund` row queued for the full amount, when one was needed. */
  refundId: string | null;
  /**
   * True when the escalation itself could not be written (a database error). Nothing about the
   * stranded payment was recorded, so a caller that can retry (a webhook) must ask for a retry.
   */
  writeFailed?: boolean;
};

export type MarkOrderPaidResult =
  | {
      ok: true;
      orderId: string;
      reference: string;
      orgId: string;
      eventId: string;
      /** True when another caller had already flipped this order. **Nothing was re-issued.** */
      alreadyPaid: boolean;
      ticketIds: string[];
      ticketCount: number;
      totalPaise: number;
      /** Present only when this call did the work and `fulfill` was not disabled. */
      delivery?: FulfillResult;
    }
  | {
      ok: false;
      reason: MarkOrderPaidFailureReason;
      message: string;
      orderId?: string;
      escalation?: PaymentEscalation;
      /**
       * The claim UPDATE matched nothing because the payment claim it was verifying had been
       * withdrawn underneath it (`requirePaymentClaim`, above). Nothing was minted and nothing
       * moved; the order is still PENDING and still claimable.
       *
       * Deliberately an **optional field on the failure, not a new member of
       * `MarkOrderPaidFailureReason`**. That union is mapped exhaustively to HTTP statuses by
       * `api/checkout/confirm/route.ts` and `api/orders/[id]/verify-payment/route.ts`, both
       * owned by another agent; widening it would break their `Record<…, number>` maps for a
       * distinction neither needs to route on — `ORDER_NOT_PAYABLE` → 409 is already the right
       * status for "somebody else resolved this first". This is the same call
       * `verifyUpiPayment()` already documents for its own two refusals. An additive optional
       * property leaves every exhaustive map valid while giving a dashboard something better
       * than a string match on `message` to branch on.
       */
      claimWithdrawn?: boolean;
    };

const ORDER_SELECT = {
  id: true,
  reference: true,
  orgId: true,
  eventId: true,
  status: true,
  totalPaise: true,
  buyerName: true,
  buyerEmail: true,
  buyerPhone: true,
  formSnapshot: true,
  razorpayPaymentId: true,
  deliveryError: true,
  paymentClaimedAt: true,
  items: {
    select: { ticketTypeId: true, quantity: true },
    orderBy: { ticketTypeId: "asc" },
  },
  hold: { select: { id: true, status: true } },
} satisfies Prisma.OrderSelect;

type LoadedOrder = Prisma.OrderGetPayload<{ select: typeof ORDER_SELECT }>;

/**
 * **The single entry point that turns a payment into tickets.** Reached by the HMAC webhook,
 * the client fallback, the reconcile cron, the free-order path and the manual/offline path, and
 * safe to call concurrently from any combination of them.
 *
 * ── The guard ────────────────────────────────────────────────────────────────
 *
 * Idempotency is the conditional `PENDING → PAID` UPDATE that opens the transaction, not the
 * status read above it. Two callers racing on one order both read `PENDING`; only one gets
 * `rowCount = 1` from the claim, and every subsequent write in this function — the ticket
 * batch, the answers, the hold conversion — is downstream of that claim. The loser rolls back
 * having written nothing and reports `alreadyPaid: true`. See the module header.
 *
 * ── The order of writes, which is not negotiable ──────────────────────────────
 *
 *     claim → mint (one createMany) → meal coupons (one createMany) → persistAnswers
 *           → consumeHold(tx)  ← last
 *
 * `consumeHold()` takes the `TicketType` row locks and holds them until this transaction
 * commits, blocking every concurrent buyer on those tiers for the duration. It goes last, and
 * nothing that is not a database write goes inside at all. Everything the four statements need
 * — ticket ids, tokens, codes, the full answer row set — is computed before `$transaction(`
 * opens. QR codes, PDFs, email and WhatsApp are `fulfillOrder()`'s job, after the commit.
 *
 * ── When the seats are gone ───────────────────────────────────────────────────
 *
 * `consumeHold()` can return `HOLD_EXPIRED` — a buyer who paid for seats the reap has already
 * put back on sale — or `HOLD_EMPTY`. Neither is a success and neither may mint. Both roll the
 * transaction back (so the order is **not** PAID, no ticket exists, and no counter moved) and
 * then escalate: the payment is recorded on the order, `deliveryError` states the condition,
 * and a PENDING full-value `Refund` row is queued. `inventory.ts` ASSUMPTION 4 requires refund
 * or escalation and forbids a silent mint; this does both and never the third thing.
 */
export async function markOrderPaid(input: MarkOrderPaidInput): Promise<MarkOrderPaidResult> {
  const now = input.now ?? new Date();

  const order = await loadOrder(input);
  if (!order) {
    return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };
  }

  // Fast path for the tenth webhook retry. An optimisation, not the guard — see the claim.
  if (order.status === "PAID") {
    return alreadyPaidResult(order);
  }
  if (order.status !== "PENDING") {
    // A captured payment against a closed order: return the money rather than drop it.
    const escalation = input.paymentCaptured
      ? await escalateCapturedPaymentOnClosedOrder(order, input, now)
      : undefined;
    return {
      ok: false,
      reason: "ORDER_NOT_PAYABLE",
      orderId: order.id,
      message: escalation
        ? escalationMessage("ORDER_NOT_PAYABLE")
        : `This order is ${order.status.toLowerCase()} and cannot be marked paid`,
      ...(escalation ? { escalation } : {}),
    };
  }

  // ── Caller-shape guards ─────────────────────────────────────────────────────
  //
  // `reason: 'FREE'` on a non-zero order would be a way to mint a paid ticket batch without a
  // payment. It is refused here rather than trusted, because the free path is reachable from a
  // public route.
  if (input.reason === "FREE" && order.totalPaise !== 0) {
    return {
      ok: false,
      reason: "FREE_REASON_ON_PAID_ORDER",
      orderId: order.id,
      message: "This order has a balance and cannot be confirmed as free",
    };
  }

  const paymentId =
    input.payment?.razorpayPaymentId?.trim() ||
    (input.reason === "MANUAL" ? `${MANUAL_PAYMENT_PREFIX}${Date.now().toString(36)}` : null);

  // The human half of the record. Computed here, written by the claim below.
  const verification = resolveVerification(input, now);

  if (order.totalPaise > 0 && !paymentId) {
    return {
      ok: false,
      reason: "PAYMENT_ID_REQUIRED",
      orderId: order.id,
      message: "A paid order needs a payment reference",
    };
  }

  const claimedAmount = input.payment?.amountPaise;
  if (
    claimedAmount !== undefined &&
    claimedAmount !== null &&
    claimedAmount !== order.totalPaise
  ) {
    // A gateway amount that disagrees with the order is either a payment for a different order
    // or a tampered client payload. Minting on either is unrecoverable.
    return {
      ok: false,
      reason: "AMOUNT_MISMATCH",
      orderId: order.id,
      message: "The captured amount does not match this order",
    };
  }

  if (order.items.length === 0) {
    return {
      ok: false,
      reason: "NO_ORDER_ITEMS",
      orderId: order.id,
      message: "This order has no ticket lines",
    };
  }
  if (!order.hold) {
    // A paid order with no reservation behind it. Same class of failure as HOLD_EXPIRED.
    const escalation = await escalateUnfulfillablePayment(order, "NO_HOLD", paymentId, input, now);
    return {
      ok: false,
      reason: "NO_HOLD",
      orderId: order.id,
      message: "This order has no seat reservation; the payment has been flagged for refund",
      escalation,
    };
  }

  // ── Everything below is computed BEFORE the transaction opens ──────────────
  const plan = resolveTicketPlan(order);
  const envelope = readEnvelope(order.formSnapshot);
  const attendees = plan.map((_, index) => envelope?.attendees[index]) as (
    | AttendeeSnapshot
    | undefined
  )[];

  const ticketRows = plan.map((entry, index) => ({
    id: newId(),
    orgId: order.orgId,
    eventId: order.eventId,
    orderId: order.id,
    ticketTypeId: entry.ticketTypeId,
    token: generateTicketToken(),
    code: ticketCodeFor(order.reference, index),
    attendeeName: attendees[index]?.name || order.buyerName,
    attendeeEmail: attendees[index]?.email ?? order.buyerEmail,
    attendeePhone: attendees[index]?.phone ?? order.buyerPhone,
    status: "ISSUED" as const,
  }));

  let answerRows: AnswerRow[] = [];
  if (envelope && envelope.submission.tickets.length === plan.length) {
    const fields = restoreForm(order.formSnapshot).fields;
    answerRows = buildAnswerRows({
      orderId: order.id,
      fields,
      submission: envelope.submission,
      ticketIds: ticketRows.map((t) => t.id),
    });
  }

  const mintedPerTier = new Map<string, number>();
  for (const row of ticketRows) {
    mintedPerTier.set(row.ticketTypeId, (mintedPerTier.get(row.ticketTypeId) ?? 0) + 1);
  }

  /**
   * Meal coupons, resolved and built here — outside the transaction, like every other row it
   * writes.
   *
   * This read is deliberately NOT folded into the transaction body. It is one extra round trip
   * before anything is locked, which costs a buyer a few milliseconds; the same query inside the
   * body would run while this transaction holds the `TicketType` row locks, and the lock-window
   * note in BLUEPRINT.md §4.2 is explicit that everything in there blocks every concurrent buyer
   * on those tiers.
   *
   * `includesMeal` is read at mint time and never again. A tier un-ticked tomorrow must not
   * retract a coupon already issued — the same snapshot discipline `OrderItem` applies to price,
   * and the reason `MealCoupon` stores no tier reference of its own.
   */
  const mealTiers = await prisma.ticketType.findMany({
    where: { id: { in: [...mintedPerTier.keys()] }, includesMeal: true },
    select: { id: true },
  });
  const mealCouponRows = buildMealCouponRows({
    orgId: order.orgId,
    eventId: order.eventId,
    tickets: ticketRows.map((t) => ({
      ticketId: t.id,
      ticketTypeId: t.ticketTypeId,
      ticketCode: t.code,
    })),
    mealTierIds: new Set(mealTiers.map((t) => t.id)),
  });

  const holdId = order.hold.id;

  /**
   * The extra conjunct that makes a withdrawn claim lose, composed here so the transaction body
   * stays exactly four statements. It is one more predicate on the claim that is already there —
   * not a second read, not a second UPDATE, not a lock — so it costs the lock window nothing.
   *
   * `Prisma.empty` when the caller did not opt in, which leaves the statement byte-identical to
   * what every other rail has always issued.
   */
  const claimGuard = input.requirePaymentClaim
    ? Prisma.sql`AND "paymentClaimedAt" IS NOT NULL`
    : Prisma.empty;

  // ── The transaction. Four statements, no I/O, hold conversion last. ─────────
  try {
    const claimed = await prisma.$transaction(async (tx) => {
      // 1. The claim. First, so the Order row lock serializes every concurrent confirmation
      //    for the whole body, and so nothing is minted by a caller that did not win it.
      //    The three verification columns ride along in this same statement. They are part of
      //    the claim, not a follow-up write: a second UPDATE would add a statement to a
      //    transaction that holds the tier locks, and — worse — could commit the audit trail
      //    for a claim this caller lost.
      const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        UPDATE "Order"
        SET "status" = 'PAID'::"OrderStatus",
            "paidAt" = ${now},
            "razorpayPaymentId" = COALESCE(${paymentId}, "razorpayPaymentId"),
            "paymentMethod" = COALESCE(${input.payment?.method ?? null}, "paymentMethod"),
            "gatewayFeePaise" = COALESCE(${normalizeGatewayFee(input.payment?.gatewayFeePaise)}, "gatewayFeePaise"),
            "verifiedByAdminId" = COALESCE(${verification.adminId}::text, "verifiedByAdminId"),
            "verifiedAt" = COALESCE(${verification.at}::timestamptz, "verifiedAt"),
            "verificationNote" = COALESCE(${verification.note}::text, "verificationNote"),
            "updatedAt" = now()
        WHERE "id" = ${order.id}
          AND "status" = 'PENDING'::"OrderStatus"
          ${claimGuard}
        RETURNING "id"
      `);
      if (rows.length === 0) throw new ClaimLost();

      // 2. Mint. ONE bulk insert — a loop of inserts here is what the lock-window note in
      //    BLUEPRINT.md §4.2 explicitly forbids.
      await tx.ticket.createMany({ data: ticketRows });

      // 2b. Meal coupons. ONE more bulk insert, and transactional with the mint ON PURPOSE.
      //     Issuing them after the commit (in `fulfillOrder()`, where delivery lives) would let a
      //     crash in between leave a valid ticket whose meal coupon does not exist — and the
      //     person that fails is a legitimate diner being turned away at a counter, with nothing
      //     in the data to show they were owed anything.
      //
      //     Skipped entirely when no tier on the order includes a meal, so the overwhelming
      //     majority of orders issue the exact same statements they always have.
      if (mealCouponRows.length > 0) {
        await tx.mealCoupon.createMany({ data: mealCouponRows });
      }

      // 3. Answers. A loop of upserts, and therefore deliberately placed *before* the tier
      //    lock is taken rather than after it.
      if (answerRows.length > 0) await persistAnswers(tx, answerRows);

      // 4. Hold → sold. LAST. Takes the TicketType row locks, which this transaction holds
      //    until it commits — which is now.
      const consumed = await consumeHold(holdId, tx);
      if (!consumed.ok) throw new ConsumeRollback(consumed.reason);

      // The ledger check, inside the transaction so a mismatch cannot commit: the seats the
      // hold converted must be exactly the tickets just minted, tier by tier.
      for (const item of consumed.items) {
        if ((mintedPerTier.get(item.ticketTypeId) ?? 0) !== item.quantity) {
          throw new ConsumeRollback("INVENTORY_MISMATCH");
        }
      }
      if (consumed.items.length !== mintedPerTier.size) {
        throw new ConsumeRollback("INVENTORY_MISMATCH");
      }

      return true;
    }, PAY_TX_OPTIONS);

    if (!claimed) throw new CheckoutError("payment transaction returned without claiming");
  } catch (err) {
    if (err instanceof ClaimLost) {
      // Another path won the race and is minting, or already did. Re-read and report theirs.
      const fresh = await loadOrder({ orderId: order.id });
      if (fresh && fresh.status === "PAID") return alreadyPaidResult(fresh);

      /**
       * Still PENDING, and we asked for a claim. Then the only conjunct that can have failed is
       * `"paymentClaimedAt" IS NOT NULL`: nothing moves an order *back* to PENDING, so a
       * PENDING row here cannot mean the status conjunct missed. The claim was withdrawn
       * between this call's read and its UPDATE — a colleague pressed Reject.
       *
       * Decided from the status alone rather than by re-reading `paymentClaimedAt`, because the
       * buyer may already have submitted a corrected reference in the meantime. That would make
       * the column non-NULL again and turn the accurate refusal into the misleading generic one,
       * at exactly the moment the organizer most needs to be told what happened.
       *
       * Nothing was minted, no counter moved, and the order is still claimable — so this says
       * "reload and look again", not "this order is finished".
       */
      if (input.requirePaymentClaim && fresh?.status === "PENDING") {
        return {
          ok: false,
          reason: "ORDER_NOT_PAYABLE",
          orderId: order.id,
          claimWithdrawn: true,
          message:
            "The payment claim on this order was withdrawn while you were verifying it, so nothing was confirmed. Reload the order to see the current claim.",
        };
      }

      // Closed underneath us — a `payment.failed` cancel committed between the status read and
      // the claim. Same answer as the status read above gives, so the race cannot drop money.
      const escalation =
        input.paymentCaptured && fresh ? await escalateCapturedPaymentOnClosedOrder(fresh, input, now) : undefined;
      return {
        ok: false,
        reason: "ORDER_NOT_PAYABLE",
        orderId: order.id,
        message: escalation ? escalationMessage("ORDER_NOT_PAYABLE") : "This order is no longer open",
        ...(escalation ? { escalation } : {}),
      };
    }

    if (err instanceof ConsumeRollback) {
      const cause = err.reasonCode;
      const escalation = await escalateUnfulfillablePayment(order, cause, paymentId, input, now);
      return {
        ok: false,
        reason: cause,
        orderId: order.id,
        message: escalationMessage(cause),
        escalation,
      };
    }

    // A genuine write failure. The transaction rolled back, so the order is still PENDING and
    // the client fallback, the webhook retry or the reconcile cron will try again.
    return {
      ok: false,
      reason: "WRITE_FAILED",
      orderId: order.id,
      message: err instanceof Error ? err.message : "Could not complete the order",
    };
  }

  // ── Committed. Side effects from here on, and none of them may throw. ───────
  const result: MarkOrderPaidResult = {
    ok: true,
    orderId: order.id,
    reference: order.reference,
    orgId: order.orgId,
    eventId: order.eventId,
    alreadyPaid: false,
    ticketIds: ticketRows.map((t) => t.id),
    ticketCount: ticketRows.length,
    totalPaise: order.totalPaise,
  };

  // Seats moved held → sold. After the commit, never inside it: the payment transaction is a
  // four-statement lock window. Never throws, so it cannot undo a mint.
  await revalidateEventPageForEvent(order.eventId);

  if (input.fulfill === false) return result;
  return { ...result, delivery: await fulfillOrder(order.id) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Payment identity — what a refund can actually be issued against
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Prefix for the synthesized payment reference an offline/externally-settled order carries.
 * Deliberately not a valid Razorpay id shape, so it can never be mistaken for one.
 */
export const MANUAL_PAYMENT_PREFIX = "manual_";

/** Razorpay's own payment ids. Everything the gateway can act on starts with this. */
const GATEWAY_PAYMENT_PREFIX = "pay_";

/**
 * Can the gateway actually refund against this payment reference?
 *
 * `markOrderPaidManually()` synthesizes `manual_…` for money that was collected **outside**
 * EventsForge — a payment link, another integration, cash. Those orders are otherwise
 * indistinguishable from webhook-confirmed ones by design (see `MarkPaidReason`: nothing
 * downstream may branch on how an order was paid), and that is right for every query, export and
 * check-in path.
 *
 * Refunds are the one exception, because they are the only operation that has to hand money back
 * *through the same rail it arrived on*. Razorpay has no payment object for a `manual_…` id, so
 * `payments/{id}/refund` answers "Payment not found".
 *
 * This is not hypothetical. A real attendee's ticket was voided and her seat returned by a refund
 * whose gateway call could never have succeeded: the local half committed, the remote half 404'd,
 * and she was left with no ticket *and* no money while the order read `REFUNDED`. The check that
 * would have prevented it is this function, called before anything is voided.
 */
export function isGatewayRefundable(razorpayPaymentId: string | null | undefined): boolean {
  return Boolean(razorpayPaymentId?.trim().startsWith(GATEWAY_PAYMENT_PREFIX));
}

/**
 * Offline and UPI settlement, marked by an admin through `POST /api/admin/mark-paid`.
 *
 * The same spine, deliberately: a manually settled order is minted, answered, converted and
 * delivered by exactly the code path a Razorpay webhook uses, so nothing downstream can tell
 * them apart. Only the payment reference differs — a synthesized `manual_…` id, the shape
 * `intelliforge-bootcamp/src/lib/sprint-payment.ts` already uses in production.
 *
 * **`requirePaymentClaim` defaults to false, and that default is the point.** This is the path
 * for money that arrived with no claim attached to it at all — cash at the door, a bank transfer,
 * a payment link settled outside EventsForge. Those orders have a NULL `paymentClaimedAt` and
 * must still mint. Only a caller that is verifying a buyer's *claim* — `verifyUpiPayment()`, and
 * so far nothing else — turns it on.
 */
export async function markOrderPaidManually(
  orderId: string,
  opts: {
    adminId?: string | null;
    note?: string | null;
    method?: string | null;
    now?: Date;
    /** See `MarkOrderPaidInput.requirePaymentClaim`. Off unless a caller asks for it. */
    requirePaymentClaim?: boolean;
  } = {}
): Promise<MarkOrderPaidResult> {
  return markOrderPaid({
    orderId,
    reason: "MANUAL",
    payment: { method: opts.method ?? "offline" },
    manual: { adminId: opts.adminId ?? null, note: opts.note ?? null },
    requirePaymentClaim: opts.requirePaymentClaim ?? false,
    now: opts.now,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Direct UPI collection — claim, verify, reject
// ─────────────────────────────────────────────────────────────────────────────

/**
 * **The rail with no gateway in it.** `PaymentMode.UPI_VPA`.
 *
 * The buyer pays the organizer's own VPA from their own UPI app. There is no redirect, no
 * webhook, no signature, no payment object to re-fetch, and no `WebhookEvent` row to dedupe
 * against — every mechanism that makes the Razorpay path safe is simply absent. What replaces
 * it is a person: the buyer reports a 12-digit UTR, and an organizer with a bank statement open
 * decides whether that money arrived.
 *
 * So the three functions below divide into two very different kinds of act:
 *
 *   - `claimUpiPayment()` is an **assertion by an untrusted party**. It mints nothing, moves no
 *     counter and does not touch the hold. All it does is write a reference and a timestamp
 *     onto a PENDING order so that a human has something to look at. If the code below ever
 *     grows a path from a claim to a ticket without a verification in between, this rail
 *     becomes "type twelve digits, get in free".
 *   - `verifyUpiPayment()` is the **decision**, and it deliberately owns none of the machinery
 *     that follows from it. It delegates to `markOrderPaidManually()`, which is
 *     `markOrderPaid()`, which is the same conditional claim, the same single bulk mint, the
 *     same `consumeHold()` last, and the same best-effort delivery every other rail uses. A
 *     forked mint path here would be a second implementation of the one function in this
 *     codebase that must never be implemented twice.
 *   - `rejectUpiClaim()` is the **undo**, and it exists because of the unique index.
 *
 * ── What Postgres guards, because nothing else can ───────────────────────────
 *
 * `Order_org_utr_unique` is a partial unique index on `(orgId, upiUtr) WHERE upiUtr IS NOT
 * NULL`. It is the reason one bank reference cannot settle two orders, and it has to be an
 * index rather than a lookup: two verifiers working the same queue would both read "unseen" and
 * both approve. A conflict on it surfaces here as a normal refusal (`UTR_ALREADY_USED`), not as
 * an exception — the buyer who mistyped a digit into somebody else's reference has to be told
 * what happened, not handed a 409 from `withApiErrors()`.
 *
 * `Order_utr_claim_check` is `CHECK ("upiUtr" IS NULL OR "paymentClaimedAt" IS NOT NULL)`. Both
 * columns are therefore written in the **same statement**, never one and then the other.
 *
 * ── Nothing downstream may tell this rail apart ──────────────────────────────
 *
 * A verified UPI order is a `PAID` order with tickets, answers and a consumed hold, reached
 * through `MarkPaidReason: "MANUAL"`. CLAUDE.md forbids branching on that reason, and this rail
 * does not create an exception to it: the manifest, the scanner, the attendee export and every
 * dashboard aggregate must treat the order exactly as they treat a webhook-confirmed one. The
 * only place the rail is legible at all is `paymentModeSnapshot`, plus the refund path — which
 * reads `razorpayPaymentId` and correctly refuses to refund a `manual_…` id through a gateway
 * that has never heard of it (`isGatewayRefundable()`). Money that never touched the merchant
 * account cannot be sent back through it; that refund is the organizer's own transfer.
 */

/** Buyer-facing refusals from `claimUpiPayment()`. */
export type ClaimUpiFailureReason =
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_PENDING"
  | "NOT_UPI_ORDER"
  | "FREE_ORDER"
  | "INVALID_UTR"
  /** This exact order already carries a *different* reference. `rejectUpiClaim()` clears it. */
  | "ALREADY_CLAIMED"
  /** `Order_org_utr_unique`: another order in this org already reported this reference. */
  | "UTR_ALREADY_USED"
  | "WRITE_FAILED";

export type ClaimUpiResult =
  | {
      ok: true;
      orderId: string;
      reference: string;
      utr: string;
      claimedAt: Date;
      /** True when this exact UTR was already on the order — a resubmit, not a second claim. */
      alreadyClaimed: boolean;
    }
  | {
      ok: false;
      reason: ClaimUpiFailureReason;
      message: string;
      orderId?: string;
    };

/**
 * The buyer says they have paid, and reports the reference.
 *
 * **This mints nothing, moves no counter, and does not touch the hold.** It writes two columns
 * on a PENDING order and puts it in front of a human. The order stays PENDING — the schema note
 * in `upi_vpa_collection` argues that at length, and the short version is that PENDING already
 * means "no money confirmed, no ticket minted", which is exactly true of a claim, and a sixth
 * `OrderStatus` would have to be taught to the manifest, the refund engine and the scanner to
 * express something the existing value already expresses.
 *
 * The hold is untouched on purpose. Extending it here is tempting — the buyer has, after all,
 * probably paid — but a TTL extension driven by an unverified assertion is an inventory lock
 * anybody can take by typing twelve digits, and `VPA_HOLD_TTL_MINUTES` is already sized for the
 * organizer's verification (see `src/lib/constants.ts`).
 *
 * ── Read, then one conditional UPDATE ────────────────────────────────────────
 *
 * The read establishes the things that **cannot change** while the order is PENDING — the rail
 * it was taken on and whether it costs anything — and refuses on those with a message the buyer
 * can act on. The write is then conditional on the two things that **can** change underneath
 * it, `status = 'PENDING' AND "upiUtr" IS NULL`, so a race with a verification, a cancellation
 * or a second submit is decided by Postgres rather than by the read. Zero rows affected means
 * something moved, and the re-read below says what.
 *
 * Both columns are set in that one statement, because `Order_utr_claim_check` rejects a UTR
 * with no claim time — and rightly: `paymentClaimedAt` is the sort key of the verification
 * queue, so a UTR without one is a payment nobody will ever be shown.
 *
 * Re-submitting the **same** UTR is idempotent success. A buyer who taps twice, or reloads the
 * confirmation page, is not doing anything wrong. A **different** UTR on an already-claimed
 * order is refused rather than overwritten: the first reference may already be under a human's
 * eye, and silently swapping it under them is how the wrong payment gets approved.
 */
export async function claimUpiPayment(input: {
  orderId: string;
  utr: string;
  now?: Date;
}): Promise<ClaimUpiResult> {
  const now = input.now ?? new Date();

  // Normalised before the database is touched at all. `normalizeUtr` strips whitespace and the
  // zero-width characters a copy-paste drags in, and refuses anything that is not 12 digits.
  const utr = normalizeUtr(input.utr ?? "");
  if (!utr) {
    return {
      ok: false,
      reason: "INVALID_UTR",
      orderId: input.orderId,
      message: "Enter the 12-digit UPI reference (UTR) exactly as your payment app shows it",
    };
  }

  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      reference: true,
      status: true,
      totalPaise: true,
      paymentModeSnapshot: true,
      upiUtr: true,
      paymentClaimedAt: true,
    },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  if (order.paymentModeSnapshot !== "UPI_VPA") {
    return {
      ok: false,
      reason: "NOT_UPI_ORDER",
      orderId: order.id,
      message: "This order is not paid by direct UPI",
    };
  }
  if (order.totalPaise <= 0) {
    // A zero-total order skips payment entirely (BLUEPRINT.md §4.7) and is confirmed with
    // `reason: 'FREE'`. Letting one into the verification queue would put an organizer in front
    // of a decision about money that was never owed.
    return {
      ok: false,
      reason: "FREE_ORDER",
      orderId: order.id,
      message: "There is nothing to pay for this order",
    };
  }
  if (order.status !== "PENDING") {
    return {
      ok: false,
      reason: "ORDER_NOT_PENDING",
      orderId: order.id,
      message:
        order.status === "PAID"
          ? "This order has already been confirmed"
          : `This order is ${order.status.toLowerCase()} and cannot take a payment`,
    };
  }
  if (order.upiUtr === utr && order.paymentClaimedAt) {
    return {
      ok: true,
      orderId: order.id,
      reference: order.reference,
      utr,
      claimedAt: order.paymentClaimedAt,
      alreadyClaimed: true,
    };
  }
  if (order.upiUtr) {
    return {
      ok: false,
      reason: "ALREADY_CLAIMED",
      orderId: order.id,
      message: `A different UPI reference (${order.upiUtr}) has already been submitted for this order. Ask the organizer to clear it if it was wrong.`,
    };
  }

  let claimedAt: Date;
  try {
    const rows = await prisma.$queryRaw<{ paymentClaimedAt: Date }[]>(Prisma.sql`
      UPDATE "Order"
      SET "upiUtr" = ${utr},
          "paymentClaimedAt" = ${now},
          "updatedAt" = now()
      WHERE "id" = ${order.id}
        AND "status" = 'PENDING'::"OrderStatus"
        AND "upiUtr" IS NULL
      RETURNING "paymentClaimedAt"
    `);

    if (rows.length === 0) {
      // Something changed between the read and the write. Re-read and report what.
      return await explainLostClaim(order.id, order.reference, utr);
    }
    claimedAt = rows[0].paymentClaimedAt ?? now;
  } catch (err) {
    if (isUtrConflict(err)) {
      // A normal outcome, not an exception: the natural mistake on this rail is a buyer
      // reporting the reference of a payment that has already been used, and the natural
      // attack is doing it deliberately. Either way they must be told, and `withApiErrors()`
      // would otherwise turn the conflict into a bare 409.
      return {
        ok: false,
        reason: "UTR_ALREADY_USED",
        orderId: order.id,
        message:
          "That UPI reference has already been recorded against another order. Check the reference and try again.",
      };
    }
    return {
      ok: false,
      reason: "WRITE_FAILED",
      orderId: order.id,
      message: err instanceof Error ? err.message : "Could not record the payment reference",
    };
  }

  return {
    ok: true,
    orderId: order.id,
    reference: order.reference,
    utr,
    claimedAt,
    alreadyClaimed: false,
  };
}

/** Why a conditional claim UPDATE matched nothing, decided from a fresh read. */
async function explainLostClaim(
  orderId: string,
  reference: string,
  utr: string
): Promise<ClaimUpiResult> {
  const fresh = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, status: true, upiUtr: true, paymentClaimedAt: true },
  });
  if (!fresh) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  if (fresh.upiUtr === utr && fresh.paymentClaimedAt) {
    // Two submits of the same reference raced. Both are the same assertion; both succeed.
    return {
      ok: true,
      orderId,
      reference,
      utr,
      claimedAt: fresh.paymentClaimedAt,
      alreadyClaimed: true,
    };
  }
  if (fresh.status !== "PENDING") {
    return {
      ok: false,
      reason: "ORDER_NOT_PENDING",
      orderId,
      message:
        fresh.status === "PAID"
          ? "This order has already been confirmed"
          : `This order is ${fresh.status.toLowerCase()} and cannot take a payment`,
    };
  }
  if (fresh.upiUtr) {
    return {
      ok: false,
      reason: "ALREADY_CLAIMED",
      orderId,
      message: `A different UPI reference (${fresh.upiUtr}) has already been submitted for this order. Ask the organizer to clear it if it was wrong.`,
    };
  }
  return {
    ok: false,
    reason: "WRITE_FAILED",
    orderId,
    message: "Could not record the payment reference. Try again.",
  };
}

/**
 * The name of the partial unique index that stops one bank reference settling two orders.
 * Raw SQL in the migration, so it has no `@@unique` in the schema and Prisma reports it by name.
 */
const UTR_UNIQUE_INDEX = "Order_org_utr_unique";

/**
 * Did this error come from `Order_org_utr_unique`?
 *
 * A unique violation reaches application code in two different shapes, and this rail hits the
 * awkward one. Through a model method it is `P2002` with `meta.target`. Through `$queryRaw` —
 * which is what the claim uses, because the write has to be one conditional UPDATE — Postgres's
 * `23505` is wrapped as **`P2010`, raw query failed**, and the message Prisma builds from it
 * names the *columns*, not the index:
 *
 *     Raw query failed. Code: `23505`. Message: `Key ("orgId", "upiUtr")=(org_…, 1234…) already exists.`
 *
 * An earlier version of this function matched only on the index name and therefore never fired,
 * turning the single most likely refusal on this rail — a buyer reporting a reference that has
 * already been used — into `WRITE_FAILED` and a 500. Recognising both the index name and the
 * column keeps it working whichever shape the driver produces.
 *
 * It stays narrow on purpose: `23505` **and** a mention of `upiUtr`. The statement it guards
 * writes no other unique column, and a different failure on `Order` — `Order_utr_claim_check`,
 * say — must not be reported to a buyer as "that reference is already in use".
 */
function isUtrConflict(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    const target = err.meta?.target;
    const targetText = Array.isArray(target) ? target.join(",") : String(target ?? "");
    return targetText.includes("upiUtr") || targetText.includes(UTR_UNIQUE_INDEX);
  }
  const text = err instanceof Error ? err.message : "";
  return text.includes("23505") && (text.includes("upiUtr") || text.includes(UTR_UNIQUE_INDEX));
}

/**
 * The organizer says the money arrived. **This is the only path from a claim to a ticket.**
 *
 * It delegates to `markOrderPaidManually()` and adds nothing to the mint: the same conditional
 * `PENDING → PAID` claim, the same single bulk `createMany`, the same `persistAnswers`, the
 * same `consumeHold()` last, the same escalation when the seats have gone, and the same
 * best-effort delivery afterwards. Two organizers hitting Approve at the same moment is
 * therefore exactly the webhook-versus-client-fallback race that has always been handled here —
 * one wins the claim, the other gets `alreadyPaid: true`, and one ticket batch exists.
 *
 * It adds exactly one thing, and it adds it *to the claim* rather than around it:
 * `requirePaymentClaim: true`, which appends `AND "paymentClaimedAt" IS NOT NULL` to that same
 * conditional UPDATE. Approve racing Reject is not the same shape as Approve racing Approve —
 * a rejection leaves the order PENDING on purpose — so the status conjunct alone let both
 * apply. See the flag's own doc block for what that cost.
 *
 * `adminId` and `note` land on `verifiedByAdminId` / `verifiedAt` / `verificationNote`, written
 * by that same claim UPDATE. Until this rail existed they were accepted and discarded.
 *
 * Two refusals of its own, both checked before delegating:
 *
 *   - **A non-UPI order.** Approving a gateway order from the UPI queue would mark it paid
 *     without a payment.
 *   - **An order with no `paymentClaimedAt`.** There is nothing to verify — no reference, no
 *     assertion, nobody claiming to have paid. Marking it paid anyway is a mint with no
 *     evidence at all, which is what an organizer's mis-click on the wrong row would otherwise
 *     do. An organizer who genuinely settled offline uses `markOrderPaidManually()` directly,
 *     where the absence of a claim is explicit rather than implied by a queue screen.
 *
 *     **That check is a message, not a guard**, and reading it as one is what caused the
 *     double-spend this rail shipped with. It runs in its own snapshot, well before the write,
 *     and a rejection landing after it is invisible to it. It survives because it produces a
 *     far better refusal than a lost claim does for the ordinary, un-raced mis-click; the thing
 *     that actually makes the race safe is `requirePaymentClaim` on the claim UPDATE below.
 *
 * Both are reported as `ORDER_NOT_PAYABLE` with a message that says which. They are deliberately
 * not new members of `MarkOrderPaidFailureReason`: `src/app/api/checkout/confirm/route.ts` maps
 * that union exhaustively to HTTP statuses, no caller can act differently on the distinction,
 * and widening a shared union to carry something only a message needs would break a route in
 * another agent's phase for no benefit.
 */
export async function verifyUpiPayment(input: {
  orderId: string;
  adminId: string;
  note?: string | null;
  now?: Date;
  /**
   * Org scope. Optional for callers that have already scoped the read, but **pass it**: it
   * makes a foreign order id `ORDER_NOT_FOUND` inside this function rather than relying on the
   * route to have checked, which is the rule CLAUDE.md states for every tenant-scoped read.
   */
  orgId?: string;
}): Promise<MarkOrderPaidResult> {
  const order = await prisma.order.findFirst({
    where: { id: input.orderId, ...(input.orgId ? { orgId: input.orgId } : {}) },
    select: { id: true, paymentModeSnapshot: true, paymentClaimedAt: true, upiUtr: true },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  if (order.paymentModeSnapshot !== "UPI_VPA") {
    return {
      ok: false,
      reason: "ORDER_NOT_PAYABLE",
      orderId: order.id,
      message: "This order was not placed on the direct UPI rail and cannot be verified here",
    };
  }
  if (!order.paymentClaimedAt) {
    return {
      ok: false,
      reason: "ORDER_NOT_PAYABLE",
      orderId: order.id,
      message:
        "No UPI payment has been reported for this order yet, so there is nothing to verify",
    };
  }

  const result = await markOrderPaidManually(order.id, {
    adminId: input.adminId,
    note: input.note ?? null,
    /**
     * **The guard, and the read above is not it.** This adds `AND "paymentClaimedAt" IS NOT
     * NULL` to the conditional claim UPDATE, so a `rejectUpiClaim()` that commits between that
     * read and this write makes the claim match zero rows instead of minting against a claim
     * that no longer exists.
     *
     * `rejectUpiClaim()` deliberately leaves the order PENDING — the buyer must be able to
     * correct a mistyped digit without losing their seats — so `status = 'PENDING'` alone does
     * not exclude a concurrent rejection. Without this conjunct both operations applied: a PAID
     * order with tickets whose own record read `UPI_CLAIM_REJECTED` and held no payment
     * reference, and a released UTR that let a second order be paid by the same twelve digits.
     *
     * The loser gets `claimWithdrawn: true` and is told to reload; nothing is minted and no
     * counter moves.
     */
    requirePaymentClaim: true,
    // Diagnostic only. `paymentModeSnapshot` is the authoritative discriminator; this column is
    // free text and Razorpay also reports "upi" for gateway-routed UPI payments, so nothing may
    // branch on it. The payment *reference* stays the synthesized `manual_…` id, which is what
    // keeps `isGatewayRefundable()` correctly refusing to refund this through Razorpay.
    method: "upi",
    now: input.now,
  });

  // Only the call that actually won the claim records the decision. `alreadyPaid` is a
  // concurrent verifier (or a webhook) that got there first; a failure minted nothing. Done
  // AFTER the payment transaction, never inside it: that body is a four-statement lock window
  // (CLAUDE.md) and a history row is not worth a millisecond of it.
  if (result.ok && !result.alreadyPaid) {
    await recordVerificationEvent({
      orgId: result.orgId,
      orderId: result.orderId,
      action: "VERIFIED",
      adminId: input.adminId,
      note: input.note ?? null,
      utr: order.upiUtr,
      at: input.now,
    });
  }
  return result;
}

/**
 * Append one row to `OrderVerificationEvent` for the VERIFIED path. **Best-effort and it never
 * throws**: by the time this runs the order is PAID and tickets exist, so a failed history write
 * must not turn a successful verification into an error the organizer then retries. The loss is a
 * missing line in the panel — `Order.verifiedAt` still records that it happened — and is logged.
 *
 * REJECTED is not written here: `rejectUpiClaim()` writes its event in the same statement as the
 * UPDATE, so a lost race writes none. This one cannot, because the mint is a separate transaction.
 */
async function recordVerificationEvent(input: {
  orgId: string;
  orderId: string;
  action: "VERIFIED";
  adminId: string;
  note: string | null;
  utr: string | null;
  at?: Date;
}): Promise<void> {
  try {
    const admin = await prisma.admin.findFirst({
      where: { id: input.adminId, orgId: input.orgId },
      select: { name: true, email: true },
    });
    await prisma.orderVerificationEvent.create({
      data: {
        orgId: input.orgId,
        orderId: input.orderId,
        action: input.action,
        adminId: input.adminId,
        actorLabel: admin ? adminDisplayLabel(admin) : null,
        note: input.note?.trim() || null,
        utr: input.utr,
        ...(input.at ? { createdAt: input.at } : {}),
      },
    });
  } catch (err) {
    console.error("[verification-history] could not record event", {
      orderId: input.orderId,
      action: input.action,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** What an `Admin` row is called in a history line: the name if they set one, else the email. */
function adminDisplayLabel(admin: { name: string | null; email: string }): string {
  return admin.name?.trim() || admin.email;
}

/** Prefix on `Order.verificationNote` for a rejected claim. Greppable, like the escalation. */
export const UPI_REJECTION_PREFIX = "UPI_CLAIM_REJECTED";

export type RejectUpiFailureReason =
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_PENDING"
  | "NOT_UPI_ORDER"
  | "NOT_CLAIMED";

export type RejectUpiResult =
  | {
      ok: true;
      orderId: string;
      /** The reference that was cleared, kept here because the column no longer holds it. */
      clearedUtr: string | null;
      rejectedAt: Date;
    }
  | { ok: false; reason: RejectUpiFailureReason; message: string; orderId?: string };

/**
 * The organizer could not find the money. Clear the claim so the order can be claimed again.
 *
 * **`upiUtr` must be set back to NULL, and that is the whole reason this function exists.**
 * `Order_org_utr_unique` covers every non-NULL row regardless of status, so a mistyped
 * reference left in place burns that reference for the entire organization for ever: the buyer
 * who actually made that payment can never claim it, on this order or any other, and the
 * refusal they get says the reference is already in use — which it is, by a rejected claim
 * nobody is looking at any more. Clearing the claim timestamp alone would be legal (the CHECK
 * only forbids the other direction) and would leave exactly that landmine.
 *
 * The reference is not lost, because a rejection with no record of what was rejected is not an
 * audit trail. It is written into `verificationNote` along with the rejecting admin and the
 * time — free text, so it collides with no index and can be read by the next person to open the
 * order.
 *
 * The order stays PENDING with its hold intact and its remaining TTL. That is deliberate: the
 * common rejection is a buyer who fat-fingered a digit, and they should be able to correct it
 * without the seats having been sold out from under them in the meantime.
 *
 * One conditional UPDATE, latched on `status = 'PENDING'` and on there being a claim to clear,
 * so two organizers rejecting the same claim produce one rejection and one `NOT_CLAIMED`.
 *
 * ── The reverse interleave, and why this function needs no change ────────────
 *
 * A rejection landing *after* a verification has already committed must not strip the payment
 * reference off a paid order: an order that is PAID, admits someone, and no longer records what
 * paid for it is unauditable, and `Order_org_utr_unique` being partial means clearing it also
 * frees the reference for a second order. The `status = 'PENDING'` conjunct below already
 * decides that in Postgres — the verification's claim flipped the row to PAID, so this UPDATE
 * matches zero rows and returns `NOT_CLAIMED` ("already resolved by someone else"). The read
 * above it would have caught the un-raced case anyway; the conjunct is what catches the raced
 * one.
 *
 * The forward interleave — reject committing while a verification is in flight — is *not*
 * symmetrical, precisely because this function leaves the status alone. That one is closed on
 * the other side, by `requirePaymentClaim` on the claim UPDATE in `markOrderPaid()`.
 */
export async function rejectUpiClaim(input: {
  orderId: string;
  adminId: string;
  note?: string | null;
  now?: Date;
  /** Org scope; pass it. See `verifyUpiPayment`. */
  orgId?: string;
}): Promise<RejectUpiResult> {
  const now = input.now ?? new Date();

  const order = await prisma.order.findFirst({
    where: { id: input.orderId, ...(input.orgId ? { orgId: input.orgId } : {}) },
    select: {
      id: true,
      status: true,
      paymentModeSnapshot: true,
      upiUtr: true,
      paymentClaimedAt: true,
    },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  if (order.paymentModeSnapshot !== "UPI_VPA") {
    return {
      ok: false,
      reason: "NOT_UPI_ORDER",
      orderId: order.id,
      message: "This order was not placed on the direct UPI rail",
    };
  }
  if (order.status !== "PENDING") {
    return {
      ok: false,
      reason: "ORDER_NOT_PENDING",
      orderId: order.id,
      message:
        order.status === "PAID"
          ? "This order is already paid. Reversing it is a refund, not a rejected claim."
          : `This order is ${order.status.toLowerCase()}`,
    };
  }
  if (!order.upiUtr && !order.paymentClaimedAt) {
    return {
      ok: false,
      reason: "NOT_CLAIMED",
      orderId: order.id,
      message: "There is no payment claim on this order to reject",
    };
  }

  const reason = input.note?.trim();
  const note = `${UPI_REJECTION_PREFIX} at ${now.toISOString()} by ${input.adminId}${
    order.upiUtr ? ` (utr ${order.upiUtr})` : ""
  }${reason ? `: ${reason}` : ""}`;

  // The history row is written by the SAME statement as the UPDATE (a data-modifying CTE), so a
  // reject that loses its race matches zero rows and writes no event — there is no window in
  // which the order is cleared and the record is missing, or the reverse. The actor label is
  // snapshotted by a subselect for the same reason it is a column: the Admin row can change.
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH upd AS (
      UPDATE "Order"
      SET "upiUtr" = NULL,
          "paymentClaimedAt" = NULL,
          "verifiedByAdminId" = ${input.adminId},
          "verificationNote" = ${note},
          "updatedAt" = now()
      WHERE "id" = ${order.id}
        AND "status" = 'PENDING'::"OrderStatus"
        AND ("upiUtr" IS NOT NULL OR "paymentClaimedAt" IS NOT NULL)
      RETURNING "id", "orgId"
    ), ev AS (
      INSERT INTO "OrderVerificationEvent"
        ("id", "orgId", "orderId", "action", "adminId", "actorLabel", "note", "utr", "createdAt")
      SELECT ${newId()}, upd."orgId", upd."id", 'REJECTED'::"OrderVerificationAction",
             ${input.adminId},
             (SELECT COALESCE(NULLIF(btrim(a."name"), ''), a."email")
                FROM "Admin" a WHERE a."id" = ${input.adminId} AND a."orgId" = upd."orgId"),
             ${reason || null}, ${order.upiUtr}, ${now}::timestamptz
      FROM upd
    )
    SELECT "id" FROM upd
  `);

  if (rows.length === 0) {
    // Another verifier got there first — either clearing this same claim, or approving it.
    return {
      ok: false,
      reason: "NOT_CLAIMED",
      orderId: order.id,
      message: "This claim was already resolved by someone else",
    };
  }

  return { ok: true, orderId: order.id, clearedUtr: order.upiUtr, rejectedAt: now };
}

// ─────────────────────────────────────────────────────────────────────────────
// The UPI payment instruction — this rail's answer to attachRazorpayOrder()
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything the checkout page needs to get a buyer into their UPI app and back again.
 *
 * `intentUri` is the tappable link; `vpa`, `payeeName` and `amountPaise` are the same facts as
 * text, because a desktop browser cannot open a `upi://` intent and the buyer has to be able to
 * type the handle into their phone. Both come from one build, so a page cannot show one amount
 * and link another.
 *
 * `reference` is `Order.reference` and travels in the intent as `tr`, so an organizer squinting
 * at a bank statement has something to match the credit against.
 */
export type UpiPaymentInstruction = {
  intentUri: string;
  vpa: string;
  /** The account holder, as the organizer entered it — what travels as `pn=` in the intent. */
  payeeName: string;
  /** The organization's own name — the headline the buyer sees above the QR (U8, 2026-12-09). */
  organizerName: string;
  amountPaise: number;
  reference: string;
};

export type UpiInstructionFailureReason =
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_PENDING"
  | "NOT_UPI_ORDER"
  | "VPA_MISSING"
  | "FREE_ORDER";

export type UpiPaymentInstructionResult =
  | {
      ok: true;
      instruction: UpiPaymentInstruction;
      /** The reference the buyer has already reported, if any — so the page can say so. */
      claimedUtr: string | null;
      claimedAt: Date | null;
    }
  | { ok: false; reason: UpiInstructionFailureReason; message: string };

/**
 * Build the payment instruction for a PENDING direct-UPI order.
 *
 * The counterpart of `attachRazorpayOrder()`, and shaped like it on purpose so a route can
 * branch on `PendingOrderSummary.paymentModeSnapshot` and call one or the other. The difference
 * is that this one writes nothing: there is no gateway order to create and no id to store, so
 * it is a pure read plus a string build and is safe to call as often as a page reloads.
 *
 * Two names, on purpose (U8, 2026-12-09). `organizerName` is the organization the buyer bought
 * from and is the headline on the page. `payeeName` prefers `Organization.collectionVpaName` (the
 * account holder) and is what travels as `pn=`: the only real-money proof of this rail
 * (2026-08-18) ran with that value, and some UPI apps warn when `pn` disagrees with the
 * bank-registered name, so the intent keeps the name that matches the account. It is advisory either way — the buyer's UPI app shows the name the bank has registered
 * against the handle, which is the one that matters — and it exists so the page can say who is
 * being paid before the app opens, since a bare handle is not something a buyer can reasonably
 * be asked to trust.
 *
 * `VPA_MISSING` covers both "not set" and "set to something that is not a VPA". They are the
 * same fact to the buyer (this organizer cannot be paid) and the same fix for the organizer, and
 * `createPendingOrder()` refuses `UPI_NOT_CONFIGURED` before an order exists — so reaching this
 * branch at all means the org's VPA was cleared or corrupted *after* the sale started, which is
 * worth distinguishing in the message rather than in the reason.
 */
export async function getUpiPaymentInstruction(
  orderId: string
): Promise<UpiPaymentInstructionResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      reference: true,
      status: true,
      totalPaise: true,
      paymentModeSnapshot: true,
      upiUtr: true,
      paymentClaimedAt: true,
      org: { select: { name: true, collectionVpa: true, collectionVpaName: true } },
    },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  if (order.paymentModeSnapshot !== "UPI_VPA") {
    return {
      ok: false,
      reason: "NOT_UPI_ORDER",
      message: "This order is paid through the payment gateway",
    };
  }
  if (order.status !== "PENDING") {
    return { ok: false, reason: "ORDER_NOT_PENDING", message: "This order is no longer open" };
  }
  if (order.totalPaise === 0) {
    return {
      ok: false,
      reason: "FREE_ORDER",
      message: "A zero-total order does not need a payment — confirm it directly",
    };
  }

  const vpa = order.org.collectionVpa?.trim() ?? "";
  // `pn=` stays the account holder the organizer entered — the value the 2026-08-18 real payment
  // ran with, and the one a UPI app can match against the bank-registered name. The page headline
  // is the organization instead (`organizerName`): a stranger's first name ("rakesh", live test
  // 2026-12-09) alone above a payment QR reads as fraud. `buildUpiIntentUri()` percent-encodes it.
  const payeeName = order.org.collectionVpaName?.trim() || order.org.name;
  const organizerName = order.org.name.trim() || payeeName;

  const intentUri = buildUpiIntentUri({
    vpa,
    payeeName,
    amountPaise: order.totalPaise,
    reference: order.reference,
    // Short, and identifying without naming this platform: the money is going to the organizer,
    // not to us, and a note claiming otherwise is what a buyer would screenshot in a dispute.
    note: `Tickets ${order.reference}`,
  });

  if (!intentUri) {
    return {
      ok: false,
      reason: "VPA_MISSING",
      message: vpa
        ? "This organizer's UPI id is not usable. Ask them to correct it in Settings."
        : "This organizer has not set a UPI id to collect payments",
    };
  }

  return {
    ok: true,
    instruction: {
      intentUri,
      vpa,
      payeeName,
      organizerName,
      amountPaise: order.totalPaise,
      reference: order.reference,
    },
    claimedUtr: order.upiUtr,
    claimedAt: order.paymentClaimedAt,
  };
}

/** Thrown when the conditional claim affected no row. Never escapes this module. */
class ClaimLost extends Error {
  constructor() {
    super("order was already claimed");
    this.name = "ClaimLost";
  }
}

/** Thrown to roll back a mint whose inventory conversion refused. Never escapes this module. */
class ConsumeRollback extends Error {
  constructor(readonly reasonCode: MarkOrderPaidFailureReason) {
    super(reasonCode);
    this.name = "ConsumeRollback";
  }
}

async function loadOrder(input: {
  orderId?: string;
  razorpayOrderId?: string;
}): Promise<LoadedOrder | null> {
  if (input.orderId) {
    return prisma.order.findUnique({ where: { id: input.orderId }, select: ORDER_SELECT });
  }
  if (input.razorpayOrderId) {
    return prisma.order.findUnique({
      where: { razorpayOrderId: input.razorpayOrderId },
      select: ORDER_SELECT,
    });
  }
  throw new CheckoutError("markOrderPaid needs an orderId or a razorpayOrderId");
}

async function alreadyPaidResult(order: LoadedOrder): Promise<MarkOrderPaidResult> {
  const tickets = await prisma.ticket.findMany({
    where: { orderId: order.id },
    select: { id: true },
    orderBy: { code: "asc" },
  });
  return {
    ok: true,
    orderId: order.id,
    reference: order.reference,
    orgId: order.orgId,
    eventId: order.eventId,
    alreadyPaid: true,
    ticketIds: tickets.map((t) => t.id),
    ticketCount: tickets.length,
    totalPaise: order.totalPaise,
  };
}

/**
 * The mint order: one entry per admission, tier by tier, tiers in ascending id order.
 *
 * Taken from the envelope when there is one, because that is the order the buyer's per-ticket
 * answers were validated in. Derived from `OrderItem` otherwise (an order written by a fixture,
 * a script, or a future admin tool), and cross-checked against `OrderItem` either way — an
 * envelope that disagrees with the order lines would attach answers to the wrong tier.
 */
function resolveTicketPlan(order: LoadedOrder): TicketPlanEntry[] {
  const fromItems: TicketPlanEntry[] = [];
  for (const item of order.items) {
    for (let i = 0; i < item.quantity; i++) fromItems.push({ ticketTypeId: item.ticketTypeId });
  }

  const envelope = readEnvelope(order.formSnapshot);
  if (!envelope || envelope.plan.length !== fromItems.length) return fromItems;

  const sameShape = envelope.plan.every(
    (entry, index) => entry?.ticketTypeId === fromItems[index]?.ticketTypeId
  );
  return sameShape ? envelope.plan : fromItems;
}

/** What the claim UPDATE writes to the three verification columns. All three may be null. */
type Verification = { adminId: string | null; note: string | null; at: Date | null };

/**
 * Resolve `MarkOrderPaidInput.manual` into the columns it lands in.
 *
 * Returns nulls for the automated rails, and the claim writes them as `COALESCE(new, existing)`
 * so a webhook confirmation never blanks a note a human already left. The ordering inside that
 * COALESCE matters in one specific case: an order whose earlier UPI claim was **rejected**
 * carries the rejecting admin and their note, and a later successful verification has to
 * *replace* both. `COALESCE(new, existing)` prefers the new value, so it does.
 */
function resolveVerification(input: MarkOrderPaidInput, now: Date): Verification {
  const isHumanConfirmation = input.manual != null || input.reason === "MANUAL";
  if (!isHumanConfirmation) return { adminId: null, note: null, at: null };
  return {
    adminId: input.manual?.adminId?.trim() || null,
    note: input.manual?.note?.trim() || null,
    at: now,
  };
}

function normalizeGatewayFee(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function escalationMessage(cause: MarkOrderPaidFailureReason): string {
  switch (cause) {
    case "HOLD_EXPIRED":
      return "The reservation for this order expired before payment was confirmed; the payment has been flagged for refund";
    case "HOLD_EMPTY":
      return "This order's reservation has no tickets attached; the payment has been flagged for refund";
    case "HOLD_RELEASED":
      return "This order's reservation was released; the payment has been flagged for refund";
    case "HOLD_NOT_FOUND":
      return "This order's reservation no longer exists; the payment has been flagged for refund";
    case "INVENTORY_MISMATCH":
      return "This order's reservation does not match its ticket lines; the payment has been flagged for refund";
    case "ORDER_NOT_PAYABLE":
      return "This order was closed before the payment was confirmed, so no tickets were issued; the payment has been flagged for refund";
    default:
      return "This payment could not be turned into tickets and has been flagged for refund";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Escalation — the HOLD_EXPIRED policy
// ─────────────────────────────────────────────────────────────────────────────

/** Prefix on `Order.deliveryError` for a payment that could not be fulfilled. Greppable. */
export const PAYMENT_ESCALATION_PREFIX = "PAYMENT_UNFULFILLABLE";

/**
 * **The `HOLD_EXPIRED` policy, in one function: refuse, record, refund. Never mint.**
 *
 * The situation: money was captured, and the seats behind it are gone — either the reap
 * returned them to sale while the buyer was on the gateway's page, or the reservation was
 * released, or it never existed. `inventory.ts` ASSUMPTION 4 states the requirement — refund or
 * escalate, never a silent mint — and leaves the choice here. This is the choice, and why:
 *
 *   - **Not minting is not optional.** Those seats may already have been sold to somebody else;
 *     `quantityHeld` no longer counts them, so converting them would push
 *     `quantityHeld + quantitySold` past `quantityTotal` and the `TicketType_quantity_check`
 *     constraint would abort the write anyway — or, worse, succeed because a *different* buyer
 *     had not yet taken them, and hand two people the same seat. The one failure this design
 *     cannot absorb is selling a seat twice.
 *
 *   - **The order does not become PAID.** A PAID order with no tickets is a lie that every
 *     downstream aggregate — the ledger, the settlement, the attendee list, the check-in
 *     manifest — would then have to special-case. It stays PENDING, so those aggregates stay
 *     exactly correct without knowing this case exists.
 *
 *   - **The money is not silently kept.** A PENDING `Refund` for the full amount is queued, and
 *     the payment ids are written onto the order so the refund can actually be issued and so
 *     reconciliation can find the payment. Phase 9's refund path processes it like any other.
 *
 *   - **Automatic re-holding was considered and rejected.** Re-acquiring seats for a paid buyer
 *     is attractive and sometimes possible, but it puts a second, near-untestable write path
 *     into inventory on the money path, and it can only ever succeed when the seats happen to
 *     be free — which is precisely when an operator can do it deliberately instead. Recovery is
 *     manual and visible; see DEFERRED in the phase 5 handoff.
 *
 * ── Recorded exactly once, under a race ──────────────────────────────────────
 *
 * Two confirmation paths can both arrive at an expired hold. Queueing two full-value refunds
 * for one order is a real money loss, so the record is taken with the same claim shape as
 * everything else here: a conditional UPDATE on the order, latched on
 * `status = 'PENDING' AND "deliveryError" IS NULL`. Exactly one caller wins it and exactly one
 * creates the `Refund`. The latch cannot collide with `fulfillOrder()`'s use of the same
 * column, because that only ever writes to an order that is already PAID.
 */
async function escalateUnfulfillablePayment(
  order: LoadedOrder,
  cause: MarkOrderPaidFailureReason,
  paymentId: string | null,
  input: MarkOrderPaidInput,
  now: Date,
  /**
   * Which one-shot latch records the payment. `PENDING` (every original caller): the order is
   * still open and `deliveryError` is the latch. `CLOSED`: the order was already FAILED or
   * CANCELLED — `cancelPendingOrder()` writes its own reason into `deliveryError`, so that column
   * cannot be the latch there, and the payment reference is used instead: a closed order only
   * ever acquires one here, so `"razorpayPaymentId" IS NULL` admits exactly one escalation.
   */
  latch: "PENDING" | "CLOSED" = "PENDING"
): Promise<PaymentEscalation> {
  // The approving admin is named when there was one. On the direct-UPI rail this note is the
  // only trace of who released a payment that then could not be turned into tickets, and that
  // is the person who has to hand the money back — there is no gateway to do it for them.
  const by = input.manual?.adminId?.trim();
  const note = `${PAYMENT_ESCALATION_PREFIX}: ${cause} at ${now.toISOString()} via ${input.reason}${by ? ` by ${by}` : ""}. Payment captured, tickets NOT issued — refund queued.`;

  const latchSql =
    latch === "CLOSED"
      ? Prisma.sql`"status" IN ('FAILED'::"OrderStatus", 'CANCELLED'::"OrderStatus") AND "razorpayPaymentId" IS NULL`
      : Prisma.sql`"status" = 'PENDING'::"OrderStatus" AND "deliveryError" IS NULL`;

  try {
    const latched = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      UPDATE "Order"
      SET "razorpayPaymentId" = COALESCE(${paymentId}, "razorpayPaymentId"),
          "paymentMethod" = COALESCE(${input.payment?.method ?? null}, "paymentMethod"),
          "gatewayFeePaise" = COALESCE(${normalizeGatewayFee(input.payment?.gatewayFeePaise)}, "gatewayFeePaise"),
          "deliveryError" = ${note},
          "updatedAt" = now()
      WHERE "id" = ${order.id}
        AND ${latchSql}
      RETURNING "id"
    `);

    if (latched.length === 0) {
      return { orderId: order.id, cause, recorded: false, refundId: null };
    }

    // Nothing to give back on a ₹0 order; the escalation record is the whole outcome.
    if (order.totalPaise <= 0) {
      return { orderId: order.id, cause, recorded: true, refundId: null };
    }

    const refund = await prisma.refund.create({
      data: {
        orgId: order.orgId,
        orderId: order.id,
        amountPaise: order.totalPaise,
        reason: note,
        ticketIds: [],
        status: "PENDING",
      },
      select: { id: true },
    });
    return { orderId: order.id, cause, recorded: true, refundId: refund.id };
  } catch (err) {
    // The escalation itself failing must not turn into a 500 that hides which payment is
    // stranded. Log loudly with the ids an operator needs and report it as unrecorded.
    console.error(
      `[checkout] FAILED TO ESCALATE unfulfillable payment for order ${order.id} (${order.reference}, cause ${cause}, payment ${paymentId ?? "none"}):`,
      err
    );
    return { orderId: order.id, cause, recorded: false, refundId: null, writeFailed: true };
  }
}

/**
 * A gateway-CAPTURED payment arrived for an order that is no longer PENDING. See
 * `MarkOrderPaidInput.paymentCaptured`.
 *
 *   - FAILED / CANCELLED, no payment recorded yet → `escalateUnfulfillablePayment()` with the
 *     `CLOSED` latch: payment recorded, `deliveryError` names it, full-value PENDING refund queued.
 *     `processRefund()` decides the rail from the order (`paymentModeSnapshot`, and for a
 *     connected order `razorpayAccountId`), so a connected payment is returned through the
 *     host's own account, never the platform keys (PLAN-RAZORPAY-CONNECT.md trap 2).
 *   - FAILED / CANCELLED and THIS payment already recorded → a replay; the earlier escalation is
 *     reported, nothing new is written.
 *   - Anything else (REFUNDED, PARTIALLY_REFUNDED, or a closed order already carrying a DIFFERENT
 *     payment) → logged loudly, nothing written. A second capture on one order cannot be
 *     expressed as a `Refund` row (a refund is issued against `Order.razorpayPaymentId`), so a
 *     human must return it from the gateway dashboard.
 *
 * Returns undefined when the payment is not a gateway payment at all: there is nothing the refund
 * engine could send back.
 */
async function escalateCapturedPaymentOnClosedOrder(
  order: LoadedOrder,
  input: MarkOrderPaidInput,
  now: Date
): Promise<PaymentEscalation | undefined> {
  const paymentId = input.payment?.razorpayPaymentId?.trim() ?? null;
  if (!paymentId || !isGatewayRefundable(paymentId)) return undefined;
  const cause: MarkOrderPaidFailureReason = "ORDER_NOT_PAYABLE";

  const closed = order.status === "FAILED" || order.status === "CANCELLED";
  if (closed && order.razorpayPaymentId === null) {
    return escalateUnfulfillablePayment(order, cause, paymentId, input, now, "CLOSED");
  }
  if (closed && order.razorpayPaymentId === paymentId) {
    const prior = await prisma.refund.findFirst({
      where: { orderId: order.id, reason: { startsWith: PAYMENT_ESCALATION_PREFIX } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    return { orderId: order.id, cause, recorded: false, refundId: prior?.id ?? null };
  }
  if (order.razorpayPaymentId !== paymentId) {
    console.error(
      `[checkout] CAPTURED PAYMENT ${paymentId} NOT RECORDED: order ${order.id} (${order.reference}) is ` +
        `${order.status} and already carries payment ${order.razorpayPaymentId ?? "none"}. ` +
        `Money was taken that no Refund row can return; refund it from the gateway dashboard.`
    );
  }
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// fulfillOrder — best effort, after the commit
// ─────────────────────────────────────────────────────────────────────────────

export type OrderDeliveryContext = {
  orderId: string;
  orgId: string;
  eventId: string;
  reference: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string | null;
  totalPaise: number;
  ticketIds: string[];
  /**
   * Set only when this delivery is a **deliberate resend** — the organizer pressing the button
   * on `/dashboard/orders/[id]`, not the automatic send after a payment commits. Null on the
   * money path.
   *
   * It exists because of how the AgentMail `Idempotency-Key` is built. `deliverOrder()` keys on
   * `order-{id}-{sha256(body)}` so that a *corrective* resend gets through while a
   * retry-after-timeout stays deduped — but the corollary is that resending the **same** email
   * inside the 24h key lifetime is silently swallowed by AgentMail, and `fulfillOrder()` still
   * returns `delivered: true`. A "Resend" button on top of that reports success and sends
   * nothing, which is strictly worse than having no button.
   *
   * So a resend must change the body. This timestamp is rendered into the email, which changes
   * the hash, which changes the key. It is second-granular on purpose: two clicks within the
   * same second are a double-click and *should* collapse into one email; two clicks a minute
   * apart are two deliberate requests and must both send.
   */
  resendAt?: Date | null;
};

/**
 * `recipients` is who the mail actually reached — one address per **current holder**, not per
 * ticket. It is normally just the buyer, and it is more than that only once a ticket on the order
 * has been handed on: `deliverOrder()` sends a transferred ticket to its new holder and to nobody
 * else. Optional so a test stub can stay `{ ok: true }`.
 *
 * It is present on the failure branch too, because a partial send is a real outcome — two holders
 * of three received their tickets and the third did not, and the organizer needs to know which.
 */
export type DeliveryOutcome =
  | { ok: true; recipients?: string[] }
  | { ok: false; error: string; recipients?: string[] };

/** Phase 6 registers the real one. See `setOrderDeliveryHandler`. */
export type DeliveryHandler = (ctx: OrderDeliveryContext) => Promise<DeliveryOutcome>;

/**
 * The seam, unimplemented on purpose.
 *
 * QR generation, the PDF, the confirmation email and the WhatsApp message are phase 6's
 * deliverable, and a stub that returned `{ ok: true }` would mark every order delivered and
 * quietly become the reason nobody noticed phase 6 was never wired up. Until a handler is
 * registered, `fulfillOrder()` writes this string to `Order.deliveryError` and leaves
 * `deliveredAt` null — visibly pending, retryable through
 * `POST /api/admin/retry-delivery`, and it never affects whether the tickets are valid.
 */
export const DELIVERY_NOT_CONFIGURED =
  "DELIVERY_PENDING: no delivery handler registered (phase 6 — QR, PDF, email, WhatsApp)";

let deliveryHandler: DeliveryHandler | null = null;

/**
 * True once a caller has *explicitly* chosen a handler — including choosing `null`.
 *
 * This is what separates "nobody has wired delivery up yet" from "a test deliberately turned
 * it off", and it is why `loadDefaultDeliveryHandler()` below cannot trample a test's `null`.
 */
let deliveryHandlerConfigured = false;

/**
 * Register the delivery implementation. Passing `null` explicitly restores the unconfigured
 * seam and *stays* unconfigured — no lazy load will override it.
 *
 * A registry rather than a direct import so that this module — the money path — never depends
 * on the QR/PDF/email stack, and so a checkout test never drags an email SDK in.
 */
export function setOrderDeliveryHandler(handler: DeliveryHandler | null): void {
  deliveryHandler = handler;
  deliveryHandlerConfigured = true;
}

/**
 * The handler to use, resolving the default on first need.
 *
 * **Registration by side effect does not survive bundling, and this is not theoretical.** The
 * original design had `src/instrumentation.ts` import `ticket-delivery`, which called
 * `setOrderDeliveryHandler()` at module scope. That works in one long-lived process and fails
 * silently the moment the app is bundled per route: the route's bundle gets its *own* module
 * instance of this file, whose `deliveryHandler` was never assigned, because the assignment
 * happened in a different copy. Two module instances, one mutation, and the reader sees null.
 *
 * The failure mode is the worst one available — the first live ₹1 payment was captured, the
 * order flipped to PAID, a ticket was minted, and the buyer got no email, with
 * `deliveryError: DELIVERY_PENDING` as the only trace. It reproduced locally even when
 * `ticket-delivery` was imported explicitly *before* `fulfillOrder`, which is what ruled out
 * every explanation except module identity.
 *
 * So nothing here depends on a module having registered itself. The default is **read from the
 * import's export**, which is immune to how many instances of this file exist. The import stays
 * dynamic so the money path still has no static dependency on the email stack, and a unit test
 * that never calls `fulfillOrder` never pulls the SDK in.
 *
 * An explicit `setOrderDeliveryHandler()` — including `null` — still wins, so tests keep full
 * control of the seam.
 */
async function resolveDeliveryHandler(): Promise<DeliveryHandler | null> {
  if (deliveryHandlerConfigured) return deliveryHandler;
  try {
    const mod = await import("@/lib/ticket-delivery");
    return mod.deliverOrder;
  } catch (err) {
    console.error("[checkout] could not load the default delivery handler", err);
    return null;
  }
}

export type FulfillResult = {
  delivered: boolean;
  /** What was written to `Order.deliveryError`, or null when delivery succeeded. */
  error: string | null;
  /** False when the order was not PAID — fulfilment is only ever attempted on a paid order. */
  attempted: boolean;
  /**
   * The addresses the tickets went to — the buyer, plus a new holder for every ticket that has
   * been transferred. Empty when nothing was sent. See `DeliveryOutcome.recipients`.
   */
  recipients: string[];
};

/**
 * Side effects for a paid order. **Runs after the transaction has committed, never inside it.**
 *
 * Three properties, all of them load-bearing:
 *
 *   - **It cannot throw.** Every failure is caught, written to `Order.deliveryError` and
 *     returned. A bounced email must never unwind a payment.
 *   - **It cannot roll back a paid order.** It only ever writes `deliveredAt` /
 *     `deliveryError`, and it does so outside any transaction that touched inventory.
 *   - **It is safe to re-run.** `POST /api/admin/retry-delivery` calls it again; the tickets
 *     already exist and are already valid at `/t/[token]` regardless of the outcome.
 */
export async function fulfillOrder(
  orderId: string,
  opts?: { resendAt?: Date | null }
): Promise<FulfillResult> {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        orgId: true,
        eventId: true,
        reference: true,
        status: true,
        buyerName: true,
        buyerEmail: true,
        buyerPhone: true,
        totalPaise: true,
        tickets: { select: { id: true }, orderBy: { code: "asc" } },
      },
    });
    if (!order || order.status !== "PAID") {
      return { delivered: false, error: null, attempted: false, recipients: [] };
    }

    // Resolved here rather than trusting that something else registered it — see the note on
    // resolveDeliveryHandler().
    const handler = await resolveDeliveryHandler();

    if (!handler) {
      await recordDelivery(orderId, DELIVERY_NOT_CONFIGURED);
      return {
        delivered: false,
        error: DELIVERY_NOT_CONFIGURED,
        attempted: true,
        recipients: [],
      };
    }

    const outcome = await handler({
      orderId: order.id,
      orgId: order.orgId,
      eventId: order.eventId,
      reference: order.reference,
      buyerName: order.buyerName,
      buyerEmail: order.buyerEmail,
      buyerPhone: order.buyerPhone,
      totalPaise: order.totalPaise,
      ticketIds: order.tickets.map((t) => t.id),
      resendAt: opts?.resendAt ?? null,
    });

    if (outcome.ok) {
      await recordDelivery(orderId, null);
      return {
        delivered: true,
        error: null,
        attempted: true,
        // A handler that reports nothing sent to the buyer, which is what every send was before
        // hand-overs existed and what a test stub still means by `{ ok: true }`.
        recipients: outcome.recipients ?? [order.buyerEmail],
      };
    }
    await recordDelivery(orderId, outcome.error);
    return {
      delivered: false,
      error: outcome.error,
      attempted: true,
      recipients: outcome.recipients ?? [],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Delivery failed";
    // Even the bookkeeping write is best effort. A paid order with valid tickets and no record
    // of a delivery attempt is strictly better than an exception propagating into a webhook
    // response, which would make Razorpay retry a payment that already succeeded.
    try {
      await recordDelivery(orderId, message);
    } catch (nested) {
      console.error(`[checkout] could not record delivery failure for ${orderId}:`, nested);
    }
    return { delivered: false, error: message, attempted: true, recipients: [] };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// resendOrderDelivery — the organizer-facing button behind POST /api/orders/[id]/resend
// ─────────────────────────────────────────────────────────────────────────────

export type ResendFailureReason =
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_PAID"
  | "NO_TICKETS"
  | "DELIVERY_FAILED";

export type ResendDeliveryResult =
  | {
      ok: true;
      /**
       * Every address the resend reached, in send order — the buyer first when they still hold a
       * ticket, then one entry per new holder of a transferred ticket.
       *
       * A list rather than a string because a hand-over splits the send: after a claim, the moved
       * ticket goes to its new holder and **not** to the buyer, so echoing `Order.buyerEmail` back
       * to the organizer would name someone who received nothing. See `groupByCurrentHolder`.
       */
      toEmails: string[];
      resentAt: Date;
    }
  | { ok: false; reason: ResendFailureReason; message: string };

/**
 * Re-send a paid order's ticket email, at an organizer's request.
 *
 * This is the operator-facing half of the gap PRODUCTION-HARDENING §1.2 records: `fulfillOrder()`
 * has always been safe to re-run, but nothing exposed it, so a ticket that failed to send stayed
 * unsent until somebody queried the database.
 *
 * Three properties worth stating, because each one is a decision:
 *
 *   - **Org-scoped by the same rule as every other read.** The order id is caller-supplied, so
 *     it is paired with `orgId` in the lookup and a foreign id is `ORDER_NOT_FOUND`, never a 403
 *     that would confirm the order exists.
 *   - **It mints nothing and moves no money.** It is `fulfillOrder()` on an order whose tickets
 *     already exist. The seat count, the fee ledger and every `Ticket` row are untouched, which
 *     is why this is MANAGER-level rather than OWNER-level like a refund.
 *   - **It stamps the send** (see `OrderDeliveryContext.resendAt`) so the email body genuinely
 *     differs from the one already delivered. Without that the send is deduped at AgentMail and
 *     the button lies.
 *   - **It follows the tickets, not the order.** A ticket that has been handed on goes to its new
 *     holder and to nobody else — including on a resend, and including when the rest of the order
 *     still belongs to the buyer. `claimTransfer()` rotates `Ticket.token` specifically to kill
 *     the previous holder's link, so a resend that mailed the whole order to the buyer would hand
 *     that link straight back, every time the button was pressed.
 */
export async function resendOrderDelivery(input: {
  orderId: string;
  orgId: string;
  /** Injectable for tests; defaults to now. */
  at?: Date;
}): Promise<ResendDeliveryResult> {
  const order = await prisma.order.findFirst({
    where: { id: input.orderId, orgId: input.orgId },
    select: {
      id: true,
      status: true,
      buyerEmail: true,
      _count: { select: { tickets: true } },
    },
  });

  if (!order) {
    return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };
  }
  if (order.status !== "PAID") {
    return {
      ok: false,
      reason: "ORDER_NOT_PAID",
      message: "Only a paid order has tickets to send.",
    };
  }
  // Belt and braces: a PAID order always has tickets, because minting shares a transaction with
  // the status flip. If that invariant ever breaks, say so rather than mailing an empty list.
  if (order._count.tickets === 0) {
    return {
      ok: false,
      reason: "NO_TICKETS",
      message: "This order has no tickets to send.",
    };
  }

  const at = input.at ?? new Date();
  const result = await fulfillOrder(order.id, { resendAt: at });

  if (!result.delivered) {
    return {
      ok: false,
      reason: "DELIVERY_FAILED",
      message: result.error ?? "Delivery failed",
    };
  }

  // Reported by the sender, not re-derived here. Deriving "who holds this now" a second time is
  // how the dashboard ends up naming an address the mail never went to.
  return {
    ok: true,
    toEmails: result.recipients.length > 0 ? result.recipients : [order.buyerEmail],
    resentAt: at,
  };
}

async function recordDelivery(orderId: string, error: string | null): Promise<void> {
  await prisma.order.update({
    where: { id: orderId },
    data: error
      ? { deliveryError: error }
      : { deliveredAt: new Date(), deliveryError: null },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Cancellation — the compensation path
// ─────────────────────────────────────────────────────────────────────────────

export type CancelOrderResult = {
  cancelled: boolean;
  status: OrderStatus | null;
  seatsReturned: number;
  promoReleased: boolean;
};

/**
 * Close a PENDING order and give back everything it was holding.
 *
 * Called on `payment.failed`, on an explicit abandon, and by whatever sweeps stale orders. The
 * `PENDING → FAILED|CANCELLED` flip is conditional, so only the caller that actually performs
 * it releases the promo redemption — a double cancel cannot hand back two redemptions. The
 * inventory release is idempotent on its own (`src/lib/inventory.ts` claim-then-decrement), so
 * it is safe either way.
 *
 * A PAID order is never touched here; unwinding one is a refund, which is phase 9's.
 */
export async function cancelPendingOrder(
  orderId: string,
  opts: {
    status?: Extract<OrderStatus, "CANCELLED" | "FAILED">;
    reason?: string;
    /**
     * Only cancel a direct-UPI order nobody has claimed to have paid — enforced **in the flip's
     * WHERE clause** (`paymentModeSnapshot = 'UPI_VPA' AND paymentClaimedAt IS NULL AND upiUtr
     * IS NULL`), not by a read above it, so a claim committing between a caller's read and this
     * write still wins. When set, the seats go back **only if this call won the flip**: a lost
     * flip here can mean "the buyer just reported a payment", and releasing that order's hold is
     * the 2026-08-18 incident (money in the organizer's VPA, seats handed to somebody else).
     *
     * Set by `cancelOrderByBuyer()`. Off by default, so every existing caller issues the
     * statement it always has.
     */
    requireUnclaimedUpi?: boolean;
  } = {}
): Promise<CancelOrderResult> {
  const target = opts.status ?? "CANCELLED";
  const guarded = opts.requireUnclaimedUpi === true;

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, status: true, promoCodeId: true },
  });
  if (!order) return { cancelled: false, status: null, seatsReturned: 0, promoReleased: false };

  const claimed = await prisma.order.updateMany({
    where: {
      id: orderId,
      status: "PENDING",
      ...(guarded
        ? { paymentModeSnapshot: "UPI_VPA" as const, paymentClaimedAt: null, upiUtr: null }
        : {}),
    },
    data: {
      status: target,
      ...(opts.reason ? { deliveryError: opts.reason } : {}),
    },
  });

  // Unguarded: the seats go back whether or not this call won the flip — releaseHold is a no-op
  // on a hold that is no longer ACTIVE, and leaving seats reserved for an order nobody will pay
  // for is the more expensive mistake. Guarded: only after a won flip (see `requireUnclaimedUpi`).
  if (guarded && claimed.count === 0) {
    const current = await prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true },
    });
    return {
      cancelled: false,
      status: current?.status ?? order.status,
      seatsReturned: 0,
      promoReleased: false,
    };
  }
  if (guarded) {
    // The flip above is committed: this order IS cancelled whatever happens next. A throw in the
    // release steps must not surface as a failure, because the buyer's page reads a failure as
    // "your seats are still held" and invites them to pay a cancelled order (review, 2026-12-09).
    // A hold left ACTIVE is returned by the reaper at its `expiresAt`; a promo redemption left
    // claimed is the one residue, logged so it can be returned by hand.
    let seatsReturned = 0;
    let promoReleased = false;
    try {
      seatsReturned = (await releaseHoldForOrder(orderId)).seatsReturned;
      if (order.promoCodeId) {
        promoReleased = (await releasePromoRedemption(order.promoCodeId)).released;
      }
    } catch (err) {
      console.error(
        "[checkout] buyer cancel committed but a release step failed; hold returns at expiry",
        { orderId, promoCodeId: order.promoCodeId, seatsReturned, promoReleased, err }
      );
    }
    return { cancelled: true, status: target, seatsReturned, promoReleased };
  }

  const released = await releaseHoldForOrder(orderId);
  if (released.seatsReturned > 0) {
    await revalidateEventPageForOrder(orderId, { seatsReturned: true });
  }

  let promoReleased = false;
  if (claimed.count > 0 && order.promoCodeId) {
    const result = await releasePromoRedemption(order.promoCodeId);
    promoReleased = result.released;
  }

  return {
    cancelled: claimed.count > 0,
    status: claimed.count > 0 ? target : order.status,
    seatsReturned: released.seatsReturned,
    promoReleased,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Buyer-initiated release — "Release seats and start over"
// ─────────────────────────────────────────────────────────────────────────────

export type BuyerCancelFailureReason =
  | "ORDER_NOT_FOUND"
  /** Already PAID, CANCELLED, FAILED or refunded. Nothing to give back from here. */
  | "ORDER_NOT_PENDING"
  /** A gateway or Connect order. See `cancelOrderByBuyer()` for why those are refused. */
  | "NOT_UPI_ORDER"
  /** The buyer has reported a UTR; the order is in front of a human and must stay there. */
  | "PAYMENT_CLAIMED";

export type BuyerCancelResult =
  | { ok: true; orderId: string; reference: string; seatsReturned: number; promoReleased: boolean }
  | { ok: false; reason: BuyerCancelFailureReason; message: string };

/**
 * The buyer abandons a PENDING direct-UPI order from the payment step and gets the seats (and
 * any promo redemption) back on sale at once, instead of leaving them held for up to
 * `VPA_HOLD_TTL_MINUTES` and taking a second hold on the retry (live test 2026-12-09, B4).
 *
 * The write is `cancelPendingOrder()` — the one definition of "give this order's resources
 * back" — with `requireUnclaimedUpi`, so every refusal that matters is decided by the conditional
 * UPDATE, not by the read below. The read only produces a message a buyer can act on.
 *
 * **Refusals, and why each must change nothing:**
 *
 *  - **Not PENDING.** A PAID order is unwound by a refund, never here; a CANCELLED one has
 *    nothing left to give.
 *  - **A claimed order** (`paymentClaimedAt` / `upiUtr` set). The buyer said they paid. Cancelling
 *    drops them out of the verification queue `auditUpiClaims()` exists to surface, with their
 *    money already in the organizer's VPA — the 2026-08-18 shape. Same refusal
 *    `releaseAbandonedPromos()` makes.
 *  - **Any rail but `UPI_VPA`.** A Razorpay-rail order may have a payment in flight that this
 *    server cannot see: the buyer can close our page with Checkout's UPI collect request still
 *    pending on their phone, and the capture lands seconds later. Cancelling first turns that
 *    capture into `markOrderPaid()`'s closed-order escalation — money taken, refund queued, no
 *    ticket. A gateway hold is ten minutes, so the cost of refusing is small, and the gateway
 *    form already tells a buyer who dismissed Checkout that their seats are held briefly. The UPI
 *    rail is the one with a three-hour hold and a payment step this page itself renders, which is
 *    where the stranded seats were observed.
 *
 * **What it cannot know:** whether the buyer paid in their UPI app and has not typed the UTR yet.
 * Nothing on this rail calls back, so the UI must say so before offering the button; a payment
 * arriving after this is the organizer's to refund by hand, exactly as for an expired hold.
 *
 * The orderId is the capability, as on `/api/checkout/claim`: it is returned only to the buyer
 * who took the hold, and the worst a leaked one does here is what an expired TTL already does.
 */
export async function cancelOrderByBuyer(orderId: string): Promise<BuyerCancelResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      reference: true,
      status: true,
      paymentModeSnapshot: true,
      paymentClaimedAt: true,
      upiUtr: true,
    },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };

  const refusal = buyerCancelRefusal(order);
  if (refusal) return refusal;

  const result = await cancelPendingOrder(order.id, {
    status: "CANCELLED",
    requireUnclaimedUpi: true,
  });

  if (!result.cancelled) {
    // Lost the conditional flip: something moved between the read and the write — a claim, a
    // verification, a reaper-driven cancel. Nothing was released. Re-read and say which.
    const now = await prisma.order.findUnique({
      where: { id: order.id },
      select: {
        id: true,
        reference: true,
        status: true,
        paymentModeSnapshot: true,
        paymentClaimedAt: true,
        upiUtr: true,
      },
    });
    return (
      (now && buyerCancelRefusal(now)) || {
        ok: false,
        reason: "ORDER_NOT_PENDING",
        message: "This order changed while we were releasing it. Refresh to see where it stands.",
      }
    );
  }

  return {
    ok: true,
    orderId: order.id,
    reference: order.reference,
    seatsReturned: result.seatsReturned,
    promoReleased: result.promoReleased,
  };
}

function buyerCancelRefusal(order: {
  status: OrderStatus;
  paymentModeSnapshot: PaymentMode;
  paymentClaimedAt: Date | null;
  upiUtr: string | null;
}): Extract<BuyerCancelResult, { ok: false }> | null {
  if (order.status !== "PENDING") {
    return {
      ok: false,
      reason: "ORDER_NOT_PENDING",
      message:
        order.status === "CANCELLED" || order.status === "FAILED"
          ? "This order is already closed and its seats have been released."
          : "This order is already confirmed, so its seats cannot be released here.",
    };
  }
  if (order.paymentModeSnapshot !== "UPI_VPA") {
    return {
      ok: false,
      reason: "NOT_UPI_ORDER",
      message: "This order's seats are released automatically in a few minutes.",
    };
  }
  if (order.paymentClaimedAt || order.upiUtr) {
    return {
      ok: false,
      reason: "PAYMENT_CLAIMED",
      message:
        "You have already submitted a payment reference for this order, so it stays open until the organizer checks it.",
    };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Buyer-initiated release — "change my order" on the review step
// ─────────────────────────────────────────────────────────────────────────────

export type ReleaseCheckoutResult =
  | { ok: true; released: boolean; seatsReturned: number; promoReleased: boolean }
  | {
      ok: false;
      reason: "NOT_FOUND" | "ALREADY_PAID" | "NOT_PENDING" | "PAYMENT_IN_PROGRESS";
      message: string;
    };

/**
 * The buyer, on the checkout review step, abandons the order they were about to pay for —
 * because they changed the quantity, or went back to edit their details — and wants its seats and
 * promo redemption back *now*, so the replacement hold can take them.
 *
 * Without this, every "add a ticket" on the review step would strand the previous hold for its
 * full TTL, and its promo redemption until `releaseAbandonedPromos()` next runs — which is daily.
 * On a single-use code that is a buyer locked out of their own discount by their own edit.
 *
 * **The binding is the pair `orderId` + `razorpayOrderId`, matched exactly.** Both arrive only in
 * the `/hold` response to the browser that created the order, and the Razorpay id is gateway-random,
 * so knowing an order's cuid alone (which appears in nothing public, but is not a secret either)
 * cannot cancel somebody else's checkout. That also confines the route to the two Razorpay rails,
 * which is its whole scope: a direct-UPI order can carry a claim from a buyer who has already paid
 * a human, and cancelling that drops them out of the queue `auditUpiClaims()` watches.
 *
 * **It asks the gateway first.** A payment that is `authorized` or `captured` against the order
 * means money is moving, and the release is refused. If the lookup itself fails the release goes
 * ahead: a capture that later lands on the CANCELLED order is recorded and refunded by
 * `escalateCapturedPaymentOnClosedOrder()` (every gateway caller passes `paymentCaptured: true`),
 * so the worst case is a refund, never lost money — whereas refusing would leave the stale hold
 * blocking the buyer's corrected cart.
 *
 * The write itself is `cancelPendingOrder()`, the one definition of "give this order's resources
 * back"; its conditional flip makes a replay a no-op (`released: false`).
 */
export async function releaseCheckoutHold(input: {
  orderId: string;
  razorpayOrderId: string;
}): Promise<ReleaseCheckoutResult> {
  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      orgId: true,
      status: true,
      razorpayOrderId: true,
      razorpayAccountId: true,
      paymentModeSnapshot: true,
    },
  });

  const rail = order?.paymentModeSnapshot;
  if (
    !order ||
    !order.razorpayOrderId ||
    order.razorpayOrderId !== input.razorpayOrderId ||
    (rail !== "GATEWAY" && rail !== "RAZORPAY_CONNECT")
  ) {
    // One answer for "no such order" and "wrong pair": this route is anonymous, and telling the
    // two apart is an oracle for which cuids are live orders.
    return { ok: false, reason: "NOT_FOUND", message: "Order not found" };
  }

  if (order.status === "PAID") {
    // The webhook beat the buyer's click. The client must collect the tickets (`/confirm` answers
    // a PAID order with them) and must never take a second hold on top of a paid order.
    return { ok: false, reason: "ALREADY_PAID", message: "This order has already been paid." };
  }
  if (order.status !== "PENDING") {
    // FAILED or CANCELLED — `payment.failed` already gave the seats back. Nothing to release, and
    // the client may go on to a fresh hold.
    return { ok: false, reason: "NOT_PENDING", message: "This order is no longer open." };
  }

  const payments = await lookupOrderPayments(order.orgId, rail, order.razorpayOrderId, order.razorpayAccountId);
  if (payments?.some((p) => p.status === "authorized" || p.status === "captured")) {
    return {
      ok: false,
      reason: "PAYMENT_IN_PROGRESS",
      message:
        "A payment for this order is already being processed. Wait a moment — if it completes, your tickets will arrive by email.",
    };
  }

  const result = await cancelPendingOrder(order.id, {
    status: "CANCELLED",
    reason: "Buyer changed their order before paying",
  });
  return {
    ok: true,
    released: result.cancelled,
    seatsReturned: result.seatsReturned,
    promoReleased: result.promoReleased,
  };
}

/** Every payment Razorpay holds against the order, or `null` when it could not be asked. */
async function lookupOrderPayments(
  orgId: string,
  rail: "GATEWAY" | "RAZORPAY_CONNECT",
  razorpayOrderId: string,
  razorpayAccountId: string | null
): Promise<RazorpayPayment[] | null> {
  if (rail === "GATEWAY") {
    const lookup = await fetchRazorpayOrderPayments(razorpayOrderId);
    return lookup.ok ? lookup.value : null;
  }
  const creds = await getConnectCreds(orgId);
  // A reconnected, different account does not hold this order; asking it answers nothing.
  if (!creds.ok || creds.accountId !== razorpayAccountId) return null;
  const lookup = await fetchConnectedOrderPayments(creds, razorpayOrderId);
  return lookup.ok ? lookup.value : null;
}
