import crypto from "node:crypto";
import {
  Prisma,
  type FeeBearer,
  type OrderStatus,
  type PaymentMode,
  type RefundStatus,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { revalidateEventPageForOrder } from "@/lib/revalidate-event";
import {
  releaseSoldSeats,
  VOID_BATCH_LIMIT,
  type InventoryTx,
  type ReleaseSoldSeatsResult,
  type VoidSkipReason,
} from "@/lib/inventory";
import { isGatewayRefundable } from "@/lib/checkout";
import {
  classifyConnectedRefusal,
  createConnectedRefund,
  createRazorpayRefund,
} from "@/lib/razorpay";
import {
  clearIssue,
  getConnectCreds,
  getConnectionStatus,
  recordIssue,
} from "@/lib/razorpay-connect";
import { isValidVpa } from "@/lib/upi";

/**
 * Refunds. BLUEPRINT.md §4.4 and §4.6; PLAN-REFUNDS-SCANNER.md R2 and its RESOLVED decisions.
 *
 * A bug in `src/lib/inventory.ts` sells a seat twice. A bug in `src/lib/checkout.ts` charges a
 * buyer twice. A bug here does both at once — it can return money on a ticket that still opens
 * a door, or return the same money twice. Everything below is arranged around four facts.
 *
 * ── 1. Void first, pay second ─────────────────────────────────────────────────
 *
 * `voidAndQueueRefund()` commits the ticket void **and** a durable `PENDING` `Refund` row in one
 * transaction, before any HTTP happens. `processRefund()` calls the gateway afterwards, against
 * that committed row. The two failure modes are not symmetric:
 *
 *   - This order, gateway fails → the tickets are void, the refund row is `PENDING`, the drain
 *     cron retries it, and the attendee's money arrives late. Recoverable, and visible.
 *   - The reverse order, crash between → money is returned and the ticket is still valid. A free
 *     entry, on a seat inventory has already sold to somebody else.
 *
 * Money is recoverable by retry; a seat handed to two people is not. This is the same asymmetry
 * `escalateUnfulfillablePayment()` resolves the same way.
 *
 * ── 2. No gateway call may happen inside the transaction ──────────────────────
 *
 * `releaseSoldSeats()` takes the `TicketType` row locks and — with a caller-supplied `tx` —
 * holds them until this transaction commits. They are the same locks every concurrent
 * `takeHold()` needs, so a Razorpay round trip inside would stall every buyer on those tiers
 * for the length of that round trip (measured for `consumeHold()`: a 6s body stalled every
 * concurrent buyer for 6s, each pinning a pool connection against a ~10-15s Vercel wall clock).
 *
 * That is the entire reason this module is three functions rather than one. The transaction
 * body is, in this exact order:
 *
 *     1. lock+read  — SELECT … FOR UPDATE on "Order", then its items / tickets / refunds
 *     2. quote      — pure arithmetic over what was read, no I/O
 *     3. void       — releaseSoldSeats(tx)      ← takes the tier lock
 *     4. bump       — ONE conditional UPDATE on "Order" (amount + status together)
 *     5. queue      — ONE insert of the PENDING "Refund" row
 *
 * Steps 4 and 5 are two single-row writes addressed by primary key, and they *must* come after
 * step 3 because the amount and the persisted `ticketIds` are derived from what the void
 * actually claimed, not from what was requested. Nothing else goes between step 3 and COMMIT.
 *
 * ── 3. Why the `Order` row is locked, when nothing else in this codebase locks ──
 *
 * Every contended counter here is a conditional UPDATE and not a lock, and that stays true for
 * `refundedPaise` (step 4 carries `WHERE "refundedPaise" + $amt <= "totalPaise"`). The `FOR
 * UPDATE` in step 1 is not protecting a counter. It is protecting a decision that is *not
 * expressible* as a predicate on a single row: "has the platform fee already been returned by an
 * earlier refund on this order?" — a `SUM` over the order's `Refund` children. Two concurrent
 * goodwill refunds would each read `SUM = 0` from their own snapshot and each record the fee,
 * and the total-money guard would not catch it because both stay under `totalPaise`.
 *
 * A `feeReturnedPaise` column on `Order` would make it a predicate and remove the lock; that is
 * a schema change and `prisma/` has one writer. See DEFERRED in the R2 handoff.
 *
 * The lock is per **order**, not per tier, so it blocks other refunds of the same order and
 * nothing else — no buyer waits on it. Lock order is `Order → Ticket → TicketType`, which is the
 * same order `markOrderPaid()` takes (`Order → Ticket → Hold → TicketType`), so the two cannot
 * deadlock against each other.
 *
 * ── 4. Fees are snapshotted, never rewritten ─────────────────────────────────
 *
 * The platform fee comes back in full on any refund, partial or full (RESOLVED decision 1). The
 * tempting implementation is to zero `Order.platformFeePaise`. **Do not.** That column, with
 * `platformFeeBpsSnapshot` and `feeBearerSnapshot`, is a historical record of what the organizer
 * was actually charged, and CLAUDE.md forbids recomputing or editing a historical fee — an
 * organizer disputing a three-month-old invoice must be shown the number on that invoice.
 * Rewriting it would also destroy the audit trail for the *first* of two partial refunds.
 *
 * So the returned fee is recorded per refund on `Refund.feePortionPaise`, and it is a component
 * **of** `Refund.amountPaise`, never an addition to it. The fee actually retained is
 * `Order.platformFeePaise - SUM(refund.feePortionPaise)`, computed at read time — see
 * `getOrderRefundSummary()`. Nothing in this module writes any `Order` column except
 * `refundedPaise`, `status` and `updatedAt`.
 *
 * All money is `Int` paise. The one division below (`allocateAcrossTickets`) is exact integer
 * arithmetic in `BigInt` and says why.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Tunables
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The refund transaction's budget. The body is a locked read, a handful of small reads, one
 * claim statement and two single-row writes — tens of milliseconds. It is set well above that
 * only so a `releaseSoldSeats()` contended behind a concurrent `takeHold()` on the same tier is
 * not aborted mid-refund. Deliberately no larger than `checkout.ts`'s `PAY_TX_OPTIONS`: a refund
 * must never become a longer pole than a payment.
 */
const REFUND_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

/**
 * How many `PENDING` refunds one `cron/drain-refunds` invocation should pick up. Bounds the run
 * at `DRAIN_BATCH_LIMIT` Razorpay round trips inside a Vercel function's wall clock. Oldest
 * first (the `Refund(status, createdAt)` index from migration 0002), so a backlog drains across
 * invocations rather than the same rows winning every time.
 */
export const DRAIN_BATCH_LIMIT = 50;

/**
 * Prefix for the `requestKey` this module generates for a refund row that has none — the
 * `escalateUnfulfillablePayment()` backlog, written before the column existed.
 *
 * Derived from the refund id, so it is **deterministic**: two concurrent drains of the same
 * backlog row compute the same key, send the same `Idempotency-Key` to Razorpay, and Razorpay
 * returns the same refund instead of moving the money twice. A random key would defeat exactly
 * the property the header exists for. Callers must not supply a key with this prefix.
 */
export const AUTO_REQUEST_KEY_PREFIX = "auto:";

/** The deterministic `Idempotency-Key` for a refund row that carries none. */
export function autoRequestKeyFor(refundId: string): string {
  return `${AUTO_REQUEST_KEY_PREFIX}${refundId}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Types — request
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What to refund. Shared by `quoteRefund()` and `voidAndQueueRefund()` so the number an
 * organizer is shown and the number that is written are produced by the same code path.
 */
export type RefundRequest = {
  /**
   * Tenant scope, from `requireRole()`'s session. **Never a client-supplied org id** — it is a
   * required field rather than an optional filter so a caller cannot forget it and read across
   * tenants. Every query below carries it.
   */
  orgId: string;
  orderId: string;
  /**
   * Tickets to void.
   *
   *   - `undefined` — every ticket on the order that *can* be voided. The "full refund" button.
   *     Checked-in and already-refunded tickets are excluded, so this can legitimately produce a
   *     partial refund; see `RefundQuote.resultingOrderStatus`.
   *   - a list      — exactly those, minus whatever is not voidable (reported in `skipped`).
   *   - `[]`        — a **money-only** refund. Nothing is voided, the tickets stay valid, and
   *     `amountPaise` is required. This is BLUEPRINT §4.4's goodwill shape, and the only way to
   *     compensate someone holding a checked-in ticket: `releaseSoldSeats()` refuses to void
   *     those (RESOLVED decision 2) and this path never reaches it.
   */
  ticketIds?: string[];
  /**
   * Buyer money to return, in paise. **Only accepted for a money-only refund** (`ticketIds: []`),
   * where there is nothing to derive it from.
   *
   * When tickets are named the amount is *derived* from them and a supplied amount is refused
   * (`AMOUNT_NOT_ALLOWED`) rather than trusted — the whole point of `voidAndQueueRefund()`
   * recomputing inside its transaction is that the money and the seats cannot disagree.
   */
  amountPaise?: number;
};

export type VoidAndQueueRefundInput = RefundRequest & {
  /**
   * Idempotency key. **Required**, because it is the only guard on the money-only path — that
   * path voids no ticket, so the one-shot `ISSUED → REFUNDED` latch that protects a ticket-based
   * refund does not exist for it, and a double-clicked dashboard button would otherwise queue
   * two goodwill refunds.
   *
   * `Refund.requestKey` is `@unique`, so the second insert is a P2002 and this function reports
   * `alreadyQueued: true` with the winning row. It is also sent to Razorpay as `Idempotency-Key`
   * by `processRefund()`, which is what makes a network-timeout retry safe at the gateway.
   *
   * Callers should make it derivable from the request, not random — e.g.
   * `refund:{orderId}:{sortedTicketIds}` or `goodwill:{orderId}:{clientNonce}`.
   */
  requestKey: string;
  /** Free text stored on the row and surfaced in the dashboard. Not sent to the buyer. */
  reason?: string | null;
  /** `Admin.id` of whoever initiated it. Null for a cron or script. */
  initiatedByAdminId?: string | null;
  /**
   * Explicit acknowledgement that this order's money was settled **outside** Razorpay and the
   * refund will have to be paid back by hand.
   *
   * Without it, a refund on such an order is refused with `GATEWAY_UNREFUNDABLE` rather than
   * voiding tickets against a gateway call that is guaranteed to 404. With it, the void and the
   * ledger update proceed exactly as normal and the refund row is settled as an offline
   * liability instead of being handed to Razorpay — see `processRefund()`.
   *
   * Deliberately a caller decision, not an automatic downgrade: "return this person's money by
   * hand" is a commitment a human has to make, and silently making it for them is how the
   * original failure went unnoticed.
   */
  acknowledgeOfflineRefund?: boolean;
};

// ─────────────────────────────────────────────────────────────────────────────
// Types — quote
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Why a requested ticket would not be voided. `VoidSkipReason` verbatim from `inventory.ts`
 * (`CHECKED_IN` / `ALREADY_VOIDED` / `NOT_FOUND` / `UNRESOLVED`) plus one this module owns:
 *
 * - `WRONG_ORDER` — the ticket exists but belongs to a different order. Never trust a
 *   client-supplied ticket id list to belong to the order it names; this is where that check
 *   lives, so a route cannot forget it.
 */
export type RefundSkipReason = VoidSkipReason | "WRONG_ORDER";

/**
 * One skipped ticket, with enough context for the caller to write a sentence.
 *
 * The point of carrying `checkedInAt`, `code` and `attendeeName` rather than a bare count is the
 * difference between "3 tickets were skipped" and "2 were already refunded, and EF-8KQ2M4-03
 * (Priya) was scanned at 19:42" — the second tells an organizer what to actually do next.
 */
export type RefundTicketSkip = {
  ticketId: string;
  reason: RefundSkipReason;
  /** Set when `reason === "CHECKED_IN"`. */
  checkedInAt: Date | null;
  /** `Ticket.code`, e.g. `EF-8KQ2M4-03`. Null when the ticket was not found / not ours. */
  code: string | null;
  attendeeName: string | null;
};

/** One ticket's share of the buyer's money, for the UI's line-item breakdown. */
export type RefundLine = {
  ticketId: string;
  code: string;
  attendeeName: string;
  ticketTypeId: string;
  tierName: string;
  /** Face value snapshotted on `OrderItem` at checkout. Never re-read from the tier. */
  unitPricePaise: number;
  /** This ticket's exact share of the order's post-discount, pre-fee money. */
  allocatedPaise: number;
};

/** Fee accounting for one order. Derived at read time; none of it is stored on `Order`. */
export type RefundFeeBreakdown = {
  /** `Order.platformFeePaise` — the immutable historical snapshot. Never rewritten. */
  chargedPaise: number;
  /** Who the fee was charged to at order time. */
  bearer: FeeBearer;
  /** `SUM(Refund.feePortionPaise)` over refunds that already exist on this order. */
  alreadyReturnedPaise: number;
  /** What *this* refund would return. Identical to `RefundQuote.feePortionPaise`. */
  returningPaise: number;
  /** `charged - alreadyReturned - returning`, floored at 0. The fee the platform keeps. */
  retainedAfterPaise: number;
};

export type RefundQuote = {
  orderId: string;
  orgId: string;
  eventId: string;
  reference: string;
  orderStatus: OrderStatus;

  /** Buyer money on the order. The ceiling `refundedPaise` may never cross. */
  totalPaise: number;
  /** Cumulative across every existing refund row on this order, including `FAILED` ones. */
  refundedPaise: number;
  /** `totalPaise - refundedPaise`. */
  remainingPaise: number;

  /**
   * What this refund moves back to the buyer. `feePortionPaise` is **inside** this number.
   * Bounded by `remainingPaise`.
   */
  amountPaise: number;
  /** The platform-fee component of `amountPaise`. Never added on top of it. */
  feePortionPaise: number;
  /** `amountPaise - feePortionPaise`. The ticket-face-value component. */
  ticketPortionPaise: number;
  /**
   * Non-zero when the derived amount had to be clamped down to `remainingPaise` — only
   * reachable when an earlier money-only refund consumed balance that the ticket allocation
   * still accounts for. Surfaced rather than hidden so the difference is explainable.
   */
  clampedPaise: number;

  /** Tickets this refund would void, ascending. Empty for a money-only refund. */
  ticketIds: string[];
  /** Everything requested (or, for a full refund, everything on the order) that it would not. */
  skipped: RefundTicketSkip[];
  /** Per-ticket allocation for `ticketIds`. Sums to `ticketPortionPaise` when not clamped. */
  lines: RefundLine[];

  /** True when nothing would be voided — the money-only / goodwill shape. */
  moneyOnly: boolean;
  /** Order status this refund would produce, computed from `refundedPaise + amountPaise`. */
  resultingOrderStatus: OrderStatus;
  /** True when `resultingOrderStatus === "REFUNDED"`. */
  isFullRefund: boolean;

  fee: RefundFeeBreakdown;
};

export type RefundQuoteFailureReason =
  /** No such order, or it belongs to another org. Deliberately indistinguishable. */
  | "ORDER_NOT_FOUND"
  /** Only `PAID` and `PARTIALLY_REFUNDED` orders can be refunded. */
  | "ORDER_NOT_REFUNDABLE"
  /** The order is already fully refunded — `remainingPaise` is 0. */
  | "NOTHING_REMAINING"
  /** Tickets were requested and not one of them can be voided. `skipped` says why for each. */
  | "NO_ELIGIBLE_TICKETS"
  /** A money-only refund with no `amountPaise`. */
  | "AMOUNT_REQUIRED"
  /** `amountPaise` supplied alongside a non-empty ticket list. Derived, never trusted. */
  | "AMOUNT_NOT_ALLOWED"
  /** `amountPaise` is not a positive whole number of paise. */
  | "AMOUNT_INVALID"
  /** `amountPaise` is more than the order has left to give. */
  | "AMOUNT_EXCEEDS_REMAINING"
  /** More ticket ids than one `releaseSoldSeats()` statement will take. Chunk the refund. */
  | "TOO_MANY_TICKETS";

export type QuoteRefundResult =
  | { ok: true; quote: RefundQuote }
  | {
      ok: false;
      reason: RefundQuoteFailureReason;
      message: string;
      /** Populated for `NO_ELIGIBLE_TICKETS`, so the refusal still names each ticket. */
      skipped?: RefundTicketSkip[];
    };

// ─────────────────────────────────────────────────────────────────────────────
// Types — queue and process
// ─────────────────────────────────────────────────────────────────────────────

export type QueuedRefund = {
  id: string;
  orgId: string;
  orderId: string;
  amountPaise: number;
  feePortionPaise: number;
  /** Exactly the tickets that were voided — not the requested list. See `voidAndQueueRefund()`. */
  ticketIds: string[];
  status: RefundStatus;
  requestKey: string | null;
  razorpayRefundId: string | null;
  reason: string | null;
  createdAt: Date;
};

export type VoidAndQueueFailureReason =
  | RefundQuoteFailureReason
  /** `requestKey` missing or blank. */
  | "REQUEST_KEY_REQUIRED"
  /**
   * The conditional increment matched no row: the order changed status, or this amount would
   * push `refundedPaise` past `totalPaise`. A concurrent refund won the race.
   */
  | "ORDER_CHANGED"
  /**
   * Tickets were requested, the quote said they were voidable, and by the time the claim ran a
   * concurrent caller had taken all of them. Nothing was voided, so nothing is queued.
   */
  | "NOTHING_VOIDED"
  /**
   * The order was settled outside Razorpay (a `manual_…` payment reference), so the gateway
   * cannot return the money — but voiding the tickets would succeed. Refused unless the caller
   * passes `acknowledgeOfflineRefund`, because the failure it prevents is silent and one-sided:
   * the attendee loses the ticket and keeps waiting for a refund that no job will ever issue.
   */
  | "GATEWAY_UNREFUNDABLE";

export type VoidAndQueueRefundResult =
  | {
      ok: true;
      refund: QueuedRefund;
      /**
       * True when a refund with this `requestKey` already existed and **nothing was written**.
       * The row returned is the original. A double-clicked button lands here.
       */
      alreadyQueued: boolean;
      /** The authoritative quote, computed inside the transaction under the order lock. */
      quote: RefundQuote | null;
      /** `releaseSoldSeats()`'s verbatim result. Null for a money-only refund. */
      voided: ReleaseSoldSeatsResult | null;
      /** `Order.refundedPaise` and `Order.status` after the increment. */
      order: { refundedPaise: number; status: OrderStatus } | null;
    }
  | {
      ok: false;
      reason: VoidAndQueueFailureReason;
      message: string;
      skipped?: RefundTicketSkip[];
    };

export type ProcessRefundOutcome =
  /** No such refund row. */
  | "NOT_FOUND"
  /** Razorpay accepted the request. Still `PENDING` — the money moves later. */
  | "ISSUED"
  /** A `razorpayRefundId` was already recorded; the gateway was not called again. */
  | "ALREADY_ISSUED"
  /** Terminal, money confirmed: a ₹0 refund, or Razorpay settled it instantly. */
  | "PROCESSED"
  /** Status was already `PROCESSED` or `FAILED`. Nothing happened. */
  | "ALREADY_SETTLED"
  /** Not sent — gateway unconfigured or a transient failure. Stays `PENDING`; retry later. */
  | "DEFERRED"
  /** Terminal failure. Status flipped to `FAILED`; a human has to look at it. */
  | "FAILED";

export type ProcessRefundResult = {
  refundId: string;
  outcome: ProcessRefundOutcome;
  /** The row's status after this call. Null only for `NOT_FOUND`. */
  status: RefundStatus | null;
  razorpayRefundId: string | null;
  /** The key actually sent as `Idempotency-Key`, including one generated for a backlog row. */
  requestKey: string | null;
  /** True when the drain cron should come back to this row. False for every terminal outcome. */
  retryable: boolean;
  message: string;
};

export type SettleRefundInput = {
  /** From `payload.refund.entity.id`. `Refund.razorpayRefundId` is `@unique`. */
  razorpayRefundId: string;
  outcome: "PROCESSED" | "FAILED";
  /** Gateway-supplied failure description, stored on `Refund.error`. */
  error?: string | null;
  now?: Date;
};

export type SettleRefundResult = {
  /** False when no refund row carries that gateway id. */
  found: boolean;
  /** False on a replayed webhook — the row was already settled and nothing changed. */
  changed: boolean;
  refundId: string | null;
  orderId: string | null;
  orgId: string | null;
  status: RefundStatus | null;
};

export type OrderRefundSummary = {
  orderId: string;
  totalPaise: number;
  /** `Order.refundedPaise`. */
  refundedPaise: number;
  remainingPaise: number;
  fee: Omit<RefundFeeBreakdown, "returningPaise"> & { returningPaise: 0 };
  refunds: QueuedRefund[];
};

// ─────────────────────────────────────────────────────────────────────────────
// Messages
// ─────────────────────────────────────────────────────────────────────────────

const FAILURE_MESSAGES: Record<VoidAndQueueFailureReason, string> = {
  ORDER_NOT_FOUND: "Order not found",
  ORDER_NOT_REFUNDABLE: "Only a paid order can be refunded",
  NOTHING_REMAINING: "This order has already been refunded in full",
  NO_ELIGIBLE_TICKETS: "None of those tickets can be refunded",
  AMOUNT_REQUIRED: "A goodwill refund needs an amount",
  AMOUNT_NOT_ALLOWED:
    "The amount for a ticket refund is calculated from the tickets and cannot be set directly",
  AMOUNT_INVALID: "A refund amount must be a whole number of paise greater than zero",
  AMOUNT_EXCEEDS_REMAINING: "That is more than this order has left to refund",
  TOO_MANY_TICKETS: `A single refund can cover at most ${VOID_BATCH_LIMIT} tickets`,
  REQUEST_KEY_REQUIRED: "A refund needs an idempotency key",
  ORDER_CHANGED: "This order changed while the refund was being written; nothing was refunded",
  NOTHING_VOIDED: "Those tickets were refunded by someone else a moment ago",
  GATEWAY_UNREFUNDABLE:
    "This order was settled outside Razorpay, so the gateway cannot return the money. " +
    "Refunding here will void the tickets and free the seats, but someone must pay the buyer " +
    "back by hand. Confirm to continue.",
};

/**
 * `GATEWAY_UNREFUNDABLE` for a `RAZORPAY_CONNECT` order. Same refusal, same acknowledgement, a
 * different instruction: the money sits in the organizer's OWN Razorpay account, so the way to
 * return it is their Razorpay dashboard, not a bank transfer to a UPI address.
 */
const CONNECTED_UNREFUNDABLE_MESSAGE =
  "This order was paid into a Razorpay account that is not connected to EventsForge any more " +
  "(disconnected, or a different account is connected now), so it cannot send this refund. " +
  "Refunding here will void the tickets and free the seats; refund the payment from your " +
  "Razorpay dashboard, then mark this refund settled. Confirm to continue.";

/** The terminal offline-liability text `processRefund()` writes on a connected refund it cannot send. */
const CONNECTED_OFFLINE_MESSAGE =
  "Paid into a Razorpay account that is not connected to EventsForge any more — EventsForge " +
  "cannot return this money. Refund it from your Razorpay dashboard, then mark this refund settled.";

/**
 * Marks a `Refund.error` written after a connected refund was SENT and no clear answer came back
 * (a timeout, a reset, a 5xx). Razorpay may have created the refund anyway; the request carried
 * `notes.refundId`, which is how the organizer can find it.
 */
const CONNECTED_ATTEMPT_UNKNOWN_MARKER = "[sent to Razorpay, outcome unknown]";

/**
 * The offline-liability text when an earlier attempt may already have moved the money. Paying by
 * hand without looking first is how a buyer gets refunded twice.
 */
function connectedOfflineAfterAttemptMessage(refundId: string): string {
  return (
    "An earlier attempt to send this refund through Razorpay got no clear answer, so it may " +
    "already have gone through. Before refunding by hand, check your Razorpay dashboard for a " +
    `refund carrying the note refundId=${refundId}; if there is one, mark this refund settled ` +
    "with its id instead of paying again. " +
    CONNECTED_OFFLINE_MESSAGE
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Which rail returns the money — PLAN-RAZORPAY-CONNECT.md, trap 2
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Who can actually execute a refund on this order, decided by the RAIL FIRST.
 *
 *   - `PLATFORM`   `GATEWAY` with a real `pay_` id: IntelliForge's key pair, `createRazorpayRefund()`.
 *   - `CONNECTED`  `RAZORPAY_CONNECT` with a real `pay_` id AND a live connection to the very
 *                  account that holds the payment: the host's token, `createConnectedRefund()`.
 *   - `OFFLINE`    everything else: a human returns the money (offline liability).
 *
 * Why the rail and not the id: a connected payment id also starts with `pay_`, so the old
 * `isGatewayRefundable()`-only test sent it to the PLATFORM keys, which answer "no such payment".
 * And why the account: a host may disconnect and connect a different Razorpay account, and the
 * new account's token cannot refund a payment the old one holds.
 *
 * `liveAccountId` is the account of the organization's LIVE connection, or null. Pure, so the
 * dashboard and both call sites below can share one answer.
 */
export type RefundExecutor = "PLATFORM" | "CONNECTED" | "OFFLINE";

export function refundExecutorFor(
  order: {
    paymentModeSnapshot: PaymentMode;
    razorpayPaymentId: string | null;
    razorpayAccountId: string | null;
  },
  liveAccountId: string | null
): RefundExecutor {
  if (!isGatewayRefundable(order.razorpayPaymentId)) return "OFFLINE";
  switch (order.paymentModeSnapshot) {
    case "GATEWAY":
      return "PLATFORM";
    case "RAZORPAY_CONNECT":
      return liveAccountId !== null && order.razorpayAccountId === liveAccountId
        ? "CONNECTED"
        : "OFFLINE";
    case "UPI_VPA":
      // The buyer paid the organizer's VPA; no gateway ever held this money, whatever id it carries.
      return "OFFLINE";
  }
}

/** The account of the org's live Razorpay connection, or null. A cheap read; never refreshes. */
async function liveConnectedAccountId(orgId: string): Promise<string | null> {
  const status = await getConnectionStatus(orgId);
  return status?.connected ? status.accountId : null;
}

/**
 * `RefundStatus` literals for the raw statements below.
 *
 * `Prisma.raw` over hardcoded strings behind a `Record<RefundStatus, …>` — never over anything
 * a caller can supply, and exhaustive by construction, so a new enum member is a type error
 * rather than a missing branch. This is the same device `inventory.ts`'s `claimAndReleaseSql()`
 * uses and for the same reason: a **bound** parameter arrives as `text` and Postgres refuses
 * `text` where `"RefundStatus"` is expected, so `${status}::"RefundStatus"` does not work.
 */
const REFUND_STATUS_SQL: Record<RefundStatus, Prisma.Sql> = {
  PENDING: Prisma.raw(`'PENDING'::"RefundStatus"`),
  PROCESSED: Prisma.raw(`'PROCESSED'::"RefundStatus"`),
  FAILED: Prisma.raw(`'FAILED'::"RefundStatus"`),
};

/** Thrown inside the refund transaction to force a rollback. Never escapes this module. */
class RefundRollback extends Error {
  constructor(
    readonly reason: VoidAndQueueFailureReason,
    readonly skipped?: RefundTicketSkip[],
    /** Overrides `FAILURE_MESSAGES[reason]` when one reason needs rail-specific wording. */
    readonly overrideMessage?: string
  ) {
    super(reason);
    this.name = "RefundRollback";
  }
}

function fail(
  reason: VoidAndQueueFailureReason,
  skipped?: RefundTicketSkip[],
  overrideMessage?: string
): { ok: false; reason: VoidAndQueueFailureReason; message: string; skipped?: RefundTicketSkip[] } {
  return {
    ok: false,
    reason,
    message: overrideMessage ?? FAILURE_MESSAGES[reason],
    ...(skipped && skipped.length > 0 ? { skipped } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Snapshot — everything one refund decision needs, read once
// ─────────────────────────────────────────────────────────────────────────────

type OrderRow = {
  id: string;
  orgId: string;
  eventId: string;
  reference: string;
  status: OrderStatus;
  totalPaise: number;
  refundedPaise: number;
  platformFeePaise: number;
  /** GST on the platform fee. Travels with the fee: inside the total under BUYER, returned with it. */
  feeGstPaise: number;
  feeBearerSnapshot: FeeBearer;
  razorpayPaymentId: string | null;
  /** The rail. Decides which credentials, if any, can return the money. */
  paymentModeSnapshot: PaymentMode;
  /** `RAZORPAY_CONNECT` only: the host account that holds the payment. */
  razorpayAccountId: string | null;
};

type TicketRow = {
  id: string;
  ticketTypeId: string;
  status: string;
  checkedInAt: Date | null;
  code: string;
  attendeeName: string;
};

type OrderSnapshot = {
  order: OrderRow;
  /** Every ticket on the order, ascending by id — the canonical allocation order. */
  tickets: TicketRow[];
  /** `ticketTypeId → { unitPricePaise, tierName }`, snapshotted at checkout. */
  tiers: Map<string, { unitPricePaise: number; tierName: string }>;
  /** `SUM(Refund.feePortionPaise)` over every existing refund on the order. */
  feeAlreadyReturnedPaise: number;
};

const ORDER_COLUMNS = Prisma.sql`
  "id", "orgId", "eventId", "reference", "status", "totalPaise", "refundedPaise",
  "platformFeePaise", "feeGstPaise", "feeBearerSnapshot", "razorpayPaymentId",
  "paymentModeSnapshot", "razorpayAccountId"
`;

/**
 * Read everything a refund decision needs, in four cheap queries.
 *
 * `lock` is set only by `voidAndQueueRefund()`. `SELECT … FOR UPDATE` serializes concurrent
 * refunds **of the same order** — see fact 3 in the module header for why the fee decision
 * cannot be expressed as a predicate on one row, and note that it is not a guard on
 * `refundedPaise` (that stays a conditional UPDATE). `quoteRefund()` never locks: it writes
 * nothing, so a slightly stale quote is a slightly stale screen, and the authoritative quote is
 * recomputed under the lock before anything is written.
 */
async function loadSnapshot(
  db: InventoryTx,
  orderId: string,
  orgId: string,
  lock: boolean
): Promise<OrderSnapshot | null> {
  const rows = await db.$queryRaw<OrderRow[]>(
    lock
      ? Prisma.sql`SELECT ${ORDER_COLUMNS} FROM "Order"
                   WHERE "id" = ${orderId} AND "orgId" = ${orgId} FOR UPDATE`
      : Prisma.sql`SELECT ${ORDER_COLUMNS} FROM "Order"
                   WHERE "id" = ${orderId} AND "orgId" = ${orgId}`
  );
  const order = rows[0];
  if (!order) return null;

  const [items, tickets, feeAgg] = await Promise.all([
    db.orderItem.findMany({
      where: { orderId },
      select: { ticketTypeId: true, unitPricePaise: true, tierNameSnapshot: true },
    }),
    // Ascending by id: the canonical order the allocation below depends on, and the same order
    // `releaseSoldSeats()` normalizes its ids into.
    db.ticket.findMany({
      where: { orderId },
      select: {
        id: true,
        ticketTypeId: true,
        status: true,
        checkedInAt: true,
        code: true,
        attendeeName: true,
      },
      orderBy: { id: "asc" },
    }),
    db.refund.aggregate({ where: { orderId }, _sum: { feePortionPaise: true } }),
  ]);

  const tiers = new Map<string, { unitPricePaise: number; tierName: string }>();
  for (const item of items) {
    tiers.set(item.ticketTypeId, {
      unitPricePaise: item.unitPricePaise,
      tierName: item.tierNameSnapshot,
    });
  }

  return {
    order,
    tickets: tickets as TicketRow[],
    tiers,
    // Deliberately *every* refund row, including FAILED ones: `Order.refundedPaise` is never
    // decremented when a gateway call fails (the tickets stay void and the money stays owed),
    // so the fee ledger has to be summed over exactly the same set or the two drift apart.
    feeAlreadyReturnedPaise: feeAgg._sum.feePortionPaise ?? 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Allocation — one ticket's share of the buyer's money
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Split `basePaise` across every ticket on the order, exactly, in proportion to the tier price
 * snapshotted on `OrderItem`.
 *
 * ── Why cumulative, and not `round(share)` per ticket ─────────────────────────
 *
 * Rounding each ticket independently leaves a remainder: three tickets sharing 1000 paise get
 * 333 each and 1 paisa vanishes. On a *full* refund that 1 paisa is the difference between
 * `refundedPaise === totalPaise` (→ `REFUNDED`) and one paisa short (→ `PARTIALLY_REFUNDED`
 * for ever, on an order nobody can finish refunding).
 *
 * So each ticket gets the *difference between two cumulative floors*:
 * `floor(prefix_i × base / weight) - floor(prefix_{i-1} × base / weight)`. The sum telescopes to
 * `floor(weight × base / weight) = base` exactly, every allocation is a non-negative integer,
 * and — because the ordering is canonical (ascending ticket id) — any subset's sum is stable
 * across calls. That last property is what makes two successive partial refunds add up to the
 * total: the second refund's tickets are exactly the complement of the first's, so their
 * allocations are exactly the complement of `refundedPaise`.
 *
 * The multiply is done in `BigInt`. `prefix` and `base` are each bounded by the 100,000,000-paise
 * order cap, so the product reaches 1e16 — past `Number.MAX_SAFE_INTEGER` (~9.007e15), where
 * `Math.floor` of a float quotient would silently stop being exact. `BigInt` division truncates
 * toward zero and both operands are non-negative, so it *is* `floor`. The quotient is bounded by
 * `base`, so converting it back to `Number` is lossless.
 */
function allocateAcrossTickets(
  tickets: readonly TicketRow[],
  tiers: OrderSnapshot["tiers"],
  basePaise: number
): Map<string, number> {
  const allocation = new Map<string, number>();
  if (tickets.length === 0 || basePaise <= 0) {
    for (const t of tickets) allocation.set(t.id, 0);
    return allocation;
  }

  const weightOf = (t: TicketRow) => tiers.get(t.ticketTypeId)?.unitPricePaise ?? 0;
  let totalWeight = 0;
  for (const t of tickets) totalWeight += weightOf(t);

  // Every ticket on the order is on a free tier, yet the order carries money — only reachable
  // if `OrderItem` and `Ticket` have drifted apart. Split evenly rather than dropping the money
  // on the floor; the alternative is a refund that silently returns nothing.
  const useEvenSplit = totalWeight === 0;
  const denominator = BigInt(useEvenSplit ? tickets.length : totalWeight);
  const base = BigInt(basePaise);

  // `BigInt(0)` rather than the `0n` literal: `tsconfig.json` targets ES2017, which bars BigInt
  // literals. The constructor is identical at runtime and `lib` includes `esnext`.
  let prefix = BigInt(0);
  let previous = BigInt(0);
  for (const ticket of tickets) {
    prefix += BigInt(useEvenSplit ? 1 : weightOf(ticket));
    const cumulative = (prefix * base) / denominator;
    allocation.set(ticket.id, Number(cumulative - previous));
    previous = cumulative;
  }
  return allocation;
}

// ─────────────────────────────────────────────────────────────────────────────
// The quote — pure, over a snapshot
// ─────────────────────────────────────────────────────────────────────────────

function skipFor(
  ticketId: string,
  reason: RefundSkipReason,
  ticket?: TicketRow
): RefundTicketSkip {
  return {
    ticketId,
    reason,
    checkedInAt: ticket?.checkedInAt ?? null,
    code: ticket?.code ?? null,
    attendeeName: ticket?.attendeeName ?? null,
  };
}

/**
 * The whole of the refund money rule, as one pure function over an already-read snapshot.
 *
 * Both entry points go through this, which is the point: the number an organizer is shown by
 * `quoteRefund()` and the number `voidAndQueueRefund()` writes are produced by the same code,
 * so they cannot disagree — and `voidAndQueueRefund()` recomputes it under the order lock rather
 * than trusting a quote the client round-tripped.
 */
function buildQuote(snapshot: OrderSnapshot, request: RefundRequest): QuoteRefundResult {
  const { order, tickets, tiers } = snapshot;

  if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
    return { ok: false, reason: "ORDER_NOT_REFUNDABLE", message: msg("ORDER_NOT_REFUNDABLE") };
  }

  const remainingPaise = Math.max(0, order.totalPaise - order.refundedPaise);

  // ── Which tickets ──────────────────────────────────────────────────────────
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const voidable = (t: TicketRow) => t.status === "ISSUED" && t.checkedInAt === null;

  const requestedIds = request.ticketIds;
  const moneyOnly = Array.isArray(requestedIds) && requestedIds.length === 0;

  let eligible: TicketRow[] = [];
  const skipped: RefundTicketSkip[] = [];

  if (requestedIds === undefined) {
    // Full refund: everything that can still be voided. Checked-in and already-refunded tickets
    // are reported, not silently dropped — an organizer clicking "refund everything" on an order
    // where somebody already walked in needs to be told that is what happened.
    for (const ticket of tickets) {
      if (voidable(ticket)) eligible.push(ticket);
      else {
        skipped.push(
          skipFor(
            ticket.id,
            ticket.status !== "ISSUED" ? "ALREADY_VOIDED" : "CHECKED_IN",
            ticket
          )
        );
      }
    }
  } else if (!moneyOnly) {
    const seen = new Set<string>();
    for (const id of requestedIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const ticket = byId.get(id);
      // The server-side re-check the plan requires: a ticket id that names a ticket on some
      // *other* order is refused here, so no route can forget to do it.
      if (!ticket) skipped.push(skipFor(id, "WRONG_ORDER"));
      else if (ticket.status !== "ISSUED") skipped.push(skipFor(id, "ALREADY_VOIDED", ticket));
      else if (ticket.checkedInAt !== null) skipped.push(skipFor(id, "CHECKED_IN", ticket));
      else eligible.push(ticket);
    }
    if (eligible.length === 0) {
      return {
        ok: false,
        reason: "NO_ELIGIBLE_TICKETS",
        message: msg("NO_ELIGIBLE_TICKETS"),
        skipped,
      };
    }
    if (eligible.length > VOID_BATCH_LIMIT) {
      return { ok: false, reason: "TOO_MANY_TICKETS", message: msg("TOO_MANY_TICKETS") };
    }
  }

  // Ascending, matching the allocation order and `releaseSoldSeats()`'s normalization.
  eligible = eligible.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const willVoid = eligible.length > 0;

  if (!willVoid && requestedIds === undefined) {
    // "Refund everything" on an order with no voidable ticket left. Say so with the per-ticket
    // reasons rather than a bare refusal — the organizer's next move is a goodwill refund.
    return {
      ok: false,
      reason: "NO_ELIGIBLE_TICKETS",
      message: msg("NO_ELIGIBLE_TICKETS"),
      skipped,
    };
  }

  if (remainingPaise <= 0 && order.totalPaise > 0) {
    return { ok: false, reason: "NOTHING_REMAINING", message: msg("NOTHING_REMAINING") };
  }

  // ── The money ──────────────────────────────────────────────────────────────
  //
  // The fee, when the buyer paid one, sits *inside* `totalPaise` (`computeOrderMoney`:
  // `total = net + platformFee` under BUYER bearing, `= net` under ORGANIZER). So the money
  // attributable to tickets is `totalPaise` minus whatever fee component is in it, and it is
  // derived from the stored columns — never recomputed from current `Organization` settings.
  //
  // "The fee" here is the platform fee **plus its GST** (2026-12-09): the GST was charged because
  // the fee was, so it comes back whenever the fee does, and `feePortionPaise` carries both. GST
  // on *tickets* is not part of it — it stays in `ticketBasePaise` and is allocated across the
  // tickets pro rata, so a refunded ticket returns its own share of the ticket GST.
  const platformChargePaise = Math.max(0, order.platformFeePaise) + Math.max(0, order.feeGstPaise);
  const feeInTotalPaise = order.feeBearerSnapshot === "BUYER" ? platformChargePaise : 0;
  const ticketBasePaise = Math.max(0, order.totalPaise - feeInTotalPaise);
  const allocation = allocateAcrossTickets(tickets, tiers, ticketBasePaise);

  // The platform fee comes back in full on any refund — but only once. `feeAlreadyReturned` is
  // the sum over the order's existing refunds, so the *first* refund returns the whole fee and
  // every later one returns nothing. Under ORGANIZER bearing the buyer never paid it, so there
  // is nothing to return to them and this is 0; see ASSUMPTIONS in the R2 handoff for the
  // settlement-side question that leaves open.
  const feeReturnablePaise = Math.max(
    0,
    feeInTotalPaise - Math.max(0, snapshot.feeAlreadyReturnedPaise)
  );

  let amountPaise: number;
  let clampedPaise = 0;
  let ticketAllocatedPaise = 0;

  if (moneyOnly) {
    const requested = request.amountPaise;
    if (requested === undefined || requested === null) {
      return { ok: false, reason: "AMOUNT_REQUIRED", message: msg("AMOUNT_REQUIRED") };
    }
    if (!Number.isInteger(requested) || requested <= 0) {
      return { ok: false, reason: "AMOUNT_INVALID", message: msg("AMOUNT_INVALID") };
    }
    if (requested > remainingPaise) {
      return {
        ok: false,
        reason: "AMOUNT_EXCEEDS_REMAINING",
        message: msg("AMOUNT_EXCEEDS_REMAINING"),
      };
    }
    amountPaise = requested;
  } else {
    if (request.amountPaise !== undefined && request.amountPaise !== null) {
      return { ok: false, reason: "AMOUNT_NOT_ALLOWED", message: msg("AMOUNT_NOT_ALLOWED") };
    }
    for (const ticket of eligible) ticketAllocatedPaise += allocation.get(ticket.id) ?? 0;
    const gross = ticketAllocatedPaise + feeReturnablePaise;
    amountPaise = Math.min(gross, remainingPaise);
    clampedPaise = gross - amountPaise;
  }

  // Clamped into `amountPaise` so `feePortionPaise` is always a component OF the money moved,
  // never an addition to it. The fee is preserved ahead of the ticket portion, because "the fee
  // always comes back" is the product rule and the ticket portion is the part that can be
  // legitimately short after an earlier goodwill refund ate into the balance.
  //
  // ── A money-only refund books against the fee first. DELIBERATE — do not "fix" it. ──────
  //
  // Product decision, 2026-08-04, taken with the consequence below on the table. A goodwill
  // refund voids no ticket, so the attendee still attends, and yet the first `feeReturnable`
  // paise of it are attributed to the platform fee rather than to the ticket portion.
  //
  // The consequence, stated plainly because settlement reconciliation depends on knowing it:
  // `organizerNetPaise()` is `total - platformFee - gatewayFee - refundedPaise`, so it already
  // charges the organizer the **whole** refund. Attributing part of that same refund to the fee
  // ledger counts it twice, and the three parties no longer sum to the order total:
  //
  //     order 102,000 (100,000 tickets + 2,000 fee), goodwill refund 1,500
  //       organizer 98,500 + platform 500 + buyer 1,500 = 100,500   <- 1,500 unaccounted
  //
  // At the limit a 2,000-paise goodwill gesture drives `retainedAfterPaise` to 0 while every
  // attendee still walks in. Anyone reconciling a settlement against these columns should expect
  // the shortfall to equal the fee portion of every money-only refund on the order, and should
  // not treat it as a bug in this function.
  //
  // `tests/unit/refunds.test.ts` deliberately pins only the invariants that ARE derivable from
  // the contract — `feePortion <= amount`, `SUM(feePortion) === platformFeePaise` at most once
  // per order, the buyer total is exact, and the order still reaches REFUNDED. It does not pin a
  // specific split for the money-only case, because that number is policy, not arithmetic.
  const feePortionPaise = Math.min(feeReturnablePaise, amountPaise);
  const ticketPortionPaise = amountPaise - feePortionPaise;

  const refundedAfter = order.refundedPaise + amountPaise;
  const resultingOrderStatus: OrderStatus =
    order.totalPaise <= 0
      ? order.status
      : refundedAfter >= order.totalPaise
        ? "REFUNDED"
        : refundedAfter > 0
          ? "PARTIALLY_REFUNDED"
          : order.status;

  const lines: RefundLine[] = eligible.map((ticket) => {
    const tier = tiers.get(ticket.ticketTypeId);
    return {
      ticketId: ticket.id,
      code: ticket.code,
      attendeeName: ticket.attendeeName,
      ticketTypeId: ticket.ticketTypeId,
      tierName: tier?.tierName ?? "",
      unitPricePaise: tier?.unitPricePaise ?? 0,
      allocatedPaise: allocation.get(ticket.id) ?? 0,
    };
  });

  return {
    ok: true,
    quote: {
      orderId: order.id,
      orgId: order.orgId,
      eventId: order.eventId,
      reference: order.reference,
      orderStatus: order.status,
      totalPaise: order.totalPaise,
      refundedPaise: order.refundedPaise,
      remainingPaise,
      amountPaise,
      feePortionPaise,
      ticketPortionPaise,
      clampedPaise,
      ticketIds: eligible.map((t) => t.id),
      skipped,
      lines,
      moneyOnly: !willVoid,
      resultingOrderStatus,
      isFullRefund: resultingOrderStatus === "REFUNDED",
      fee: {
        chargedPaise: platformChargePaise,
        bearer: order.feeBearerSnapshot,
        alreadyReturnedPaise: Math.max(0, snapshot.feeAlreadyReturnedPaise),
        returningPaise: feePortionPaise,
        retainedAfterPaise: Math.max(
          0,
          platformChargePaise -
            Math.max(0, snapshot.feeAlreadyReturnedPaise) -
            feePortionPaise
        ),
      },
    },
  };
}

function msg(reason: VoidAndQueueFailureReason): string {
  return FAILURE_MESSAGES[reason];
}

// ─────────────────────────────────────────────────────────────────────────────
// quoteRefund — eligibility and money math. Writes nothing.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What a refund *would* do: the amount, the fee component, the tickets it would void, the ones
 * it would not and why, and the order status it would produce.
 *
 * **Writes nothing and locks nothing.** It backs the dashboard's refund panel and the
 * `GET`-shaped half of the API, where a stale-by-milliseconds answer is a stale screen and
 * nothing more. It is deliberately *not* the authority: `voidAndQueueRefund()` re-runs the same
 * arithmetic inside its transaction, under the order lock, against rows it has just read — so a
 * quote a client round-trips can never become the number that is written.
 *
 * Never throws for an ordinary refusal; a route maps `reason` to 400/404/409.
 */
export async function quoteRefund(request: RefundRequest): Promise<QuoteRefundResult> {
  const snapshot = await loadSnapshot(prisma, request.orderId, request.orgId, false);
  if (!snapshot) {
    return { ok: false, reason: "ORDER_NOT_FOUND", message: msg("ORDER_NOT_FOUND") };
  }
  return buildQuote(snapshot, request);
}

// ─────────────────────────────────────────────────────────────────────────────
// voidAndQueueRefund — one transaction. Void the seats, owe the money.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Void the tickets and durably queue the money, atomically. **Calls no gateway.**
 *
 * ── The transaction, and why it is in this order ──────────────────────────────
 *
 *     1. SELECT … FOR UPDATE on "Order"   — serializes refunds of this order (header, fact 3)
 *     2. read items / tickets / fee sum   — cheap, no lock that matters
 *     3. buildQuote()                     — pure; no I/O inside the lock window
 *     4. releaseSoldSeats(ids, tx)        — ⚠ takes the TicketType row lock
 *     5. ONE conditional UPDATE on "Order" — amount + status together
 *     6. ONE insert of the PENDING Refund
 *
 * Steps 5 and 6 are the only things after the tier lock is taken, they are single-row writes by
 * primary key, and they cannot move earlier: the amount and the `ticketIds` that get persisted
 * are derived from what step 4 *actually claimed*, not from what was requested. Between step 4
 * and COMMIT there is no HTTP call, no email, no PDF, and no read that is not needed to write
 * those two rows.
 *
 * ── What gets persisted ───────────────────────────────────────────────────────
 *
 * `Refund.ticketIds` is `releaseSoldSeats()`'s `voidedTicketIds` — what happened — never the
 * requested list. They differ whenever a ticket was skipped, and a refund row that claims to
 * have voided a ticket somebody else voided is a lie the ledger never recovers from.
 *
 * `Refund.amountPaise` is recomputed from those ids, so a ticket that a concurrent scan or
 * refund took between the quote and the claim reduces the money too. If *every* requested ticket
 * is taken that way, the whole transaction rolls back with `NOTHING_VOIDED` rather than writing
 * a ₹0 refund row.
 *
 * ── Idempotency ───────────────────────────────────────────────────────────────
 *
 * `requestKey` is `@unique`, and that index is the guard — the `findUnique` before the
 * transaction is an optimisation for the ordinary double-click, not the guard, exactly as in
 * `markOrderPaid()`.
 *
 * Two concurrent calls with the same key lose in one of two ways, and both are answered with the
 * winning row rather than a refusal:
 *
 *   - **On the index.** The loser reaches the insert and takes a P2002. Its transaction rolls
 *     back, undoing its `refundedPaise` bump and its void.
 *   - **On the order lock.** More often the loser blocks at step 1, waits for the winner to
 *     commit, re-reads, and finds every one of its tickets already `REFUNDED` — which
 *     `buildQuote()` correctly calls `NO_ELIGIBLE_TICKETS`. True, and useless to somebody
 *     watching a spinner. The catch block re-checks the key before returning any refusal.
 *
 * n concurrent calls therefore produce exactly one `Refund` row, one void and one increment.
 *
 * Never throws for an ordinary refusal.
 */
export async function voidAndQueueRefund(
  input: VoidAndQueueRefundInput
): Promise<VoidAndQueueRefundResult> {
  const requestKey = input.requestKey?.trim();
  if (!requestKey) return fail("REQUEST_KEY_REQUIRED");

  // Fast path for the double-clicked button. An optimisation — the unique index is the guard.
  const existing = await findByRequestKey(requestKey, input.orgId);
  if (existing) {
    return { ok: true, refund: existing, alreadyQueued: true, quote: null, voided: null, order: null };
  }

  // The org's live Razorpay connection, read BEFORE the transaction: it is the one input to the
  // "can this money actually go back" decision that lives outside the order, and nothing that is
  // not needed belongs inside the lock window. A connection that changes between this read and
  // the drain is re-checked by `processRefund()`, which turns it into an offline liability.
  const liveAccountId = await liveConnectedAccountId(input.orgId);

  try {
    const queued = await prisma.$transaction(async (tx) => {
      // 1 + 2. Locked read. Everything the decision needs, before any lock that a buyer waits on.
      const snapshot = await loadSnapshot(tx, input.orderId, input.orgId, true);
      if (!snapshot) throw new RefundRollback("ORDER_NOT_FOUND");

      // 3. The authoritative quote — recomputed here, never taken from the caller.
      const quoted = buildQuote(snapshot, input);
      if (!quoted.ok) throw new RefundRollback(quoted.reason, quoted.skipped);
      const quote = quoted.quote;

      // 3a. ⚠ Can the gateway actually pay this back? Asked **before** the void, because the
      //     void is the irreversible half. `processRefund()` asks the same question later, but by
      //     then the ticket is already dead and the seat already returned — which is precisely
      //     the state a real attendee was left in: no ticket, no money, order reading REFUNDED.
      //
      //     A ₹0 refund is a bookkeeping row for a void on a free order and never touches the
      //     gateway, so it is exempt.
      //
      //     Decided by the RAIL first (`refundExecutorFor`): a connected order whose account is
      //     no longer the live one is exactly as unrefundable by us as a `manual_…` one, and is
      //     refused with the same acknowledgement but its own instruction.
      const offlineAtQueue =
        quote.amountPaise > 0 && refundExecutorFor(snapshot.order, liveAccountId) === "OFFLINE";
      if (offlineAtQueue && !input.acknowledgeOfflineRefund) {
        throw new RefundRollback(
          "GATEWAY_UNREFUNDABLE",
          undefined,
          snapshot.order.paymentModeSnapshot === "RAZORPAY_CONNECT" &&
            isGatewayRefundable(snapshot.order.razorpayPaymentId)
            ? CONNECTED_UNREFUNDABLE_MESSAGE
            : undefined
        );
      }

      // 4. ⚠ THE TIER LOCK. Nothing slow may follow this, and nothing at all may follow the
      //    two writes below. See `releaseSoldSeats`'s header.
      const voided =
        quote.ticketIds.length > 0 ? await releaseSoldSeats(quote.ticketIds, tx) : null;

      // What actually happened, which is not always what the quote predicted: a scan or a
      // concurrent refund can land between the read and the claim.
      const voidedIds = voided ? voided.voidedTicketIds : [];
      if (voided && voidedIds.length === 0) {
        throw new RefundRollback("NOTHING_VOIDED", mergeSkips(quote, voided, snapshot));
      }

      const settled = voided ? reprice(quote, voidedIds, snapshot) : quote;

      // A connected order acknowledged as offline is written TERMINAL, here, in the same
      // transaction — never PENDING for the drain to decide later. The organizer has just been
      // told to refund it from their Razorpay dashboard; a PENDING row would be sent
      // automatically the moment they reconnected that account, and the buyer would be refunded
      // twice. FAILED is exactly the state `processRefund()`'s own offline path produces, so
      // `recordOfflinePayout()` accepts it and `processRefund()` (PENDING only) never sends it.
      // Other offline rails (`manual_…`, UPI_VPA) are offline whatever happens later, so their
      // drain-time answer cannot change and they keep their existing shape.
      const connectedOffline =
        offlineAtQueue &&
        settled.amountPaise > 0 &&
        snapshot.order.paymentModeSnapshot === "RAZORPAY_CONNECT" &&
        isGatewayRefundable(snapshot.order.razorpayPaymentId);

      // 5. The conditional increment **and** the status transition, in one statement.
      //
      //    `WHERE "refundedPaise" + $amt <= "totalPaise"` is the guard that stops concurrent
      //    partial refunds summing past the total; `Order_refunded_check` (migration 0002) is
      //    the backstop behind it, not the guard. The status is computed from `refundedPaise`
      //    *after* the increment — inside the CASE, by Postgres, over the row version it just
      //    locked — never from the request. A ₹0-total order has no money to be partly returned,
      //    so its status is left alone rather than being flipped to REFUNDED by a `0 >= 0`.
      const bumped = await tx.$queryRaw<{ refundedPaise: number; status: OrderStatus }[]>(
        Prisma.sql`
          UPDATE "Order"
          SET "refundedPaise" = "refundedPaise" + ${settled.amountPaise},
              "status" = CASE
                WHEN "totalPaise" <= 0 THEN "status"
                WHEN "refundedPaise" + ${settled.amountPaise} >= "totalPaise"
                  THEN 'REFUNDED'::"OrderStatus"
                WHEN "refundedPaise" + ${settled.amountPaise} > 0
                  THEN 'PARTIALLY_REFUNDED'::"OrderStatus"
                ELSE "status"
              END,
              "updatedAt" = now()
          WHERE "id" = ${input.orderId}
            AND "orgId" = ${input.orgId}
            AND "status" IN ('PAID'::"OrderStatus", 'PARTIALLY_REFUNDED'::"OrderStatus")
            AND "refundedPaise" + ${settled.amountPaise} <= "totalPaise"
          RETURNING "refundedPaise", "status"
        `
      );
      if (bumped.length === 0) throw new RefundRollback("ORDER_CHANGED");

      // 6. The durable PENDING row. Everything after this is `processRefund()`'s job, after the
      //    commit, where a gateway failure costs a retry instead of a stalled tier.
      const created = await tx.refund.create({
        data: {
          orgId: snapshot.order.orgId,
          orderId: snapshot.order.id,
          amountPaise: settled.amountPaise,
          feePortionPaise: settled.feePortionPaise,
          // What happened, not what was asked for.
          ticketIds: voidedIds,
          reason: input.reason ?? null,
          initiatedByAdminId: input.initiatedByAdminId ?? null,
          requestKey,
          status: connectedOffline ? "FAILED" : "PENDING",
          ...(connectedOffline ? { error: CONNECTED_OFFLINE_MESSAGE } : {}),
        },
        select: REFUND_SELECT,
      });

      return {
        ok: true as const,
        refund: toQueuedRefund(created),
        alreadyQueued: false,
        quote: { ...settled, skipped: mergeSkips(settled, voided, snapshot) },
        voided,
        order: { refundedPaise: bumped[0].refundedPaise, status: bumped[0].status },
      };
    }, REFUND_TX_OPTIONS);
    // Committed. A void returns seats to sale, so the public page may be showing them as taken.
    // After the transaction, never inside the tier lock; never throws.
    if (queued.voided && queued.voided.voidedTicketIds.length > 0) {
      await revalidateEventPageForOrder(input.orderId, { seatsReturned: true });
    }
    return queued;
  } catch (err) {
    const rolledBack = err instanceof RefundRollback;
    if (!rolledBack && !isRequestKeyConflict(err)) throw err;

    // Either way the transaction rolled back, so this call wrote nothing at all — no void, no
    // increment, no row. If a refund now exists under this key, the request has already been
    // satisfied and *that* is the answer, not the refusal.
    //
    // This is the ordinary double-click, and it arrives by two different routes. A caller that
    // loses the `Refund.requestKey` unique index gets a P2002. A caller that loses the order
    // lock instead waits for the winner to commit, re-reads, finds every one of its tickets
    // already `REFUNDED` and refuses with `NO_ELIGIBLE_TICKETS` — technically true and useless
    // to a buyer staring at a spinner. The key says the two calls are the same logical refund,
    // so both are answered with the winning row.
    const winner = await findByRequestKey(requestKey, input.orgId);
    if (winner) {
      return {
        ok: true,
        refund: winner,
        alreadyQueued: true,
        quote: null,
        voided: null,
        order: null,
      };
    }

    if (rolledBack) return fail(err.reason, err.skipped, err.overrideMessage);
    throw err;
  }
}

/**
 * Re-derive the money from the tickets that were *actually* voided.
 *
 * Only ever narrows: `voidedIds` is a subset of the quote's ids. The fee component is unchanged
 * (it is owed once per order, not per ticket) but is re-clamped so it stays inside the smaller
 * amount, and the amount is re-clamped against the same `remainingPaise` the quote used — read
 * under the order lock, so no concurrent refund can have moved it since.
 */
function reprice(
  quote: RefundQuote,
  voidedIds: readonly string[],
  snapshot: OrderSnapshot
): RefundQuote {
  if (voidedIds.length === quote.ticketIds.length) return quote;

  const kept = new Set(voidedIds);
  const lines = quote.lines.filter((line) => kept.has(line.ticketId));
  const allocated = lines.reduce((sum, line) => sum + line.allocatedPaise, 0);

  // Reconstructed from the quote's fee breakdown rather than reusing its already-clamped
  // `feePortionPaise`, so a quote that was clamped does not narrow the fee a second time.
  const feeInTotal = quote.fee.bearer === "BUYER" ? Math.max(0, quote.fee.chargedPaise) : 0;
  const feeReturnable = Math.max(0, feeInTotal - quote.fee.alreadyReturnedPaise);
  const gross = allocated + feeReturnable;
  const amountPaise = Math.min(gross, quote.remainingPaise);
  const feePortionPaise = Math.min(feeReturnable, amountPaise);

  const refundedAfter = snapshot.order.refundedPaise + amountPaise;
  const resultingOrderStatus: OrderStatus =
    snapshot.order.totalPaise <= 0
      ? snapshot.order.status
      : refundedAfter >= snapshot.order.totalPaise
        ? "REFUNDED"
        : refundedAfter > 0
          ? "PARTIALLY_REFUNDED"
          : snapshot.order.status;

  return {
    ...quote,
    amountPaise,
    feePortionPaise,
    ticketPortionPaise: amountPaise - feePortionPaise,
    clampedPaise: gross - amountPaise,
    ticketIds: [...voidedIds],
    lines,
    resultingOrderStatus,
    isFullRefund: resultingOrderStatus === "REFUNDED",
    fee: {
      ...quote.fee,
      returningPaise: feePortionPaise,
      retainedAfterPaise: Math.max(
        0,
        quote.fee.chargedPaise - quote.fee.alreadyReturnedPaise - feePortionPaise
      ),
    },
  };
}

/**
 * `releaseSoldSeats()`'s per-id reasons, verbatim, merged over the quote's — the claim ran after
 * the quote's read, so where the two disagree the claim is right. Enriched with each ticket's
 * code, attendee and check-in time so a caller can say "2 already refunded, EF-8KQ2M4-03 was
 * scanned at 19:42" instead of returning a count.
 */
function mergeSkips(
  quote: RefundQuote,
  voided: ReleaseSoldSeatsResult | null,
  snapshot: OrderSnapshot
): RefundTicketSkip[] {
  const byId = new Map(snapshot.tickets.map((t) => [t.id, t]));
  const merged = new Map(quote.skipped.map((s) => [s.ticketId, s]));
  for (const skip of voided?.skipped ?? []) {
    merged.set(skip.ticketId, skipFor(skip.ticketId, skip.reason, byId.get(skip.ticketId)));
  }
  return [...merged.values()];
}

// ─────────────────────────────────────────────────────────────────────────────
// processRefund — the gateway call. Holds no lock.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Send a queued `PENDING` refund to Razorpay and record what came back.
 *
 * Called by `cron/drain-refunds` and by `POST /api/refunds/[id]/retry`. **Opens no transaction
 * and takes no inventory lock** — every write below is its own single-row statement, so a slow
 * or hung gateway call cannot block a buyer. That separation from `voidAndQueueRefund()` is the
 * whole reason this module has three functions.
 *
 * ── It does not decide that money has moved ───────────────────────────────────
 *
 * A Razorpay refund is asynchronous: the create call returns `status: "pending"` and the money
 * moves minutes to days later. So `ok: true` is recorded as `ISSUED` and the row **stays
 * PENDING**, carrying its `razorpayRefundId`; `PROCESSED` is set by the `refund.processed`
 * webhook through `settleRefund()`. The one exception is Razorpay answering `"processed"` in the
 * create response itself (rare instant refunds), which is the gateway stating the outcome rather
 * than this function inferring it.
 *
 * ── The escalation backlog ────────────────────────────────────────────────────
 *
 * `escalateUnfulfillablePayment()` in `checkout.ts` queues a full-value `PENDING` refund with no
 * `requestKey` — those rows predate the column, and draining them is a primary goal of this
 * track. They get `auto:{refundId}`, which is **deterministic**, so two concurrent drains send
 * the same `Idempotency-Key` and Razorpay returns one refund instead of moving money twice.
 * `Order.refundedPaise` is deliberately *not* bumped for them: their order never became `PAID`
 * (that is the condition that produced them) and no ticket was ever minted, so there is no
 * settlement aggregate for the increment to correct.
 *
 * ── Failure handling ──────────────────────────────────────────────────────────
 *
 * Never throws for an ordinary failure. `NOT_CONFIGURED` and a transient `REQUEST_FAILED` leave
 * the row `PENDING` with `retryable: true` — an unconfigured gateway must not turn a queued
 * refund into a `FAILED` one an operator has to un-fail. A missing payment reference or a
 * payment the gateway does not recognise is terminal: the row goes `FAILED` so it becomes
 * visible instead of looping. The cron owns the give-up-after-N policy on top of `retryable`;
 * see DEFERRED in the R2 handoff.
 */
export async function processRefund(
  refundId: string,
  options: { now?: Date } = {}
): Promise<ProcessRefundResult> {
  const now = options.now ?? new Date();

  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    select: {
      ...REFUND_SELECT,
      // Read for one decision: whether an earlier connected attempt may already have sent it.
      error: true,
      order: {
        select: {
          reference: true,
          razorpayPaymentId: true,
          paymentModeSnapshot: true,
          razorpayAccountId: true,
        },
      },
    },
  });

  if (!refund) {
    return {
      refundId,
      outcome: "NOT_FOUND",
      status: null,
      razorpayRefundId: null,
      requestKey: null,
      retryable: false,
      message: "Refund not found",
    };
  }

  const base = {
    refundId,
    status: refund.status,
    razorpayRefundId: refund.razorpayRefundId,
    requestKey: refund.requestKey,
  };

  if (refund.status !== "PENDING") {
    return {
      ...base,
      outcome: "ALREADY_SETTLED",
      retryable: false,
      message: `This refund is already ${refund.status.toLowerCase()}`,
    };
  }

  // Already at the gateway, waiting on `refund.processed`. Re-sending would be harmless thanks
  // to the idempotency key, but pointless, and it would burn the cron's batch on rows that are
  // simply not finished yet.
  if (refund.razorpayRefundId) {
    return {
      ...base,
      outcome: "ALREADY_ISSUED",
      retryable: false,
      message: "This refund is already with the gateway, awaiting confirmation",
    };
  }

  // A ₹0 refund skips Razorpay entirely, exactly as a ₹0 order skips it at checkout — the
  // gateway has no concept of a zero-amount refund and `createRazorpayRefund()` refuses one.
  // It is a bookkeeping row for a void on a free order; settle it and move on.
  if (refund.amountPaise <= 0) {
    const settled = await settleById(refund.id, "PROCESSED", null, now);
    return {
      ...base,
      outcome: "PROCESSED",
      status: settled?.status ?? refund.status,
      retryable: false,
      message: "Nothing to return to the gateway; recorded as processed",
    };
  }

  const paymentId = refund.order?.razorpayPaymentId ?? null;
  if (!paymentId) {
    const settled = await settleById(
      refund.id,
      "FAILED",
      "No gateway payment reference on the order; this refund has to be issued by hand",
      now
    );
    return {
      ...base,
      outcome: "FAILED",
      status: settled?.status ?? "FAILED",
      retryable: false,
      message: "This order carries no payment reference, so nothing can be refunded against it",
    };
  }

  // ── The rail decides, before the id does. PLAN-RAZORPAY-CONNECT.md, trap 2. ──────────────
  //
  // A connected payment id starts with `pay_` exactly like a platform one, so the prefix test
  // below would send it to `createRazorpayRefund()` with IntelliForge's keys — and Razorpay would
  // answer "no such payment", because the money is in the HOST's account. A connected order with
  // a real payment id therefore never reaches the platform path at all.
  if (refund.order?.paymentModeSnapshot === "RAZORPAY_CONNECT" && isGatewayRefundable(paymentId)) {
    return processConnectedRefund(
      {
        id: refund.id,
        orgId: refund.orgId,
        orderId: refund.orderId,
        amountPaise: refund.amountPaise,
        requestKey: refund.requestKey,
        orderReference: refund.order.reference,
        razorpayAccountId: refund.order.razorpayAccountId,
        priorError: refund.error,
      },
      paymentId,
      base,
      now
    );
  }

  // Settled outside Razorpay. Sending a `manual_…` id to `payments/{id}/refund` earns a
  // "Payment not found" and a `FAILED` row, which reads as "nothing happened, nothing is owed" —
  // the opposite of the truth, because the tickets are already void and the seats already back.
  // Recorded as a **liability** instead: terminal, not retryable, and saying what a human must do.
  //
  // `voidAndQueueRefund()` now refuses to create such a row without an explicit acknowledgement,
  // so reaching here means the organizer accepted that. The check is repeated because this
  // function is also reachable from the drain cron and the retry route, and the pre-existing
  // backlog contains rows written before that guard existed.
  //
  // `UPI_VPA` is offline by rail, whatever its reference looks like: that buyer paid the
  // organizer's VPA and no gateway ever held the money.
  if (refund.order?.paymentModeSnapshot === "UPI_VPA" || !isGatewayRefundable(paymentId)) {
    const message =
      "Settled outside Razorpay — the gateway cannot return this money. Pay the buyer back " +
      "through the channel that collected it, then mark this refund settled.";
    const settled = await settleById(refund.id, "FAILED", message, now);
    return {
      ...base,
      outcome: "FAILED",
      status: settled?.status ?? "FAILED",
      retryable: false,
      message,
    };
  }

  const requestKey = refund.requestKey ?? (await ensureRequestKey(refund.id));

  const issued = await createRazorpayRefund({
    paymentId,
    amountPaise: refund.amountPaise,
    requestKey,
    notes: {
      refundId: refund.id,
      orderId: refund.orderId,
      orderReference: refund.order?.reference ?? "",
    },
  });

  if (!issued.ok) {
    // Unconfigured is not a failure — the app boots and runs with Razorpay unset, and the plan's
    // gate is explicit that such a refund "stays PENDING and logs, it does not throw".
    if (issued.reason === "NOT_CONFIGURED") {
      await recordError(refund.id, "Razorpay is not configured; refund still queued", now);
      return {
        ...base,
        requestKey,
        outcome: "DEFERRED",
        retryable: true,
        message: "Razorpay is not configured; the refund stays queued",
      };
    }

    // The gateway does not know this payment. Retrying cannot fix that.
    if (issued.reason === "NOT_FOUND") {
      const settled = await settleById(refund.id, "FAILED", issued.message, now);
      return {
        ...base,
        requestKey,
        outcome: "FAILED",
        status: settled?.status ?? "FAILED",
        retryable: false,
        message: issued.message,
      };
    }

    await recordError(refund.id, issued.message, now);
    return {
      ...base,
      requestKey,
      outcome: "DEFERRED",
      retryable: true,
      message: issued.message,
    };
  }

  // Razorpay accepted it. Record the gateway id under the same one-shot claim shape as
  // everything else here, so a concurrent drain that raced us does not overwrite it.
  const gatewaySaysProcessed = issued.value.status === "processed";
  const stored = await attachGatewayRefund(
    refund.id,
    issued.value.id,
    gatewaySaysProcessed,
    now
  );

  return {
    ...base,
    requestKey,
    razorpayRefundId: stored?.razorpayRefundId ?? issued.value.id,
    status: stored?.status ?? refund.status,
    outcome: gatewaySaysProcessed ? "PROCESSED" : "ISSUED",
    retryable: false,
    message: gatewaySaysProcessed
      ? "Razorpay settled this refund immediately"
      : "Razorpay accepted the refund; awaiting the refund.processed webhook",
  };
}

/**
 * `processRefund()` on the `RAZORPAY_CONNECT` rail: the refund is created in the HOST's Razorpay
 * account with their OAuth token. **It never calls `createRazorpayRefund()`** — the platform key
 * pair cannot see this payment, and that is the whole of trap 2.
 *
 * Executed only when the organization's live connection is to the SAME account the payment was
 * taken in (`Order.razorpayAccountId`). Otherwise:
 *
 *   - no live connection (`NOT_CONNECTED`, `REFRESH_EXPIRED`) or a different account now →
 *     **terminal offline liability**: `FAILED`, not retryable, telling the organizer to refund it
 *     from their Razorpay dashboard and mark it settled. Same shape as a `manual_…` refund, and
 *     `recordOfflinePayout()` accepts it without a buyer VPA.
 *   - `NOT_CONFIGURED` / `REFRESH_FAILED` → `DEFERRED`, retryable. Those are about OUR side (an
 *     unset or rotated key, a network blip during refresh), and turning a refund into a manual job
 *     over a transient failure is the asymmetry the platform path already refuses
 *     ("an unconfigured gateway must not turn a queued refund into a FAILED one").
 *
 * `Refund.requestKey` is the `Idempotency-Key`, exactly as on the platform path, so a timed-out
 * retry cannot move the money twice. The result is recorded by the same one-shot
 * `attachGatewayRefund()`, and `settleRefund()` (driven by the partner webhook, scoped to the
 * account) is still the only thing that says the money arrived.
 */
async function processConnectedRefund(
  refund: {
    id: string;
    orgId: string;
    orderId: string;
    amountPaise: number;
    requestKey: string | null;
    orderReference: string;
    razorpayAccountId: string | null;
    /** `Refund.error` as it stood before this attempt. */
    priorError: string | null;
  },
  paymentId: string,
  base: Pick<ProcessRefundResult, "refundId" | "status" | "razorpayRefundId" | "requestKey">,
  now: Date
): Promise<ProcessRefundResult> {
  const offline = async (): Promise<ProcessRefundResult> => {
    // An earlier send that never got a clear answer may have created the refund at Razorpay.
    // Say so, and say how to find it, before telling anybody to pay by hand.
    const message = refund.priorError?.includes(CONNECTED_ATTEMPT_UNKNOWN_MARKER)
      ? connectedOfflineAfterAttemptMessage(refund.id)
      : CONNECTED_OFFLINE_MESSAGE;
    const settled = await settleById(refund.id, "FAILED", message, now);
    return {
      ...base,
      outcome: "FAILED",
      status: settled?.status ?? "FAILED",
      retryable: false,
      message,
    };
  };

  const creds = await getConnectCreds(refund.orgId);
  if (!creds.ok) {
    if (creds.reason === "NOT_CONNECTED" || creds.reason === "REFRESH_EXPIRED") return offline();
    const message = `Razorpay connection unavailable (${creds.reason}); refund still queued`;
    await recordError(refund.id, message, now);
    return { ...base, outcome: "DEFERRED", retryable: true, message };
  }
  // The live account must be the one holding the money. A reconnect to a different account is
  // an offline liability, never a refund attempt against the wrong account.
  if (!refund.razorpayAccountId || creds.accountId !== refund.razorpayAccountId) return offline();

  const requestKey = refund.requestKey ?? (await ensureRequestKey(refund.id));

  const issued = await createConnectedRefund(creds, {
    paymentId,
    amountPaise: refund.amountPaise,
    requestKey,
    notes: {
      refundId: refund.id,
      orderId: refund.orderId,
      orderReference: refund.orderReference,
    },
  });

  if (!issued.ok) {
    if (issued.reason === "NOT_FOUND") {
      // The host's own account does not know this payment. Retrying cannot fix that; a human can.
      const message =
        `${issued.message} — refund it from your Razorpay dashboard, then mark this refund settled.`;
      const settled = await settleById(refund.id, "FAILED", message, now);
      return {
        ...base,
        requestKey,
        outcome: "FAILED",
        status: settled?.status ?? "FAILED",
        retryable: false,
        message,
      };
    }
    // A refund is not order creation: a 400 here is about THIS refund (exceeds what is left, not
    // refundable yet), never "finish your KYC", so it sets no ACCOUNT flag.
    const issue = classifyConnectedRefusal(issued.status, "other");
    if (issue) await recordIssue(refund.orgId, issue);
    // No HTTP status (timeout, reset) or a 5xx: the request may have been acted on. Marked, so a
    // later fall to offline tells the organizer to look for it first.
    const unknownOutcome = issued.status === null || issued.status >= 500;
    const recorded = unknownOutcome ? `${CONNECTED_ATTEMPT_UNKNOWN_MARKER} ${issued.message}` : issued.message;
    await recordError(refund.id, recorded, now);
    return { ...base, requestKey, outcome: "DEFERRED", retryable: true, message: issued.message };
  }
  await clearIssue(refund.orgId);

  const gatewaySaysProcessed = issued.value.status === "processed";
  const stored = await attachGatewayRefund(refund.id, issued.value.id, gatewaySaysProcessed, now);
  return {
    ...base,
    requestKey,
    razorpayRefundId: stored?.razorpayRefundId ?? issued.value.id,
    status: stored?.status ?? base.status,
    outcome: gatewaySaysProcessed ? "PROCESSED" : "ISSUED",
    retryable: false,
    message: gatewaySaysProcessed
      ? "Razorpay settled this refund immediately"
      : "Razorpay accepted the refund; awaiting the refund.processed webhook",
  };
}

/**
 * Give a backlog row a deterministic `requestKey`.
 *
 * `auto:{refundId}` is derived from the primary key, so it is the same string for every caller
 * and cannot collide with another row's. Persisting it is a record of what was sent, not a
 * lock — the conditional `WHERE "requestKey" IS NULL` just means the first writer wins and the
 * losers do not clobber it. Either way every caller sends the identical `Idempotency-Key`, which
 * is what actually stops the money from moving twice.
 */
async function ensureRequestKey(refundId: string): Promise<string> {
  const key = autoRequestKeyFor(refundId);
  try {
    await prisma.$executeRaw`
      UPDATE "Refund" SET "requestKey" = ${key}
      WHERE "id" = ${refundId} AND "requestKey" IS NULL
    `;
  } catch (err) {
    // Never fatal: the key is deterministic, so failing to store it changes nothing about what
    // is sent to the gateway. Losing the refund over a bookkeeping write would be the worse bug.
    console.error(`[refunds] could not persist the generated requestKey for ${refundId}`, err);
  }
  return key;
}

/** One-shot: record the gateway id on a row that is still `PENDING` and has no id yet. */
async function attachGatewayRefund(
  refundId: string,
  razorpayRefundId: string,
  processed: boolean,
  now: Date
): Promise<{ status: RefundStatus; razorpayRefundId: string | null } | null> {
  try {
    const rows = await prisma.$queryRaw<{ status: RefundStatus; razorpayRefundId: string | null }[]>(
      Prisma.sql`
        UPDATE "Refund"
        SET "razorpayRefundId" = ${razorpayRefundId},
            "status" = ${REFUND_STATUS_SQL[processed ? "PROCESSED" : "PENDING"]},
            "processedAt" = ${processed ? now : null},
            "error" = NULL
        WHERE "id" = ${refundId}
          AND "status" = 'PENDING'::"RefundStatus"
          AND "razorpayRefundId" IS NULL
        RETURNING "status", "razorpayRefundId"
      `
    );
    return rows[0] ?? null;
  } catch (err) {
    // `razorpayRefundId` is `@unique`. A collision means this gateway refund is already recorded
    // on another row — real money has moved and the link is what is broken, so it must be loud
    // and it must not throw away the fact that the refund succeeded.
    console.error(
      `[refunds] REFUND ISSUED BUT NOT LINKED: Razorpay refund ${razorpayRefundId} was created ` +
        `for Refund ${refundId} and could not be recorded on it`,
      err
    );
    return null;
  }
}

async function recordError(refundId: string, error: string, now: Date): Promise<void> {
  try {
    await prisma.$executeRaw`
      UPDATE "Refund" SET "error" = ${`${now.toISOString()} ${error}`}
      WHERE "id" = ${refundId} AND "status" = 'PENDING'::"RefundStatus"
    `;
  } catch (err) {
    console.error(`[refunds] could not record the failure on refund ${refundId}`, err);
  }
}

async function settleById(
  refundId: string,
  outcome: "PROCESSED" | "FAILED",
  error: string | null,
  now: Date
): Promise<{ status: RefundStatus } | null> {
  const rows = await prisma.$queryRaw<{ status: RefundStatus }[]>(Prisma.sql`
    UPDATE "Refund"
    SET "status" = ${REFUND_STATUS_SQL[outcome]},
        "processedAt" = ${outcome === "PROCESSED" ? now : null},
        "error" = ${error}
    WHERE "id" = ${refundId}
      AND "status" = 'PENDING'::"RefundStatus"
    RETURNING "status"
  `);
  return rows[0] ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// settleRefund — the webhook's entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Flip a refund `PENDING → PROCESSED` or `PENDING → FAILED` from a `refund.processed` /
 * `refund.failed` webhook. This is the **only** thing that may confirm the money has moved.
 *
 * Exported for `POST /api/webhooks/razorpay` (R3, `ef-integrations`), because a route handler
 * parses, authorizes and delegates — a raw `prisma.refund.update` in the webhook would put a
 * money-state transition outside the module that owns it.
 *
 * Idempotent by the same one-shot claim as everything else: the conditional `WHERE status =
 * 'PENDING'` means a replayed webhook affects 0 rows and reports `changed: false`, so Razorpay's
 * aggressive retries are free. Matched on `razorpayRefundId`, which is `@unique`.
 *
 * It does **not** touch `Order.refundedPaise`: that was bumped when the refund was queued, in
 * the same transaction as the ticket void, and this is only the confirmation that the money
 * finished moving.
 */
export async function settleRefund(input: SettleRefundInput): Promise<SettleRefundResult> {
  const gatewayId = input.razorpayRefundId?.trim();
  if (!gatewayId) {
    return { found: false, changed: false, refundId: null, orderId: null, orgId: null, status: null };
  }
  const now = input.now ?? new Date();

  const claimed = await prisma.$queryRaw<
    { id: string; orderId: string; orgId: string; status: RefundStatus }[]
  >(Prisma.sql`
    UPDATE "Refund"
    SET "status" = ${REFUND_STATUS_SQL[input.outcome]},
        "processedAt" = ${input.outcome === "PROCESSED" ? now : null},
        "error" = ${input.outcome === "FAILED" ? (input.error ?? "Refund failed at the gateway") : null}
    WHERE "razorpayRefundId" = ${gatewayId}
      AND "status" = 'PENDING'::"RefundStatus"
    RETURNING "id", "orderId", "orgId", "status"
  `);

  if (claimed.length > 0) {
    const row = claimed[0];
    return {
      found: true,
      changed: true,
      refundId: row.id,
      orderId: row.orderId,
      orgId: row.orgId,
      status: row.status,
    };
  }

  // Only on the no-op path: say whether this was a replay or an id we have never seen, so the
  // webhook route can distinguish "already handled" from "not ours".
  const existing = await prisma.refund.findUnique({
    where: { razorpayRefundId: gatewayId },
    select: { id: true, orderId: true, orgId: true, status: true },
  });
  return {
    found: existing !== null,
    changed: false,
    refundId: existing?.id ?? null,
    orderId: existing?.orderId ?? null,
    orgId: existing?.orgId ?? null,
    status: existing?.status ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Reads
// ─────────────────────────────────────────────────────────────────────────────

const REFUND_SELECT = {
  id: true,
  orgId: true,
  orderId: true,
  amountPaise: true,
  feePortionPaise: true,
  ticketIds: true,
  status: true,
  requestKey: true,
  razorpayRefundId: true,
  reason: true,
  createdAt: true,
} satisfies Prisma.RefundSelect;

type RefundRow = Prisma.RefundGetPayload<{ select: typeof REFUND_SELECT }>;

function toQueuedRefund(row: RefundRow): QueuedRefund {
  return {
    id: row.id,
    orgId: row.orgId,
    orderId: row.orderId,
    amountPaise: row.amountPaise,
    feePortionPaise: row.feePortionPaise,
    ticketIds: row.ticketIds,
    status: row.status,
    requestKey: row.requestKey,
    razorpayRefundId: row.razorpayRefundId,
    reason: row.reason,
    createdAt: row.createdAt,
  };
}

async function findByRequestKey(
  requestKey: string,
  orgId: string
): Promise<QueuedRefund | null> {
  const row = await prisma.refund.findUnique({
    where: { requestKey },
    select: REFUND_SELECT,
  });
  // Scoped like every other read. A key that resolves to another tenant's refund is reported as
  // absent — the caller then collides on the unique index and gets a 409, which leaks nothing.
  if (!row || row.orgId !== orgId) return null;
  return toQueuedRefund(row);
}

/**
 * The drain cron's work list: `PENDING` refunds that have **not** yet reached the gateway,
 * oldest first — the `Refund(status, createdAt)` index from migration 0002.
 *
 * A `PENDING` row that already carries a `razorpayRefundId` is excluded by default: it is
 * waiting on `refund.processed`, not on us, and re-sending it would spend the batch on rows that
 * are merely unfinished. Set `includeAwaitingWebhook` to sweep those too — `processRefund()`
 * still refuses to re-send them, so it is a diagnostic, not a retry.
 */
export async function listRefundsToDrain(
  options: { limit?: number; includeAwaitingWebhook?: boolean; olderThan?: Date } = {}
): Promise<string[]> {
  const rows = await prisma.refund.findMany({
    where: {
      status: "PENDING",
      ...(options.includeAwaitingWebhook ? {} : { razorpayRefundId: null }),
      ...(options.olderThan ? { createdAt: { lt: options.olderThan } } : {}),
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: Math.min(options.limit ?? DRAIN_BATCH_LIMIT, DRAIN_BATCH_LIMIT),
  });
  return rows.map((r) => r.id);
}

/**
 * Refund state for one order, including the **fee actually retained** — which is computed here,
 * at read time, and is stored nowhere.
 *
 * `Order.platformFeePaise` is the historical snapshot of what the organizer was charged and is
 * never rewritten (CLAUDE.md "Fees and promos"). What the platform *keeps* after refunds is that
 * number minus `SUM(Refund.feePortionPaise)`. Any surface that wants to show "fee retained" —
 * the order detail panel, settlement, an export — must call this rather than reading a column,
 * because there is no such column and adding one would destroy the audit trail.
 */
export async function getOrderRefundSummary(
  orderId: string,
  orgId: string
): Promise<OrderRefundSummary | null> {
  const order = await prisma.order.findFirst({
    where: { id: orderId, orgId },
    select: {
      id: true,
      totalPaise: true,
      refundedPaise: true,
      platformFeePaise: true,
      feeGstPaise: true,
      feeBearerSnapshot: true,
    },
  });
  if (!order) return null;
  // The fee and its GST, as one charge — the same definition `voidAndQueueRefund()` returns against.
  const chargedPaise = order.platformFeePaise + order.feeGstPaise;

  const refunds = await prisma.refund.findMany({
    where: { orderId },
    select: REFUND_SELECT,
    orderBy: { createdAt: "asc" },
  });

  const alreadyReturnedPaise = refunds.reduce((sum, r) => sum + r.feePortionPaise, 0);

  return {
    orderId: order.id,
    totalPaise: order.totalPaise,
    refundedPaise: order.refundedPaise,
    remainingPaise: Math.max(0, order.totalPaise - order.refundedPaise),
    fee: {
      chargedPaise,
      bearer: order.feeBearerSnapshot,
      alreadyReturnedPaise,
      returningPaise: 0,
      retainedAfterPaise: Math.max(0, chargedPaise - alreadyReturnedPaise),
    },
    refunds: refunds.map(toQueuedRefund),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Offline refunds — where the money goes, and whether it went
// ─────────────────────────────────────────────────────────────────────────────

/**
 * An order settled outside Razorpay cannot be refunded through it. `processRefund()` says exactly
 * that and tells the organizer to "pay the buyer back through the channel that collected it, then
 * mark this refund settled" — and until now neither half of that instruction was possible. There
 * was nowhere to record where the money should go, and `settleRefund()` matches on
 * `razorpayRefundId`, which an offline refund never has.
 *
 * Three functions close it, and none of them moves money:
 *
 *   requestBuyerVpa()      organizer asks; mints a tokenised link
 *   submitBuyerVpa()       the BUYER answers; records a destination
 *   recordOfflinePayout()  organizer records the transfer they made by hand
 *
 * **Recording a destination is not a refund.** Nothing here touches `status`, `processedAt`,
 * `Order.refundedPaise` or any ticket. That total was bumped when the refund was queued, in the
 * same transaction as the void, and it stays true whether or not anyone ever types a VPA. This is
 * the mirror of the rule the collection side of this rail already enforces — `claimUpiPayment()`
 * is the buyer asserting they paid and mints nothing; `verifyUpiPayment()` is the only path to a
 * ticket. Here the asymmetry runs the other way (the buyer asserts *where*, and a human moves it)
 * but the shape is the same and for the same reason. Never add a route or cron that turns "a VPA
 * exists" into a settled refund.
 *
 * **The destination comes from the buyer, never from the organizer.** An organizer typing a VPA on
 * a buyer's behalf records a destination the payer never confirmed, which is precisely the dispute
 * this paper trail exists to settle.
 */

/** How long a claim link stays open. Longer than a transfer offer, which is clamped to the event:
 *  a refund has no such deadline, and expiring it aggressively only means re-issuing it. */
export const VPA_CLAIM_TTL_DAYS = 14;

export type OfflineRefundFailureReason =
  | "NOT_FOUND"
  | "GATEWAY_REFUND"
  | "ALREADY_COLLECTED"
  | "ALREADY_PAID"
  | "EXPIRED"
  | "ALREADY_SUBMITTED"
  | "INVALID_VPA"
  | "ALREADY_MARKED"
  | "NO_DESTINATION"
  | "INVALID_REFERENCE";

export type RequestBuyerVpaResult =
  | { ok: true; refundId: string; claimToken: string; expiresAt: Date; replaced: boolean }
  | {
      ok: false;
      reason: "NOT_FOUND" | "GATEWAY_REFUND" | "ALREADY_COLLECTED" | "ALREADY_PAID";
      message: string;
    };

export type SubmitBuyerVpaResult =
  | { ok: true; refundId: string; orgId: string; orderId: string; buyerVpa: string }
  | {
      ok: false;
      reason: "NOT_FOUND" | "EXPIRED" | "ALREADY_SUBMITTED" | "INVALID_VPA";
      message: string;
    };

export type RecordOfflinePayoutResult =
  | { ok: true; refundId: string; payoutReference: string; markedAt: Date }
  | {
      ok: false;
      reason: "NOT_FOUND" | "ALREADY_MARKED" | "NO_DESTINATION" | "INVALID_REFERENCE";
      message: string;
    };

const OFFLINE_FAIL: Record<OfflineRefundFailureReason, string> = {
  NOT_FOUND: "Refund not found",
  GATEWAY_REFUND: "This refund goes back through Razorpay on its own; no UPI address is needed",
  ALREADY_COLLECTED: "The buyer has already given a UPI address for this refund",
  ALREADY_PAID: "This refund has already been paid back by hand",
  EXPIRED: "This link has expired. Ask the organizer to send a new one",
  ALREADY_SUBMITTED: "A UPI address has already been submitted for this refund",
  INVALID_VPA: "That does not look like a UPI ID — it should look like name@bank",
  ALREADY_MARKED: "This refund is already recorded as paid",
  NO_DESTINATION: "No UPI address has been collected for this refund yet",
  INVALID_REFERENCE: "Enter the reference your bank or UPI app gave you for the transfer",
};

function offlineFail<R extends OfflineRefundFailureReason>(
  reason: R
): { ok: false; reason: R; message: string } {
  return { ok: false, reason, message: OFFLINE_FAIL[reason] };
}

/**
 * Mint a link the buyer can use to say where their money should go.
 *
 * Org-scoped from the session, never from a request body. Refused for a refund Razorpay will
 * return on its own: asking a buyer for a UPI address when the money is already coming back
 * generates a support conversation, and it trains people to type payment details into links.
 */
export async function requestBuyerVpa(input: {
  orgId: string;
  refundId: string;
  /** Required to overwrite a destination the buyer has already given, so a mis-click cannot
   *  silently discard it. A genuine typo is corrected this way. The old value is not preserved —
   *  a wrong address is not an audit record, and `payoutReference` is. */
  replace?: boolean;
  now?: Date;
}): Promise<RequestBuyerVpaResult> {
  const now = input.now ?? new Date();

  const refund = await prisma.refund.findFirst({
    where: { id: input.refundId, orgId: input.orgId },
    select: {
      id: true,
      buyerVpa: true,
      payoutMarkedAt: true,
      order: { select: { razorpayPaymentId: true, paymentModeSnapshot: true } },
    },
  });
  if (!refund) return offlineFail("NOT_FOUND");

  // Money already sent. Changing the destination afterwards records a fiction.
  if (refund.payoutMarkedAt) return offlineFail("ALREADY_PAID");

  // The same predicate `voidAndQueueRefund()` and `processRefund()` both use, so the three cannot
  // drift about which rail a refund is on.
  if (isGatewayRefundable(refund.order?.razorpayPaymentId ?? null)) {
    // A connected payment is refunded from the host's own Razorpay dashboard when we cannot send
    // it, and that goes back to the buyer's original card or UPI app — no address to collect.
    if (refund.order?.paymentModeSnapshot === "RAZORPAY_CONNECT") {
      return {
        ok: false,
        reason: "GATEWAY_REFUND",
        message:
          "This was paid through your Razorpay account. Refund it from your Razorpay dashboard — " +
          "it goes back to the buyer's original payment method, so no UPI address is needed.",
      };
    }
    return offlineFail("GATEWAY_REFUND");
  }

  const replacing = refund.buyerVpa !== null;
  if (replacing && !input.replace) return offlineFail("ALREADY_COLLECTED");

  const claimToken = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + VPA_CLAIM_TTL_DAYS * 24 * 60 * 60 * 1000);

  await prisma.refund.update({
    where: { id: refund.id },
    data: {
      vpaClaimToken: claimToken,
      vpaClaimExpiresAt: expiresAt,
      // Nulled together — `Refund_buyer_vpa_complete` rejects one without the other, and issuing a
      // fresh link while a stale destination sits on the row is how an organizer ends up paying
      // the address the buyer just told them was wrong.
      buyerVpa: null,
      buyerVpaCollectedAt: null,
    },
  });

  return { ok: true, refundId: refund.id, claimToken, expiresAt, replaced: replacing };
}

/**
 * The buyer's answer. Public, token-authenticated, and the only writer of `buyerVpa`.
 *
 * Submit-once by a conditional UPDATE rather than a read-then-write. The link is a bearer
 * credential, and a higher-value one than its siblings: `Ticket.token` and
 * `TicketTransfer.claimToken` grant admission, this one decides where a payment lands. If it
 * leaks, the holder must not be able to replace a destination the buyer already gave. Correcting a
 * genuine mistake goes back through `requestBuyerVpa({ replace: true })`, which is an organizer
 * action and therefore leaves a trace.
 */
export async function submitBuyerVpa(input: {
  claimToken: string;
  vpa: string;
  now?: Date;
}): Promise<SubmitBuyerVpaResult> {
  const now = input.now ?? new Date();
  // Trimmed and lower-cased, matching how `validations.ts` already stores `payoutVpa` and
  // `collectionVpa`. UPI handles are case-insensitive, and one module folding case while another
  // does not is how the same address ends up looking like two.
  const vpa = input.vpa.trim().toLowerCase();
  if (!isValidVpa(vpa)) return offlineFail("INVALID_VPA");

  const claimed = await prisma.$queryRaw<{ id: string; orgId: string; orderId: string }[]>(
    Prisma.sql`
      UPDATE "Refund"
         SET "buyerVpa" = ${vpa},
             "buyerVpaCollectedAt" = ${now}
       WHERE "vpaClaimToken" = ${input.claimToken}
         AND "buyerVpa" IS NULL
         AND "vpaClaimExpiresAt" > ${now}
      RETURNING "id", "orgId", "orderId"
    `
  );

  if (claimed.length > 0) {
    const row = claimed[0];
    return { ok: true, refundId: row.id, orgId: row.orgId, orderId: row.orderId, buyerVpa: vpa };
  }

  // Zero rows has three meanings and they read very differently to the person holding the link.
  // This read only chooses the message; nothing was written on either path.
  const row = await prisma.refund.findUnique({
    where: { vpaClaimToken: input.claimToken },
    select: { buyerVpa: true, vpaClaimExpiresAt: true },
  });
  if (!row) return offlineFail("NOT_FOUND");
  if (row.buyerVpa !== null) return offlineFail("ALREADY_SUBMITTED");
  return offlineFail("EXPIRED");
}

/**
 * Record the transfer the organizer made by hand.
 *
 * **Two kinds of refund qualify**, and the second needs no buyer VPA:
 *
 *   1. one with a destination the buyer gave (`buyerVpa`) — the UPI / manual rail;
 *   2. a `RAZORPAY_CONNECT` refund that is terminal at `FAILED` — an offline liability
 *      (`processRefund()` could not reach the account that holds the payment) or a refund Razorpay
 *      reported failed. The organizer refunds it from their own Razorpay dashboard, which returns
 *      it to the buyer's original payment method, and records that refund's id here.
 *
 *    **Only `FAILED`.** A connected refund still `PENDING` is either queued for the drain or
 *    already at Razorpay; recording a manual payout against it while the drain can still send it
 *    would return the money twice. `FAILED` is terminal — `processRefund()` acts only on
 *    `PENDING` — so once it is FAILED nothing automatic will ever move it again.
 *
 * **Deliberately not validated as a UTR.** `normalizeUtr()` enforces the 12 digits a UPI app
 * returns, and an offline refund is often paid by IMPS or NEFT instead, whose references are
 * neither 12 characters nor all digits. Refusing those would push an organizer into inventing a
 * number to get past the form, which is worse than storing what their bank actually gave them.
 *
 * Does not change `status`. An offline refund is terminal at `FAILED`, meaning "the gateway cannot
 * do this", and that stays true after a human has paid it. What changes is that the row can now
 * answer whether the money went — which is what the dashboard reads.
 */
export async function recordOfflinePayout(input: {
  orgId: string;
  refundId: string;
  payoutReference: string;
  adminId?: string | null;
  now?: Date;
}): Promise<RecordOfflinePayoutResult> {
  const now = input.now ?? new Date();
  const reference = input.payoutReference.trim();
  if (!reference || reference.length > 128) return offlineFail("INVALID_REFERENCE");

  const marked = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    UPDATE "Refund"
       SET "payoutReference" = ${reference},
           "payoutMarkedAt" = ${now},
           "payoutMarkedByAdminId" = ${input.adminId ?? null}
     WHERE "id" = ${input.refundId}
       AND "orgId" = ${input.orgId}
       AND "payoutMarkedAt" IS NULL
       AND (
         "buyerVpa" IS NOT NULL
         OR (
           "status" = 'FAILED'::"RefundStatus"
           AND EXISTS (
             SELECT 1 FROM "Order" o
              WHERE o."id" = "Refund"."orderId"
                AND o."paymentModeSnapshot" = 'RAZORPAY_CONNECT'::"PaymentMode"
           )
         )
       )
    RETURNING "id"
  `);

  if (marked.length > 0) {
    return { ok: true, refundId: marked[0].id, payoutReference: reference, markedAt: now };
  }

  const row = await prisma.refund.findFirst({
    where: { id: input.refundId, orgId: input.orgId },
    select: {
      payoutMarkedAt: true,
      buyerVpa: true,
      status: true,
      order: { select: { paymentModeSnapshot: true } },
    },
  });
  if (!row) return offlineFail("NOT_FOUND");
  if (row.payoutMarkedAt !== null) return offlineFail("ALREADY_MARKED");
  if (row.order?.paymentModeSnapshot === "RAZORPAY_CONNECT") {
    // Not FAILED, so Razorpay may still return this money on its own (see the doc comment).
    return {
      ok: false,
      reason: "NO_DESTINATION",
      message:
        "This refund is still with Razorpay. Record a refund made from your Razorpay dashboard " +
        "only once this one has been marked failed.",
    };
  }
  return offlineFail("NO_DESTINATION");
}

