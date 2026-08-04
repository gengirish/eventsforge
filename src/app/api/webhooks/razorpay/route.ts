import type { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { cancelPendingOrder, markOrderPaid } from "@/lib/checkout";
import { notifyRefundIssued } from "@/lib/notifications";
import { prisma } from "@/lib/prisma";
import { gatewayFeePaiseFrom, toPayment, toRefund, verifyWebhookSignatureFromEnv } from "@/lib/razorpay";
import { settleRefund } from "@/lib/refunds";
import type { ApiResponse } from "@/lib/api-response";

/**
 * POST /api/webhooks/razorpay — the **authoritative** payment path.
 *
 * `src/middleware.ts` classifies `/api/webhooks/*` as self-verifying and waves it through with
 * no Clerk session, so this handler is responsible for its own authentication. It has exactly
 * one credential: `HMAC_SHA256(raw body)` keyed by `RAZORPAY_WEBHOOK_SECRET`.
 *
 * ── Why the raw body ──────────────────────────────────────────────────────────
 *
 * `await req.text()` first, parse afterwards. Re-serializing parsed JSON changes key order and
 * whitespace, and the digest is over bytes — `JSON.stringify(await req.json())` produces a
 * signature that never matches and a webhook that never works. This is the single most common
 * way to break a webhook receiver and it fails only against the live gateway.
 *
 * ── Insert first, process second ──────────────────────────────────────────────
 *
 * Razorpay retries on any non-2xx and may deliver the same event more than once regardless.
 * Every event id is inserted into `WebhookEvent` **before** any work happens, against a unique
 * index on `(provider, eventId)`. A duplicate delivery loses that insert and returns 200
 * without touching an order — so replay protection is a database constraint rather than a
 * check-then-act race between two concurrent deliveries of the same event.
 *
 * That is belt to `markOrderPaid()`'s braces: even if two deliveries did get through, the
 * conditional `PENDING → PAID` claim means only one mints. Two independent guards, because the
 * failure they prevent is issuing a second batch of real tickets for one payment.
 *
 * ── Status codes are a retry protocol, not decoration ─────────────────────────
 *
 *   200 — handled, or a duplicate, or an event we do not act on. Do not send it again.
 *   400 — malformed body. Retrying will not help.
 *   401 — bad or missing signature. Never retried, never processed.
 *   503 — no webhook secret configured. Fail closed; a retry may succeed after a deploy.
 *   500 — we accepted it and then failed. **Please retry** — this is the case where a
 *         transient database error must not silently swallow a real payment.
 */

export const dynamic = "force-dynamic";

/** Razorpay sends the event id in a header; the body carries type and payload. */
const EVENT_ID_HEADER = "x-razorpay-event-id";
const SIGNATURE_HEADER = "x-razorpay-signature";

type WebhookDto = {
  received: true;
  /** False when this delivery was a replay of an event id already recorded. */
  processed: boolean;
  eventType: string | null;
};

function json<T>(body: ApiResponse<T>, status: number): Response {
  return Response.json(body, { status });
}

export async function POST(req: NextRequest): Promise<Response> {
  // Raw bytes, before anything parses them. See the note above.
  const rawBody = await req.text();

  const signature = req.headers.get(SIGNATURE_HEADER);
  if (!signature) {
    return json({ success: false, error: "Missing signature" }, 401);
  }

  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    // Fail closed, and say so loudly. An unset secret must never mean "accept anything" on the
    // one endpoint that turns money into tickets.
    console.error("[webhooks/razorpay] RAZORPAY_WEBHOOK_SECRET is not set; refusing to process");
    return json({ success: false, error: "Webhooks are not configured" }, 503);
  }

  if (!verifyWebhookSignatureFromEnv(rawBody, signature)) {
    return json({ success: false, error: "Invalid signature" }, 401);
  }

  // Signature checked — only now is it safe to parse.
  let event: RazorpayWebhookBody;
  try {
    event = JSON.parse(rawBody) as RazorpayWebhookBody;
  } catch {
    return json({ success: false, error: "Malformed JSON body" }, 400);
  }

  const eventType = typeof event?.event === "string" ? event.event : null;
  if (!eventType) {
    return json({ success: false, error: "Missing event type" }, 400);
  }

  // Prefer the header id. Fall back to a deterministic key derived from the payload so an
  // event without the header still dedupes rather than reprocessing on every retry.
  const eventId = req.headers.get(EVENT_ID_HEADER) ?? fallbackEventId(eventType, event);

  // ── Insert first ────────────────────────────────────────────────────────────
  let recordId: string;
  try {
    const created = await prisma.webhookEvent.create({
      data: {
        provider: "razorpay",
        eventId,
        eventType,
        payload: (event ?? {}) as Prisma.InputJsonValue,
      },
      select: { id: true },
    });
    recordId = created.id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      // Already seen. Acknowledge so Razorpay stops retrying, and process nothing.
      return json<WebhookDto>(
        { success: true, data: { received: true, processed: false, eventType } },
        200
      );
    }
    throw err;
  }

  // ── Process second ──────────────────────────────────────────────────────────
  try {
    await handleEvent(eventType, event);
    await prisma.webhookEvent.update({
      where: { id: recordId },
      data: { processedAt: new Date() },
    });
    return json<WebhookDto>(
      { success: true, data: { received: true, processed: true, eventType } },
      200
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[webhooks/razorpay] ${eventType} (${eventId}) failed:`, err);

    // Record why. The row stays with `processedAt` null so the reconcile cron and a human can
    // both find it, whichever answer goes back to Razorpay.
    await prisma.webhookEvent
      .update({ where: { id: recordId }, data: { error: message.slice(0, 1000) } })
      .catch(() => {});

    // An unmatched payment is final, not transient: acknowledge it so Razorpay stops retrying,
    // and leave the recorded row as the thing to reconcile. Everything else asks for a retry,
    // because the alternative is dropping a real payment silently.
    if (err instanceof UnmatchedPaymentError) {
      return json<WebhookDto>(
        { success: true, data: { received: true, processed: false, eventType } },
        200
      );
    }

    return json({ success: false, error: "Failed to process event" }, 500);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Event handling
// ─────────────────────────────────────────────────────────────────────────────

type RazorpayWebhookBody = {
  event?: string;
  payload?: {
    payment?: { entity?: Record<string, unknown> };
    order?: { entity?: Record<string, unknown> };
    refund?: { entity?: Record<string, unknown> };
  };
};

/**
 * A payment we cannot match to an order, and never will.
 *
 * Distinct from a generic failure so the route can record the reason on `WebhookEvent` and
 * still answer 200. Retrying does not help — the order does not exist — and a 24-hour retry
 * storm buries the one delivery a human actually needs to look at.
 */
class UnmatchedPaymentError extends Error {
  readonly unmatched = true;
  constructor(message: string) {
    super(message);
    this.name = "UnmatchedPaymentError";
  }
}

/**
 * Bounded wait for an order row that may be committing concurrently.
 *
 * Three quick attempts over roughly a second. Long enough to cover the narrow window where
 * `attachRazorpayOrder` has written the gateway id but the transaction has not landed;
 * short enough that a webhook handler never becomes a place requests go to sit. If it is not
 * there by then, it is not coming.
 */
async function waitForOrder(razorpayOrderId: string): Promise<boolean> {
  for (const delay of [150, 350, 600]) {
    await new Promise((r) => setTimeout(r, delay));
    const order = await prisma.order.findUnique({
      where: { razorpayOrderId },
      select: { id: true },
    });
    if (order) return true;
  }
  return false;
}

/**
 * Only the events that change an order's fate are acted on. Everything else is recorded and
 * acknowledged — a webhook receiver that 4xxs on an event type it does not care about turns
 * every unrelated gateway feature into a retry storm.
 */
async function handleEvent(eventType: string, event: RazorpayWebhookBody): Promise<void> {
  const entity = event.payload?.payment?.entity;

  switch (eventType) {
    case "payment.captured": {
      if (!entity) throw new Error("payment.captured carried no payment entity");
      const payment = toPayment(entity);
      if (!payment.orderId) {
        // Nothing to match it to. Recorded and acknowledged rather than retried forever.
        console.warn(`[webhooks/razorpay] payment.captured ${payment.id} has no order id`);
        return;
      }

      const result = await markOrderPaid({
        // The webhook only ever has the gateway's order id, never ours.
        razorpayOrderId: payment.orderId,
        reason: "WEBHOOK",
        payment: {
          razorpayPaymentId: payment.id,
          method: payment.method,
          amountPaise: payment.amountPaise,
          gatewayFeePaise: gatewayFeePaiseFrom(entity),
        },
        fulfill: true,
      });

      if (!result.ok) {
        // A transient write failure deserves a retry: nothing was recorded and the next
        // delivery can succeed.
        if (result.reason === "WRITE_FAILED") {
          throw new Error(`${result.reason}: ${result.message}`);
        }

        // ORDER_NOT_FOUND is the interesting one, and the first version got it wrong by
        // treating it as unconditionally retryable.
        //
        // The order is written at /hold, *before* the buyer ever reaches the gateway, so by
        // the time a payment is captured the row has almost always existed for minutes. A
        // miss is therefore far more likely to be a payment that is simply not ours — a
        // dashboard-created payment link, a different integration on the same merchant
        // account — than a race. Retrying that for Razorpay's full 24-hour window turns one
        // unmatched payment into a permanent stream of 500s and alert emails.
        //
        // So: retry briefly, in case it genuinely is the narrow window where
        // `attachRazorpayOrder` has not committed yet, then stop. The delivery stays recorded
        // with its reason and `processedAt` null, which is what makes it findable later —
        // acknowledging is not the same as discarding.
        if (result.reason === "ORDER_NOT_FOUND") {
          const found = await waitForOrder(payment.orderId);
          if (found) {
            const retry = await markOrderPaid({
              razorpayOrderId: payment.orderId,
              reason: "WEBHOOK",
              payment: {
                razorpayPaymentId: payment.id,
                method: payment.method,
                amountPaise: payment.amountPaise,
                gatewayFeePaise: gatewayFeePaiseFrom(entity),
              },
              fulfill: true,
            });
            if (retry.ok) return;
            if (retry.reason === "WRITE_FAILED") {
              throw new Error(`${retry.reason}: ${retry.message}`);
            }
          }

          // Deliberately not thrown. Recorded, alarming, and acknowledged.
          console.error(
            `[webhooks/razorpay] UNMATCHED PAYMENT ${payment.id} for gateway order ` +
              `${payment.orderId} — no such order after retry. Money may have been taken ` +
              `for something this system did not sell. Recorded for reconciliation.`
          );
          throw new UnmatchedPaymentError(
            `ORDER_NOT_FOUND: no order for ${payment.orderId} (payment ${payment.id})`
          );
        }

        console.error(
          `[webhooks/razorpay] payment.captured ${payment.id} not fulfillable: ${result.reason} — ${result.message}`
        );
      }
      return;
    }

    case "payment.failed": {
      if (!entity) return;
      const payment = toPayment(entity);
      if (!payment.orderId) return;

      const order = await prisma.order.findUnique({
        where: { razorpayOrderId: payment.orderId },
        select: { id: true },
      });
      if (!order) return;

      // Give the seats back immediately rather than waiting out the hold TTL. A failed payment
      // is the clearest signal there is that this cart is not going to convert, and on a
      // selling-out event those ten minutes are the difference between a sale and a bounce.
      await cancelPendingOrder(order.id, { status: "FAILED", reason: "Payment failed" });
      return;
    }

    // ── Refunds — PLAN-REFUNDS-SCANNER.md R3 ────────────────────────────────
    //
    // A Razorpay refund is asynchronous: `createRazorpayRefund()` returns `status: "pending"`
    // and the money moves minutes to days later. `settleRefund()` in `src/lib/refunds.ts` is
    // the *only* thing allowed to say the money actually moved, and it is matched on
    // `razorpayRefundId` (`@unique`) via `toRefund()` so this route never re-derives field
    // names. It never touches `Order.refundedPaise` — that was already bumped when the refund
    // was queued — and it is idempotent by the same conditional `WHERE status = 'PENDING'`
    // claim as every other money transition here, so a replay changes nothing.
    case "refund.processed":
    case "refund.failed": {
      const refundEntity = event.payload?.refund?.entity;
      if (!refundEntity) {
        console.warn(`[webhooks/razorpay] ${eventType} carried no refund entity`);
        return;
      }

      const refund = toRefund(refundEntity);
      if (!refund.id) {
        console.warn(`[webhooks/razorpay] ${eventType} carried a refund entity with no id`);
        return;
      }

      const outcome = eventType === "refund.processed" ? "PROCESSED" : "FAILED";
      const settled = await settleRefund({
        razorpayRefundId: refund.id,
        outcome,
        error: outcome === "FAILED" ? `Razorpay reported this refund as failed (${eventType})` : null,
      });

      if (!settled.found) {
        // Not a refund this app queued (a different integration on the same merchant account,
        // or a delivery that raced the create call). Recorded on WebhookEvent and acknowledged
        // rather than retried — there is no row here that will ever appear.
        console.warn(`[webhooks/razorpay] ${eventType} for unrecognised refund ${refund.id}`);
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
function fallbackEventId(eventType: string, event: RazorpayWebhookBody): string {
  const paymentId = event.payload?.payment?.entity?.id;
  const orderId = event.payload?.order?.entity?.id;
  const key = typeof paymentId === "string" ? paymentId : typeof orderId === "string" ? orderId : "unknown";
  return `${eventType}:${key}`;
}
