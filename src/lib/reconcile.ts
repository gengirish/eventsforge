import { fulfillOrder, markOrderPaid } from "@/lib/checkout";
import { prisma } from "@/lib/prisma";
import { fetchRazorpayOrderPayments, isRazorpayConfigured } from "@/lib/razorpay";

/**
 * The recovery sweep behind `GET /api/cron/reconcile-orders`.
 *
 * BLUEPRINT §5.1 and CLAUDE.md's "dual-path idempotency" section both describe it as the recovery
 * path for money that arrived when neither confirmation path ran — the webhook was lost *and* the
 * buyer closed the tab — and both note that without it, that money is recovered by hand or not at
 * all.
 *
 * **Nothing schedules this today.** `vercel.json` is `{ "crons": [] }` as of 2026-08-21, after a
 * per-minute cron kept the Neon compute from ever idling and exhausted its quota. The sweep is
 * therefore only as current as the last person to POST the route by hand, and "a lost webhook
 * stays lost" is the live state of the system rather than a hypothetical. Restore a schedule
 * before selling to a paying audience — CLAUDE.md, "Crons are switched off".
 *
 * Three sweeps, deliberately in this order, each isolated from the others:
 *
 *   1. `recoverPayments()`   — asks Razorpay whether a stale PENDING order was in fact paid.
 *   2. `retryDeliveries()`   — re-sends tickets for a PAID order whose email never went out.
 *   3. `auditUpiClaims()`    — reports UPI claims a human has left unverified. Mints nothing.
 *
 * Recovery runs before delivery on purpose: an order this sweep recovers in step 1 is minted with
 * `fulfill` on, and if that delivery fails it is already in step 2's candidate set on the same
 * tick rather than waiting fifteen minutes for the next one.
 *
 * ## What this file may never do
 *
 * **It may never turn a claim into a ticket.** `claimUpiPayment()` is a buyer asserting they paid;
 * only a human reading their own bank app may promote that to a payment. A cron that verified
 * claims would make the direct-UPI rail *type twelve digits, get in free*. Step 3 therefore
 * counts and reports and touches nothing — the same posture `recordOfflinePayout()` takes on the
 * refund side, where recording a destination is explicitly not a refund.
 *
 * **It may never treat an `authorized` payment as a paid one.** An authorized payment is money
 * held, not money taken; capture can still fail. Minting on it hands out a seat against money
 * that may never arrive, and on a sold-out tier that seat is taken from someone who did pay. Only
 * `captured` counts, and `AMOUNT_MISMATCH` in `markOrderPaid()` is the second line of defence.
 *
 * **It may never be the thing that mints.** Every recovery goes through `markOrderPaid()`, whose
 * conditional claim UPDATE is the actual guard against double-issuance. This sweep supplies an
 * identifier and Razorpay's own answer about it; the claim decides. Two ticks racing each other,
 * or a tick racing the webhook it was written to back up, resolve exactly the way two webhook
 * deliveries already do — one wins the UPDATE, the loser reports `alreadyPaid` and re-issues
 * nothing.
 */

/**
 * How long an order is left alone before this sweep asks the gateway about it.
 *
 * A webhook that is coming arrives in seconds, and `POST /api/checkout/confirm` fires the moment
 * the buyer's browser returns. Ten minutes is long enough that anything still PENDING has
 * genuinely lost both paths, and it matches `HOLD_TTL_MINUTES` — past it the seats are gone
 * anyway, which is the condition `escalateUnfulfillablePayment()` exists to record.
 */
export const PAYMENT_GRACE_MS = 10 * 60_000;

/**
 * How long a PAID order may sit undelivered before this sweep re-sends it.
 *
 * Short, because `fulfillOrder()` runs inline right after the commit and either succeeded or
 * failed within seconds. Two minutes only avoids racing a delivery that is still in flight on a
 * slow SMTP round trip.
 */
export const DELIVERY_GRACE_MS = 2 * 60_000;

/** How long a UPI claim may wait for a human before it is reported as neglected. */
export const STALE_CLAIM_MS = 6 * 60 * 60_000;

/**
 * How far back each sweep looks.
 *
 * Not unbounded, and the reason is the delivery sweep rather than cost: an order nobody could
 * ever deliver — a dead domain, a mailbox that no longer exists — would otherwise be retried
 * every fifteen minutes for the life of the product. Seven days is long enough to cover a
 * weekend outage and short enough that a permanent failure eventually stops being retried and
 * starts being somebody's job.
 */