/**
 * What the buyer's claim page needs.
 *
 * Deliberately narrow: an amount, an event name and who is asking. No ticket ids, no other
 * refunds, no buyer contact details — the page is reachable by anyone holding the link, so it
 * shows only what somebody deciding "is this really my refund?" needs in order to answer.
 */
export type BuyerVpaClaimView = {
  refundId: string;
  amountPaise: number;
  orderReference: string;
  eventTitle: string;
  organizationName: string;
  expiresAt: Date;
  /** Already answered — the page renders a confirmation instead of a form. */
  submittedVpa: string | null;
};

export async function loadBuyerVpaClaim(
  claimToken: string,
  now: Date = new Date()
): Promise<BuyerVpaClaimView | { expired: true } | null> {
  const row = await prisma.refund.findUnique({
    where: { vpaClaimToken: claimToken },
    select: {
      id: true,
      amountPaise: true,
      buyerVpa: true,
      vpaClaimExpiresAt: true,
      order: { select: { reference: true, event: { select: { title: true } } } },
      org: { select: { name: true } },
    },
  });
  if (!row || !row.vpaClaimExpiresAt) return null;
  // An answered link stays readable so the buyer can confirm what they sent; only an unanswered
  // one goes dead on expiry.
  if (row.buyerVpa === null && row.vpaClaimExpiresAt <= now) return { expired: true };

  return {
    refundId: row.id,
    amountPaise: row.amountPaise,
    orderReference: row.order?.reference ?? "",
    eventTitle: row.order?.event?.title ?? "",
    organizationName: row.org?.name ?? "",
    expiresAt: row.vpaClaimExpiresAt,
    submittedVpa: row.buyerVpa,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Error shapes
// ─────────────────────────────────────────────────────────────────────────────

/** P2002 on `Refund.requestKey` — the only unique this module can collide on in practice. */
function isRequestKeyConflict(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") {
    return false;
  }
  const target = (err.meta as { target?: unknown } | undefined)?.target;
  if (Array.isArray(target)) return target.includes("requestKey");
  if (typeof target === "string") return target.includes("requestKey");
  // Prisma does not always populate `meta.target`. `requestKey` is the only unique column this
  // insert supplies a value for, so an unlabelled P2002 here is that one.
  return true;
}
