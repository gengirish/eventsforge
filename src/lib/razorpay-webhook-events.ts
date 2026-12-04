import { Prisma } from "@prisma/client";

import { cancelPendingOrder, markOrderPaid } from "@/lib/checkout";
import { notifyRefundIssued } from "@/lib/notifications";
import { prisma } from "@/lib/prisma";
import {
  captureConnectedPayment,
  classifyConnectedRefusal,
  fetchConnectedPayment,
  gatewayFeePaiseFrom,
  toPayment,
  toRefund,
} from "@/lib/razorpay";
import { getConnectCreds, recordIssue } from "@/lib/razorpay-connect";
import { settleRefund } from "@/lib/refunds";

/**
 * What a verified Razorpay webhook delivery DOES, shared by the two receivers so they cannot
 * drift apart:
 *
 *   - `POST /api/webhooks/razorpay`          scope `platform`: IntelliForge's own merchant
 *                                            account (the GATEWAY rail), HMAC with
 *                                            `RAZORPAY_WEBHOOK_SECRET`.
 *   - `POST /api/webhooks/razorpay-partner`  scope `account`: one host's Razorpay account
 *                                            (the RAZORPAY_CONNECT rail), HMAC with
 *                                            `RAZORPAY_PARTNER_WEBHOOK_SECRET`, the account
 *                                            named by the body's top-level `account_id`.
 *
 * The receivers own signature verification, the raw body and the status codes. This module owns
 * everything after the signature checked out: insert-first into `WebhookEvent` (`ingestEvent`)
 * and the per-event behaviour (`handleRazorpayEvent`).
 *
 * ── The scope is the isolation boundary ───────────────────────────────────────
 *
 * An order is only ever touched by the scope that owns it:
 *
 *   platform  `paymentModeSnapshot <> 'RAZORPAY_CONNECT'`. A delivery on the platform webhook
 *             can never mark a connected order paid, whatever it claims.
 *   account   `paymentModeSnapshot = 'RAZORPAY_CONNECT'` AND `razorpayAccountId = accountId`.
 *             An event from host A's account cannot mark host B's order paid, even if it names
 *             B's Razorpay order id.
 *
 * The same test confines `refund.*` events to refunds on orders of that scope. Out-of-scope is
 * acknowledged and recorded, never retried: no amount of retrying makes a foreign order ours.
 *
 * `markOrderPaid()` and `settleRefund()` are only ever called, never changed.
 */

export type WebhookScope = { kind: "platform" } | { kind: "account"; accountId: string };

export type RazorpayWebhookBody = {
  event?: string;
  /** Present on partner-webhook deliveries: the host's Razorpay account. */
  account_id?: string;
  created_at?: number;
  payload?: {
    payment?: { entity?: Record<string, unknown> };
    order?: { entity?: Record<string, unknown> };
    refund?: { entity?: Record<string, unknown> };
  };
};

/**
 * A delivery we accepted, recorded, and will never be able to act on. Distinct from a generic
 * failure so the receiver records the reason on `WebhookEvent` and still answers 200: retrying
 * does not help, and a 24-hour retry storm buries the one delivery a human needs to look at.
 * Acknowledging is not discarding: the row keeps the full payload with `processedAt` null.
 */
export class AcknowledgedUnprocessedError extends Error {
  readonly acknowledged = true;
  constructor(message: string) {
    super(message);
    this.name = "AcknowledgedUnprocessedError";
  }
}

/** A payment we cannot match to an order (in this scope), and never will. */
export class UnmatchedPaymentError extends AcknowledgedUnprocessedError {
  readonly unmatched = true;
  constructor(message: string) {
    super(message);
    this.name = "UnmatchedPaymentError";
  }
}

// ---------------------------------------------------------------------------
// Insert first, process second
// ---------------------------------------------------------------------------

/**
 * Prefix on `WebhookEvent.error` for a delivery that was acknowledged as final (unmatched, out of
 * scope, refused for good). It is the marker that keeps such a row from ever being re-run: a
 * retry of a TRANSIENT failure re-claims its row, a retry of an acknowledged one does not. An
 * encoding in the existing column rather than a new one, so no migration is needed.
 */