export const RECONCILE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/** Orders examined per sweep per tick. Bounded so one tick cannot run past the function limit. */
export const RECONCILE_BATCH_LIMIT = 100;

/**
 * Failed `TICKET_ISSUED` sends after which an order stops being retried automatically.
 *
 * `NotificationLog` is used as the attempt counter rather than a new column, because it already
 * records every attempt with an `orderId` and a status, and `prisma/` has exactly one writer
 * (BUILD-PLAN §0) — a sweep should not be the reason for a migration. Counting **FAILED rows**
 * specifically matters on a multi-holder order: a partial send writes SENT for the holders it
 * reached and FAILED for the one it did not, and only the latter is evidence of work still owed.
 *
 * **The count is filtered to `channel: EMAIL`, and that filter is load-bearing.** `notify()`
 * records an unconfigured channel as FAILED rather than skipped — deliberately, because from the
 * buyer's point of view nothing arrived. No `WHATSAPP_HUB_*` variable is set, so every order with
 * a buyer phone accrues a FAILED WhatsApp row on every single attempt. Counting those would burn
 * this budget at twice the rate for phone-bearing orders and, worse, would abandon *email*
 * retries on the strength of a WhatsApp integration that has never been switched on.
 */
export const MAX_DELIVERY_ATTEMPTS = 12;

export type ReconcileAlertKind =
  /** Paid at the gateway, but the seats were gone by the time we found out. Money is held. */
  | "PAYMENT_UNFULFILLABLE"
  /** Razorpay could not be asked. The order is untouched and will be retried next tick. */
  | "GATEWAY_LOOKUP_FAILED"
  /** Delivery has now failed more times than this sweep will keep retrying. */
  | "DELIVERY_ABANDONED"
  /** A buyer's UPI claim has been waiting for a human for longer than `STALE_CLAIM_MS`. */
  | "UPI_CLAIM_STALE"
  /**
   * A UPI claim whose hold is no longer ACTIVE — the 2026-08-18 incident exactly: money arrived,
   * the reaper returned the seats, and `consumeHold()` will now refuse for ever. Verifying this
   * order cannot mint. It needs a refund or a fresh order, and it needs a human today.
   */
  | "UPI_CLAIM_ORPHANED";

export type ReconcileAlert = {
  kind: ReconcileAlertKind;
  orderId: string;
  reference: string;
  orgId: string;
  detail: string;
};

export type ReconcileResult = {
  /** PENDING gateway orders old enough to ask about. */
  paymentsScanned: number;
  /** Orders this tick flipped PENDING → PAID from Razorpay's own view. */
  paymentsRecovered: number;
  /** Asked and answered: the gateway holds no captured payment. Ordinary abandoned carts. */
  paymentsUnpaid: number;
  /** Someone else (a late webhook, a retried confirm) had already flipped it. Nothing re-issued. */
  paymentsAlreadyPaid: number;
  /** Captured at the gateway but unmintable — counted, escalated, and alerted. */
  paymentsUnfulfillable: number;
  /** PAID orders found with `deliveredAt` still null. */
  deliveriesScanned: number;
  /** Undelivered orders whose tickets went out on this tick. */
  deliveriesRecovered: number;
  /** Tried again and failed again. Still PAID, still valid at `/t/[token]`, still undelivered. */
  deliveriesFailed: number;
  /** Skipped: already retried `MAX_DELIVERY_ATTEMPTS` times. */
  deliveriesAbandoned: number;
  /** UPI claims older than `STALE_CLAIM_MS` still waiting on a human. Nothing was verified. */
  upiClaimsStale: number;
  /** …of which the hold is gone, so verifying can no longer mint. */
  upiClaimsOrphaned: number;
  /** True when Razorpay is unset, so the payment sweep did not run. Not an error. */
  gatewaySkipped: boolean;
  /** Everything a human needs to look at, bounded to keep one bad tick's log readable. */
  alerts: ReconcileAlert[];
  durationMs: number;
};

export type ReconcileOptions = {
  now?: Date;
  paymentGraceMs?: number;
  deliveryGraceMs?: number;
  staleClaimMs?: number;
  lookbackMs?: number;
  limit?: number;
  /** Skip a sweep entirely. Used by tests and by a targeted manual invocation. */
  skip?: { payments?: boolean; deliveries?: boolean; upiClaims?: boolean };
};

