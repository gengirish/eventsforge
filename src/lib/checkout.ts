import crypto from "node:crypto";
import { Prisma, type FeeBearer, type OrderStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { HOLD_TTL_MINUTES } from "@/lib/constants";
import {
  consumeHold,
  releaseHold,
  releaseHoldForOrder,
  takeHold,
  type HoldFailureReason,
  type TierAvailability,
} from "@/lib/inventory";
import {
  buildAnswerRows,
  normalizeE164,
  persistAnswers,
  restoreForm,
  snapshotForm,
  toFormFieldDef,
  validateSubmission,
  type AnswerRow,
  type FormFieldDef,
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
import { createRazorpayOrder, getRazorpayKeyId, isRazorpayConfigured } from "@/lib/razorpay";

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
 *     3. answers— persistAnswers (a loop of upserts, deliberately *before* the tier lock)
 *     4. consumeHold(holdId, tx)  ← LAST
 *
 * Every row those four statements write is computed **before** the transaction opens: ticket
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

/** Unambiguous alphabet — no 0/O, no 1/I. 32 symbols, so 5 bits per character with no bias. */
const REFERENCE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const REFERENCE_LENGTH = 6;
const REFERENCE_ATTEMPTS = 6;

// ─────────────────────────────────────────────────────────────────────────────
// Fee arithmetic — pure, integer paise
// ─────────────────────────────────────────────────────────────────────────────

/** The `Organization` columns that price an order, read once and snapshotted onto it. */
export type FeeSettings = {
  platformFeeBps: number;
  platformFeeFlatPaise: number;
  feeBearer: FeeBearer;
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
 *   total      = feeBearer === BUYER ? net + platformFee : net
 * ```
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
 * `gatewayFeePaise` is always 0 here. Razorpay reports its cut only on capture, so it is filled
 * in by whichever confirmation path carries the payment entity, and it never affects
 * `totalPaise` — the buyer does not pay the gateway's fee, the platform does.
 */
export function computeOrderMoney(
  lines: readonly CartLine[],
  fees: FeeSettings,
  requestedDiscountPaise = 0
): OrderMoney {
  const bps = requireNonNegativeInt(fees.platformFeeBps, "platformFeeBps");
  const flat = requireNonNegativeInt(fees.platformFeeFlatPaise, "platformFeeFlatPaise");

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

  const totalPaise = fees.feeBearer === "BUYER" ? netPaise + platformFeePaise : netPaise;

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
    platformFeeFlatPaise,
    paidTicketCount,
    ticketCount,
  };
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
  gatewayFeePaise: number;
  refundedPaise?: number;
  feeBearerSnapshot?: FeeBearer;
}): number {
  // Under BUYER bearing the platform fee is *inside* totalPaise; under ORGANIZER it was never
  // charged to the buyer and still has to come out of the settlement. Both subtract it.
  return (
    order.totalPaise -
    order.platformFeePaise -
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

function readEnvelope(formSnapshot: unknown): CheckoutEnvelope | null {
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
  now?: Date;
};

export type CreateOrderFailureReason =
  | HoldFailureReason
  | "EVENT_NOT_FOUND"
  | "EVENT_NOT_PUBLISHED"
  | "FORM_INVALID"
  | "PROMO_INVALID"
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
      org: {
        select: { platformFeeBps: true, platformFeeFlatPaise: true, feeBearer: true },
      },
      ticketTypes: {
        select: { id: true, name: true, pricePaise: true, archivedAt: true },
      },
      fields: true,
    },
  });

  if (!event) {
    return { ok: false, reason: "EVENT_NOT_FOUND", message: "Event not found" };
  }
  if (event.status !== "PUBLISHED") {
    return {
      ok: false,
      reason: "EVENT_NOT_PUBLISHED",
      message: "Tickets for this event are not on sale",
    };
  }

  // Merge duplicate tier ids exactly as takeHold does, so the cart, the hold and the order
  // items cannot disagree about how many seats were asked for.
  const merged = new Map<string, number>();
  for (const item of input.items ?? []) {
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

  const tiersById = new Map(event.ticketTypes.map((t) => [t.id, t]));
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

  // The ticket plan: one entry per admission, in mint order. `validateSubmission`,
  // `buildAnswerRows` and the `createMany` below all index into this same list, which is what
  // keeps an attendee's answers attached to their own ticket.
  const plan: TicketPlanEntry[] = [];
  for (const line of lines) {
    for (let i = 0; i < line.quantity; i++) plan.push({ ticketTypeId: line.ticketTypeId });
  }

  const fields: FormFieldDef[] = event.fields.map(toFormFieldDef);
  const rawTicketAnswers = input.form?.tickets ?? [];
  const submissionResult = validateSubmission(fields, {
    order: input.form?.order,
    tickets: plan.map((entry, index) => ({
      ticketTypeId: entry.ticketTypeId,
      answers: rawTicketAnswers[index],
    })),
  });
  if (!submissionResult.ok) {
    return {
      ok: false,
      reason: "FORM_INVALID",
      message: submissionResult.issues[0]?.message ?? "Please check the registration form",
      issues: submissionResult.issues,
    };
  }

  const fees: FeeSettings = {
    platformFeeBps: event.org.platformFeeBps,
    platformFeeFlatPaise: event.org.platformFeeFlatPaise,
    feeBearer: event.org.feeBearer,
  };

  const gross = computeOrderMoney(lines, fees, 0);

  let promo: { id: string; code: string; discountPaise: number } | null = null;
  if (input.promoCode && input.promoCode.trim()) {
    const quoted = await validatePromoCode({
      orgId: event.orgId,
      eventId: event.id,
      code: input.promoCode,
      subtotalPaise: gross.subtotalPaise,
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
      discountPaise: computeDiscountPaise(quoted.promo, gross.subtotalPaise),
    };
  }

  const money = computeOrderMoney(lines, fees, promo?.discountPaise ?? 0);

  // 4. The seats. All-or-nothing across tiers; a rollback inside takeHold returns everything.
  const held = await takeHold({
    eventId: event.id,
    items: lines.map((l) => ({ ticketTypeId: l.ticketTypeId, quantity: l.quantity })),
    ttlMinutes: input.ttlMinutes ?? HOLD_TTL_MINUTES,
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
              formSnapshot: formSnapshot as unknown as Prisma.InputJsonValue,
              promoCodeId: promo?.id ?? null,
              ipAddress: input.ipAddress ?? null,
              userAgent: input.userAgent ?? null,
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
    await releaseHoldQuietly(held.hold.id);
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

async function releaseHoldQuietly(holdId: string): Promise<void> {
  try {
    await releaseHold(holdId);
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
  | { ok: true; razorpayOrderId: string; amountPaise: number; keyId: string | null; alreadyAttached: boolean }
  | {
      ok: false;
      reason: "ORDER_NOT_FOUND" | "ORDER_NOT_PENDING" | "FREE_ORDER" | "NOT_CONFIGURED" | "GATEWAY_ERROR";
      message: string;
    };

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
    select: { id: true, status: true, reference: true, totalPaise: true, razorpayOrderId: true, eventId: true },
  });
  if (!order) return { ok: false, reason: "ORDER_NOT_FOUND", message: "Order not found" };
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
  manual?: { adminId?: string | null; note?: string | null };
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
 *     claim → mint (one createMany) → persistAnswers → consumeHold(tx)  ← last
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
    return {
      ok: false,
      reason: "ORDER_NOT_PAYABLE",
      orderId: order.id,
      message: `This order is ${order.status.toLowerCase()} and cannot be marked paid`,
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

  const holdId = order.hold.id;

  // ── The transaction. Four statements, no I/O, hold conversion last. ─────────
  try {
    const claimed = await prisma.$transaction(async (tx) => {
      // 1. The claim. First, so the Order row lock serializes every concurrent confirmation
      //    for the whole body, and so nothing is minted by a caller that did not win it.
      const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        UPDATE "Order"
        SET "status" = 'PAID'::"OrderStatus",
            "paidAt" = ${now},
            "razorpayPaymentId" = COALESCE(${paymentId}, "razorpayPaymentId"),
            "paymentMethod" = COALESCE(${input.payment?.method ?? null}, "paymentMethod"),
            "gatewayFeePaise" = COALESCE(${normalizeGatewayFee(input.payment?.gatewayFeePaise)}, "gatewayFeePaise"),
            "updatedAt" = now()
        WHERE "id" = ${order.id}
          AND "status" = 'PENDING'::"OrderStatus"
        RETURNING "id"
      `);
      if (rows.length === 0) throw new ClaimLost();

      // 2. Mint. ONE bulk insert — a loop of inserts here is what the lock-window note in
      //    BLUEPRINT.md §4.2 explicitly forbids.
      await tx.ticket.createMany({ data: ticketRows });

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
      return {
        ok: false,
        reason: "ORDER_NOT_PAYABLE",
        orderId: order.id,
        message: "This order is no longer open",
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
 */
export async function markOrderPaidManually(
  orderId: string,
  opts: { adminId?: string | null; note?: string | null; method?: string | null; now?: Date } = {}
): Promise<MarkOrderPaidResult> {
  return markOrderPaid({
    orderId,
    reason: "MANUAL",
    payment: { method: opts.method ?? "offline" },
    manual: { adminId: opts.adminId ?? null, note: opts.note ?? null },
    now: opts.now,
  });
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
  now: Date
): Promise<PaymentEscalation> {
  const note = `${PAYMENT_ESCALATION_PREFIX}: ${cause} at ${now.toISOString()} via ${input.reason}. Payment captured, tickets NOT issued — refund queued.`;

  try {
    const latched = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      UPDATE "Order"
      SET "razorpayPaymentId" = COALESCE(${paymentId}, "razorpayPaymentId"),
          "paymentMethod" = COALESCE(${input.payment?.method ?? null}, "paymentMethod"),
          "gatewayFeePaise" = COALESCE(${normalizeGatewayFee(input.payment?.gatewayFeePaise)}, "gatewayFeePaise"),
          "deliveryError" = ${note},
          "updatedAt" = now()
      WHERE "id" = ${order.id}
        AND "status" = 'PENDING'::"OrderStatus"
        AND "deliveryError" IS NULL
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
    return { orderId: order.id, cause, recorded: false, refundId: null };
  }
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
  opts: { status?: Extract<OrderStatus, "CANCELLED" | "FAILED">; reason?: string } = {}
): Promise<CancelOrderResult> {
  const target = opts.status ?? "CANCELLED";

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, status: true, promoCodeId: true },
  });
  if (!order) return { cancelled: false, status: null, seatsReturned: 0, promoReleased: false };

  const claimed = await prisma.order.updateMany({
    where: { id: orderId, status: "PENDING" },
    data: {
      status: target,
      ...(opts.reason ? { deliveryError: opts.reason } : {}),
    },
  });

  // The seats go back whether or not this call won the flip — releaseHold is a no-op on a hold
  // that is no longer ACTIVE, and leaving seats reserved for an order nobody will pay for is
  // the more expensive mistake.
  const released = await releaseHoldForOrder(orderId);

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