export const ACKNOWLEDGED_ERROR_PREFIX = "ACKNOWLEDGED: ";

export type IngestOutcome =
  /** First delivery of this event id; the handler ran and the row is marked processed. */
  | "processed"
  /** The `(provider, eventId)` row already existed. Nothing was run. */
  | "duplicate"
  /** Recorded, handler decided it can never act (unmatched / out of scope). Answer 200. */
  | "acknowledged"
  /** Recorded, handler failed transiently. Answer 500 so the provider retries. */
  | "failed";

/**
 * Record the delivery in `WebhookEvent` FIRST, against the unique index on `(provider, eventId)`,
 * and only then run `handle`. A duplicate delivery loses the insert and does nothing, so replay
 * protection is a database constraint rather than a check-then-act race between two concurrent
 * deliveries. That is belt to `markOrderPaid()`'s braces (its conditional claim), and neither
 * replaces the other.
 *
 * **Except a retry of a transient failure.** A handler failure answers 500 so the provider retries
 * — and the retry carries the same event id, so it used to lose the insert and be answered
 * "duplicate" without running anything: "please retry" was never retried. The loser of the insert
 * therefore tries to RE-CLAIM the row with one conditional UPDATE (`processedAt IS NULL AND error
 * IS NOT NULL AND` not acknowledged), clearing the error as it does. Exactly one concurrent retry
 * gets the row back, Postgres serializing them on it; a row still in flight (no error yet), a
 * processed row, and an acknowledged row (`ACKNOWLEDGED_ERROR_PREFIX`) are never re-run.
 *
 * Non-P2002 errors from the insert propagate: nothing was recorded, so a retry is correct.
 */