/** Alerts are capped: a systemic failure should not write a thousand-line log entry. */
const MAX_ALERTS = 50;

function pushAlert(alerts: ReconcileAlert[], alert: ReconcileAlert): void {
  if (alerts.length < MAX_ALERTS) alerts.push(alert);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Payments the gateway confirmed and we never heard about
// ─────────────────────────────────────────────────────────────────────────────

type PaymentSweepState = Pick<
  ReconcileResult,
  | "paymentsScanned"
  | "paymentsRecovered"
  | "paymentsUnpaid"
  | "paymentsAlreadyPaid"
  | "paymentsUnfulfillable"
  | "gatewaySkipped"
>;

async function recoverPayments(
  now: Date,
  opts: Required<Pick<ReconcileOptions, "paymentGraceMs" | "lookbackMs" | "limit">>,
  alerts: ReconcileAlert[]
): Promise<PaymentSweepState> {
  const state: PaymentSweepState = {
    paymentsScanned: 0,
    paymentsRecovered: 0,
    paymentsUnpaid: 0,
    paymentsAlreadyPaid: 0,
    paymentsUnfulfillable: 0,
    gatewaySkipped: false,
  };

  // The `isXConfigured()` convention: a bare clone with no keys must boot and must run its crons.
  // Not having a gateway is not a failure, it is a configuration, and saying so in the response
  // beats a stack trace every fifteen minutes.
  if (!isRazorpayConfigured()) {
    state.gatewaySkipped = true;
    return state;
  }

  const candidates = await prisma.order.findMany({
    where: {
      status: "PENDING",
      paymentModeSnapshot: "GATEWAY",
      razorpayOrderId: { not: null },
      createdAt: {
        lte: new Date(now.getTime() - opts.paymentGraceMs),
        gte: new Date(now.getTime() - opts.lookbackMs),
      },
    },
    // Oldest first, and served by `@@index([status, createdAt])`, which the schema annotates
    // `// cron/reconcile-orders` — this is the query it was added for.
    orderBy: { createdAt: "asc" },
    take: opts.limit,
    select: { id: true, reference: true, orgId: true, razorpayOrderId: true, totalPaise: true },
  });

  state.paymentsScanned = candidates.length;

  for (const order of candidates) {
    if (!order.razorpayOrderId) continue;

    const lookup = await fetchRazorpayOrderPayments(order.razorpayOrderId);
    if (!lookup.ok) {
      // Untouched, and deliberately not counted as unpaid — "we could not ask" and "we asked and
      // the answer was no" are different facts, and conflating them is how a gateway outage gets
      // recorded as a wave of abandoned carts.
      pushAlert(alerts, {
        kind: "GATEWAY_LOOKUP_FAILED",
        orderId: order.id,
        reference: order.reference,
        orgId: order.orgId,
        detail: `${lookup.reason}: ${lookup.message}`,
      });
      continue;
    }

    // Only `captured`. See this module's header: authorized is money held, not taken.
    const captured = lookup.value.find((payment) => payment.status === "captured");
    if (!captured) {
      state.paymentsUnpaid += 1;
      continue;
    }

    const result = await markOrderPaid({
      razorpayOrderId: order.razorpayOrderId,
      reason: "RECONCILE",
      payment: {
        razorpayPaymentId: captured.id,
        method: captured.method,
        gatewayFeePaise: captured.feePaise,
        // Passed through so `markOrderPaid()` can refuse on `AMOUNT_MISMATCH`. A partial capture
        // must not mint a full order, and this sweep is the one caller with no human looking at
        // the number.
        amountPaise: captured.amountPaise,
      },
      now,
    });

    if (result.ok) {
      if (result.alreadyPaid) state.paymentsAlreadyPaid += 1;
      else state.paymentsRecovered += 1;
      continue;
    }

    // The money is real and the tickets cannot be issued — seats reaped, hold consumed, inventory
    // moved underneath. `markOrderPaid()` has already recorded the payment, written
    // `deliveryError` and queued a full-value PENDING refund; this sweep's job is to make sure a
    // person hears about it, because a queued refund nobody reads is the same silence that let
    // three undelivered orders sit for two and a half hours on 2026-08-19.
    state.paymentsUnfulfillable += 1;
    pushAlert(alerts, {
      kind: "PAYMENT_UNFULFILLABLE",
      orderId: order.id,
      reference: order.reference,
      orgId: order.orgId,
      detail:
        `captured ${captured.id} (${captured.amountPaise}p) but ${result.reason}: ${result.message}` +
        (result.escalation?.refundId ? ` — refund ${result.escalation.refundId} queued` : ""),
    });
  }

  return state;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Tickets that were minted but never reached anyone
// ─────────────────────────────────────────────────────────────────────────────

type DeliverySweepState = Pick<
  ReconcileResult,
  "deliveriesScanned" | "deliveriesRecovered" | "deliveriesFailed" | "deliveriesAbandoned"
>;

async function retryDeliveries(
  now: Date,
  opts: Required<Pick<ReconcileOptions, "deliveryGraceMs" | "lookbackMs" | "limit">>,
  alerts: ReconcileAlert[]
): Promise<DeliverySweepState> {
  const state: DeliverySweepState = {
    deliveriesScanned: 0,
    deliveriesRecovered: 0,
    deliveriesFailed: 0,
    deliveriesAbandoned: 0,
  };

  const candidates = await prisma.order.findMany({
    where: {
      status: "PAID",
      deliveredAt: null,
      paidAt: {
        lte: new Date(now.getTime() - opts.deliveryGraceMs),
        gte: new Date(now.getTime() - opts.lookbackMs),
      },
    },
    orderBy: { paidAt: "asc" },
    take: opts.limit,
    select: { id: true, reference: true, orgId: true },
  });

  state.deliveriesScanned = candidates.length;
  if (candidates.length === 0) return state;

  // One grouped query for the whole batch rather than a count per order — the sweep runs on a
  // schedule nobody watches, so its cost has to stay flat in the number of broken orders.
  const attempts = await prisma.notificationLog.groupBy({
    by: ["orderId"],
    where: {
      orderId: { in: candidates.map((order) => order.id) },
      type: "TICKET_ISSUED",
      status: "FAILED",
      // See MAX_DELIVERY_ATTEMPTS: an unconfigured WhatsApp hub logs FAILED on every attempt.
      channel: "EMAIL",
    },
    _count: { _all: true },
  });
  const failedSoFar = new Map(attempts.map((row) => [row.orderId, row._count._all]));

  for (const order of candidates) {
    const priorFailures = failedSoFar.get(order.id) ?? 0;
    if (priorFailures >= MAX_DELIVERY_ATTEMPTS) {
      state.deliveriesAbandoned += 1;
      pushAlert(alerts, {
        kind: "DELIVERY_ABANDONED",
        orderId: order.id,
        reference: order.reference,
        orgId: order.orgId,
        detail:
          `${priorFailures} failed sends; no longer retried automatically. The tickets are ` +
          `valid at /t/[token] — reach the buyer another way, or use the WhatsApp forward.`,
      });
      continue;
    }

    /**
     * `fulfillOrder()` directly, **not** `resendOrderDelivery()`, and the difference is the
     * AgentMail `Idempotency-Key`.
     *
     * That key is `order-{id}-{sha256(body)}`. `resendOrderDelivery()` stamps `resendAt` into the
     * body specifically to *change* it, because a human pressing Resend usually means the first
     * email arrived and was wrong or lost — an unchanged body would be deduped and silently not
     * sent.
     *
     * Here the opposite is true and the unchanged body is the feature. A delivery that failed
     * never had a message accepted, so its key was never consumed and an identical body goes
     * straight through. Meanwhile on a *partial* failure — two of three holders reached — the
     * holders who already received their tickets are protected by that same key: their message is
     * byte-identical, so AgentMail drops it. Stamping `resendAt` here would defeat exactly that
     * and mail them a fresh copy every fifteen minutes until the broken address was fixed.
     *
     * So: the automatic retry is silent and idempotent, the human button is deliberate and always
     * sends. Both reach `fulfillOrder()`; only one changes the body.
     */
    const result = await fulfillOrder(order.id);

    if (result.delivered) {
      state.deliveriesRecovered += 1;
    } else {
      state.deliveriesFailed += 1;
    }
  }

  return state;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. UPI claims waiting on a human — counted, never verified
// ─────────────────────────────────────────────────────────────────────────────

type ClaimSweepState = Pick<ReconcileResult, "upiClaimsStale" | "upiClaimsOrphaned">;

async function auditUpiClaims(
  now: Date,
  opts: Required<Pick<ReconcileOptions, "staleClaimMs" | "lookbackMs" | "limit">>,
  alerts: ReconcileAlert[]
): Promise<ClaimSweepState> {
  const state: ClaimSweepState = { upiClaimsStale: 0, upiClaimsOrphaned: 0 };

  const claims = await prisma.order.findMany({
    where: {
      status: "PENDING",
      paymentClaimedAt: {
        not: null,
        lte: new Date(now.getTime() - opts.staleClaimMs),
        gte: new Date(now.getTime() - opts.lookbackMs),
      },
    },
    orderBy: { paymentClaimedAt: "asc" },
    take: opts.limit,
    select: {
      id: true,
      reference: true,
      orgId: true,
      paymentClaimedAt: true,
      // The hold is what decides whether verifying can still mint. `consumeHold()` refuses a
      // hold that is not ACTIVE, and refuses for ever.
      hold: { select: { status: true, expiresAt: true } },
    },
  });

  for (const order of claims) {
    state.upiClaimsStale += 1;
    const waitedMs = now.getTime() - (order.paymentClaimedAt?.getTime() ?? now.getTime());
    const waitedHours = Math.floor(waitedMs / 3_600_000);

    // Nothing below writes. This sweep reports a queue; a human works it.
    if (!order.hold || order.hold.status !== "ACTIVE") {
      state.upiClaimsOrphaned += 1;
      pushAlert(alerts, {
        kind: "UPI_CLAIM_ORPHANED",
        orderId: order.id,
        reference: order.reference,
        orgId: order.orgId,
        detail:
          `claimed ${waitedHours}h ago and the hold is ${order.hold?.status ?? "gone"} — ` +
          `verifying can no longer mint. If the money arrived it must be refunded by hand or ` +
          `the buyer given a fresh order.`,
      });
      continue;
    }

    pushAlert(alerts, {
      kind: "UPI_CLAIM_STALE",
      orderId: order.id,
      reference: order.reference,
      orgId: order.orgId,
      detail: `claimed ${waitedHours}h ago and still unverified`,
    });
  }

  return state;
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Run every sweep. Never throws for a *per-order* problem; a sweep that cannot even run its own
 * query does throw, and the route turns that into a 500.
 *
 * Each sweep is awaited in turn rather than run in parallel. They touch the same tables and the
 * same gateway, and a cron with nobody watching it is the wrong place to be clever about
 * concurrency — the batch is bounded at 100 per sweep and finishes in well under the function
 * limit.
 */
export async function reconcileOrders(options: ReconcileOptions = {}): Promise<ReconcileResult> {
  const startedAt = Date.now();
  const now = options.now ?? new Date();
  const limit = options.limit ?? RECONCILE_BATCH_LIMIT;
  const lookbackMs = options.lookbackMs ?? RECONCILE_LOOKBACK_MS;
  const alerts: ReconcileAlert[] = [];

  const payments = options.skip?.payments
    ? {
        paymentsScanned: 0,
        paymentsRecovered: 0,
        paymentsUnpaid: 0,
        paymentsAlreadyPaid: 0,
        paymentsUnfulfillable: 0,
        gatewaySkipped: false,
      }
    : await recoverPayments(
        now,
        { paymentGraceMs: options.paymentGraceMs ?? PAYMENT_GRACE_MS, lookbackMs, limit },
        alerts
      );

  const deliveries = options.skip?.deliveries
    ? {
        deliveriesScanned: 0,
        deliveriesRecovered: 0,
        deliveriesFailed: 0,
        deliveriesAbandoned: 0,
      }
    : await retryDeliveries(
        now,
        { deliveryGraceMs: options.deliveryGraceMs ?? DELIVERY_GRACE_MS, lookbackMs, limit },
        alerts
      );

  const claims = options.skip?.upiClaims
    ? { upiClaimsStale: 0, upiClaimsOrphaned: 0 }
    : await auditUpiClaims(
        now,
        { staleClaimMs: options.staleClaimMs ?? STALE_CLAIM_MS, lookbackMs, limit },
        alerts
      );

  return {
    ...payments,
    ...deliveries,
    ...claims,
    alerts,
    durationMs: Date.now() - startedAt,
  };
}