export async function ingestEvent(input: {
  provider: string;
  eventId: string;
  eventType: string;
  payload: unknown;
  handle: () => Promise<void>;
  logPrefix: string;
}): Promise<IngestOutcome> {
  let recordId: string;
  try {
    const created = await prisma.webhookEvent.create({
      data: {
        provider: input.provider,
        eventId: input.eventId,
        eventType: input.eventType,
        payload: (input.payload ?? {}) as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    recordId = created.id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const reclaimed = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        UPDATE "WebhookEvent"
        SET "error" = NULL
        WHERE "provider" = ${input.provider}
          AND "eventId" = ${input.eventId}
          AND "processedAt" IS NULL
          AND "error" IS NOT NULL
          AND "error" NOT LIKE ${`${ACKNOWLEDGED_ERROR_PREFIX}%`}
        RETURNING "id"
      `);
      // Already seen, and either done, in flight, or final. Acknowledge and process nothing.
      if (reclaimed.length === 0) return "duplicate";
      // A retry of a delivery that failed transiently. Run it again on the same row.
      recordId = reclaimed[0].id;
    } else {
      throw err;
    }
  }

  try {
    await input.handle();
    await prisma.webhookEvent.update({
      where: { id: recordId },
      data: { processedAt: new Date() },
    });
    return "processed";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${input.logPrefix} ${input.eventType} (${input.eventId}) failed:`, err);

    // An unmatched payment is final, not transient. Everything else asks for a retry, because
    // the alternative is dropping a real payment silently.
    const acknowledged = err instanceof AcknowledgedUnprocessedError;

    // Record why. The row stays with `processedAt` null so the reconcile cron and a human can
    // both find it, whichever answer goes back to the provider. The prefix is what tells a later
    // retry of the same event id whether it may run again (see the doc comment).
    const recorded = `${acknowledged ? ACKNOWLEDGED_ERROR_PREFIX : ""}${message}`.slice(0, 1000);
    await prisma.webhookEvent
      .update({ where: { id: recordId }, data: { error: recorded } })
      .catch(() => {});

    if (acknowledged) return "acknowledged";
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

type ScopedOrderFields = { paymentModeSnapshot: string; razorpayAccountId: string | null };

/** Does this order belong to the scope the delivery arrived on? See the module comment. */
export function orderInScope(scope: WebhookScope, order: ScopedOrderFields): boolean {
  if (scope.kind === "platform") return order.paymentModeSnapshot !== "RAZORPAY_CONNECT";
  return (
    order.paymentModeSnapshot === "RAZORPAY_CONNECT" &&
    order.razorpayAccountId !== null &&
    order.razorpayAccountId === scope.accountId
  );
}

const SCOPED_ORDER_SELECT = {
  id: true,
  orgId: true,
  status: true,
  totalPaise: true,
  paymentModeSnapshot: true,
  razorpayAccountId: true,
} as const;

type ScopedOrder = {
  id: string;
  orgId: string;
  status: string;
  totalPaise: number;
  paymentModeSnapshot: string;
  razorpayAccountId: string | null;
};

async function findOrderByGatewayId(razorpayOrderId: string): Promise<ScopedOrder | null> {
  return prisma.order.findUnique({
    where: { razorpayOrderId },
    select: SCOPED_ORDER_SELECT,
  });
}

/**
 * Bounded wait for an order row that may be committing concurrently.
 *
 * Three quick attempts over roughly a second. Long enough to cover the narrow window where
 * `attachRazorpayOrder` has written the gateway id but the transaction has not landed;
 * short enough that a webhook handler never becomes a place requests go to sit. If it is not
 * there by then, it is not coming.
 */
async function waitForOrder(razorpayOrderId: string): Promise<ScopedOrder | null> {
  for (const delay of [150, 350, 600]) {
    await new Promise((r) => setTimeout(r, delay));
    const order = await findOrderByGatewayId(razorpayOrderId);
    if (order) return order;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Event handling
// ---------------------------------------------------------------------------

type PaymentFacts = {
  id: string;
  orderId: string;
  method: string | null;
  amountPaise: number;
  gatewayFeePaise: number;
};

function logTag(scope: WebhookScope): string {
  return scope.kind === "platform" ? "[webhooks/razorpay]" : "[webhooks/razorpay-partner]";
}

/**
 * Resolve the order for a payment event, in scope.
 *
 * Absent: wait briefly, then give up as UNMATCHED. Present but out of scope: UNMATCHED at once
 * (waiting cannot change which account owns it). Both acknowledge rather than retry; see
 * `AcknowledgedUnprocessedError`.
 */
async function resolveOrderInScope(
  scope: WebhookScope,
  razorpayOrderId: string,
  paymentId: string
): Promise<ScopedOrder> {
  let order = await findOrderByGatewayId(razorpayOrderId);
  if (!order) order = await waitForOrder(razorpayOrderId);

  if (!order) {
    // The order is written at /hold, *before* the buyer ever reaches the gateway, so by the time
    // a payment is captured the row has almost always existed for minutes. A miss is therefore
    // far more likely to be a payment that is simply not ours (a dashboard-created payment
    // link, a different integration on the same merchant account) than a race. Retrying that
    // for Razorpay's full 24-hour window turns one unmatched payment into a permanent stream of
    // 500s and alert emails. So: retry briefly (above), then stop. The delivery stays recorded
    // with its reason and `processedAt` null, which is what makes it findable later.
    console.error(
      `${logTag(scope)} UNMATCHED PAYMENT ${paymentId} for gateway order ` +
        `${razorpayOrderId} — no such order after retry. Money may have been taken ` +
        `for something this system did not sell. Recorded for reconciliation.`
    );
    throw new UnmatchedPaymentError(
      `ORDER_NOT_FOUND: no order for ${razorpayOrderId} (payment ${paymentId})`
    );
  }

  if (!orderInScope(scope, order)) {
    console.error(
      `${logTag(scope)} payment ${paymentId} for gateway order ${razorpayOrderId} belongs to ` +
        `another scope (${order.paymentModeSnapshot}); not applied.`
    );
    throw new UnmatchedPaymentError(
      `SCOPE_MISMATCH: order for ${razorpayOrderId} is not owned by this webhook (payment ${paymentId})`
    );
  }
  return order;
}

/** `markOrderPaid()` for a captured payment, with the same result handling for both scopes. */
async function mintCaptured(scope: WebhookScope, facts: PaymentFacts): Promise<void> {
  const result = await markOrderPaid({
    // The webhook only ever has the gateway's order id, never ours.
    razorpayOrderId: facts.orderId,
    reason: "WEBHOOK",
    payment: {
      razorpayPaymentId: facts.id,
      method: facts.method,
      amountPaise: facts.amountPaise,
      gatewayFeePaise: facts.gatewayFeePaise,
    },
    // Every caller of this function holds a payment Razorpay reported as `captured`. If the order
    // was cancelled underneath it (a failed first attempt, then a successful retry on the same
    // Razorpay order), `markOrderPaid()` records the payment and queues its refund instead of
    // dropping it. Same on both scopes.
    paymentCaptured: true,
    fulfill: true,
  });

  if (result.ok) return;

  // A transient write failure deserves a retry: nothing was recorded and the next delivery can
  // succeed.
  if (result.reason === "WRITE_FAILED") {
    throw new Error(`${result.reason}: ${result.message}`);
  }
  if (result.reason === "ORDER_NOT_FOUND") {
    // We just resolved it above, so it vanished in between (an org deleted mid-flight).
    throw new UnmatchedPaymentError(
      `ORDER_NOT_FOUND: no order for ${facts.orderId} (payment ${facts.id})`
    );
  }
  if (result.escalation?.writeFailed) {
    // Money was taken and the record of it (and its refund) could not be written. Transient:
    // ask for a retry rather than acknowledge a payment nobody will ever see.
    throw new Error(`ESCALATION_WRITE_FAILED: ${result.reason} for payment ${facts.id}`);
  }
  if (result.escalation) {
    console.error(
      `${logTag(scope)} payment.captured ${facts.id} could not mint (${result.reason}); ` +
        `escalated, refund ${result.escalation.refundId ?? "already queued or not needed"}`
    );
    return;
  }
  console.error(
    `${logTag(scope)} payment.captured ${facts.id} not fulfillable: ${result.reason} — ${result.message}`
  );
}

/**
 * `payment.authorized` on a connected account: the payment is money HELD, not taken. EventsForge
 * mints only on `captured` (CLAUDE.md, reconcile rules), so capture it with the host's token for
 * the order's full amount and proceed only if Razorpay confirms `captured`.
 */
async function captureAndMint(scope: WebhookScope, order: ScopedOrder, entity: Record<string, unknown>): Promise<void> {
  const payment = toPayment(entity);
  const orderId = payment.orderId as string;

  if (payment.status === "captured") {
    // Auto-capture beat us to it; the captured event will (or already did) carry the fee.
    return mintCaptured(scope, {
      id: payment.id,
      orderId,
      method: payment.method,
      amountPaise: payment.amountPaise,
      gatewayFeePaise: gatewayFeePaiseFrom(entity),
    });
  }
  if (order.status !== "PENDING") {
    // Paid, cancelled or failed. Capturing now would take money for an order that cannot mint.
    // The uncaptured authorization lapses on Razorpay's side.
    console.warn(`${logTag(scope)} payment.authorized ${payment.id} for a ${order.status} order; not captured.`);
    return;
  }
  if (payment.amountPaise !== order.totalPaise) {
    console.error(
      `${logTag(scope)} payment.authorized ${payment.id} amount ${payment.amountPaise} does not ` +
        `match order total ${order.totalPaise}; not captured.`
    );
    throw new AcknowledgedUnprocessedError(
      `AMOUNT_MISMATCH: authorized ${payment.amountPaise} against order total ${order.totalPaise}`
    );
  }

  const creds = await getConnectCreds(order.orgId);
  if (!creds.ok) {
    if (creds.reason === "NOT_CONNECTED" || creds.reason === "REFRESH_EXPIRED") {
      // Nothing a retry can fix: the host has to reconnect. Acknowledged and recorded.
      throw new AcknowledgedUnprocessedError(`CAPTURE_SKIPPED: ${creds.reason}`);
    }
    // NOT_CONFIGURED or REFRESH_FAILED: transient on our side. Ask for a retry.
    throw new Error(`CAPTURE_FAILED: no usable credentials (${creds.reason})`);
  }

  const captured = await captureConnectedPayment(creds, {
    paymentId: payment.id,
    amountPaise: order.totalPaise,
  });

  let final: { id: string; method: string | null; amountPaise: number; feePaise: number | null } | null = null;
  if (captured.ok && captured.value.status === "captured") {
    final = captured.value;
  } else {
    // A failed capture is often "already captured" (a race with auto-capture). Ask Razorpay.
    const fetched = await fetchConnectedPayment(creds, payment.id);
    if (fetched.ok && fetched.value.status === "captured") final = fetched.value;
  }

  if (!final) {
    const status = captured.ok ? null : captured.status;
    // A capture is not order creation: a 400 here is about THIS payment (authorization lapsed,
    // already refunded), never "finish your KYC", so it sets no ACCOUNT flag.
    const issue = classifyConnectedRefusal(status, "other");
    if (issue) {
      await recordIssue(order.orgId, issue);
      throw new AcknowledgedUnprocessedError(`CAPTURE_REFUSED: HTTP ${status} (${issue})`);
    }
    if (status === 400) {
      // Definite and about this payment: retrying for 24 hours will get the same answer.
      throw new AcknowledgedUnprocessedError(`CAPTURE_REFUSED: HTTP 400`);
    }
    throw new Error(`CAPTURE_FAILED: ${captured.ok ? `status ${captured.value.status}` : captured.message}`);
  }

  await mintCaptured(scope, {
    id: final.id,
    orderId,
    method: final.method,
    amountPaise: final.amountPaise,
    gatewayFeePaise: final.feePaise !== null && final.feePaise > 0 ? final.feePaise : 0,
  });
}

/**
 * Only the events that change an order's fate are acted on. Everything else is recorded and
 * acknowledged: a webhook receiver that 4xxs on an event type it does not care about turns
 * every unrelated gateway feature into a retry storm.
 */
export async function handleRazorpayEvent(
  scope: WebhookScope,
  eventType: string,
  event: RazorpayWebhookBody
): Promise<void> {
  const entity = event.payload?.payment?.entity;
  const tag = logTag(scope);

  switch (eventType) {
    case "payment.captured": {
      if (!entity) throw new Error("payment.captured carried no payment entity");
      const payment = toPayment(entity);
      if (!payment.orderId) {
        // Nothing to match it to. Recorded and acknowledged rather than retried forever.
        console.warn(`${tag} payment.captured ${payment.id} has no order id`);
        return;
      }
      await resolveOrderInScope(scope, payment.orderId, payment.id);
      await mintCaptured(scope, {
        id: payment.id,
        orderId: payment.orderId,
        method: payment.method,
        amountPaise: payment.amountPaise,
        gatewayFeePaise: gatewayFeePaiseFrom(entity),
      });
      return;
    }

    case "payment.authorized": {
      // Only a connected account can leave a payment authorized-but-uncaptured in a way we are
      // meant to fix: the platform account is configured to capture on its own, and today's
      // behaviour for it is to ignore the event.
      if (scope.kind !== "account" || !entity) return;
      const payment = toPayment(entity);
      if (!payment.orderId) {
        console.warn(`${tag} payment.authorized ${payment.id} has no order id`);
        return;
      }
      const order = await resolveOrderInScope(scope, payment.orderId, payment.id);
      await captureAndMint(scope, order, entity);
      return;
    }

    case "payment.failed": {
      if (!entity) return;
      const payment = toPayment(entity);
      if (!payment.orderId) return;

      const order = await findOrderByGatewayId(payment.orderId);
      if (!order || !orderInScope(scope, order)) return;

      // Give the seats back immediately rather than waiting out the hold TTL. A failed payment
      // is the clearest signal there is that this cart is not going to convert, and on a
      // selling-out event those ten minutes are the difference between a sale and a bounce.
      await cancelPendingOrder(order.id, { status: "FAILED", reason: "Payment failed" });
      return;
    }

    // ── Refunds — PLAN-REFUNDS-SCANNER.md R3 ────────────────────────────────
    //
    // A Razorpay refund is asynchronous: the create call returns `status: "pending"` and the
    // money moves minutes to days later. `settleRefund()` in `src/lib/refunds.ts` is the
    // *only* thing allowed to say the money actually moved, and it is matched on
    // `razorpayRefundId` (`@unique`) via `toRefund()` so this module never re-derives field
    // names. It never touches `Order.refundedPaise` — that was already bumped when the refund
    // was queued — and it is idempotent by the same conditional `WHERE status = 'PENDING'`
    // claim as every other money transition here, so a replay changes nothing.
    case "refund.processed":
    case "refund.failed": {
      const refundEntity = event.payload?.refund?.entity;
      if (!refundEntity) {
        console.warn(`${tag} ${eventType} carried no refund entity`);
        return;
      }

      const refund = toRefund(refundEntity);
      if (!refund.id) {
        console.warn(`${tag} ${eventType} carried a refund entity with no id`);
        return;
      }

      // Scope the refund to its order's account. `settleRefund()` matches on the refund id
      // alone, so without this a delivery for host A's account could settle a refund that
      // belongs to host B (or to the platform).
      const row = await prisma.refund.findUnique({
        where: { razorpayRefundId: refund.id },
        select: { order: { select: { paymentModeSnapshot: true, razorpayAccountId: true } } },
      });
      if (!row || !orderInScope(scope, row.order)) {
        // Not a refund this app queued in this scope (a different integration on the same
        // merchant account, a delivery that raced the create call, or another account's).
        // Recorded on WebhookEvent and acknowledged rather than retried: there is no row here
        // that will ever appear.
        console.warn(`${tag} ${eventType} for unrecognised refund ${refund.id}`);
        return;
      }

      const outcome = eventType === "refund.processed" ? "PROCESSED" : "FAILED";
      const settled = await settleRefund({
        razorpayRefundId: refund.id,
        outcome,
        error: outcome === "FAILED" ? `Razorpay reported this refund as failed (${eventType})` : null,
      });

      if (!settled.found) {
        console.warn(`${tag} ${eventType} for unrecognised refund ${refund.id}`);
        return;
      }

      // `changed: false` is either a replay of an event already applied, or a delivery that
      // lost the race to a concurrent one — either way the state is already correct and
      // notifying again would tell a buyer "refunded" twice for one refund.
      if (settled.changed && outcome === "PROCESSED" && settled.orderId && settled.refundId) {
        await notifyRefundIssued({
          orderId: settled.orderId,
          refundId: settled.refundId,
          amountPaise: refund.amountPaise,
        });
      }
      return;
    }

    default:
      // Recorded, acknowledged, not acted on.
      return;
  }
}

/**
 * A stable id for a delivery that arrived without `x-razorpay-event-id`.
 *
 * Built from the fields that identify the *occurrence* — event type plus the payment id — so
 * two retries of the same event collide on the unique index exactly as a header id would.
 * Deliberately not a hash of the whole body: Razorpay may add fields between retries, and an
 * id that changes when the payload does is not an id.
 */
export function fallbackEventId(eventType: string, event: RazorpayWebhookBody): string {
  const paymentId = event.payload?.payment?.entity?.id;
  const orderId = event.payload?.order?.entity?.id;
  const key = typeof paymentId === "string" ? paymentId : typeof orderId === "string" ? orderId : "unknown";
  return `${eventType}:${key}`;
}

/**
 * The partner-webhook variant. The platform fallback above is only unique per payment, which is
 * wrong where one URL receives every host's events: `account.app.authorization_revoked` carries
 * no payment, so it would key as `…:unknown` and a second host's revocation would be swallowed
 * as a duplicate of the first. This one leads with the account and adds the refund id and
 * `created_at`, so distinct occurrences stay distinct and retries of one still collide.
 */
export function partnerFallbackEventId(eventType: string, accountId: string | null, event: RazorpayWebhookBody): string {
  const pick = (v: unknown) => (typeof v === "string" ? v : null);
  const key =
    pick(event.payload?.refund?.entity?.id) ??
    pick(event.payload?.payment?.entity?.id) ??
    pick(event.payload?.order?.entity?.id) ??
    (typeof event.created_at === "number" ? String(event.created_at) : "unknown");
  return `${accountId ?? "no-account"}:${eventType}:${key}`;
}
