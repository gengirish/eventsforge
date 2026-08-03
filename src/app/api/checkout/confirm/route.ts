import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { markOrderPaid, type MarkOrderPaidFailureReason } from "@/lib/checkout";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  fetchRazorpayPayment,
  isRazorpayConfigured,
  verifyPaymentSignatureFromEnv,
} from "@/lib/razorpay";
import { checkoutConfirmSchema, firstIssueMessage } from "@/lib/validations";

/**
 * POST /api/checkout/confirm — the **client fallback** half of the dual-path idempotency spine
 * (CLAUDE.md, "Payment — dual-path idempotency").
 *
 * The webhook is authoritative. This exists because the webhook is also asynchronous: Razorpay
 * may take seconds to deliver it, and the buyer is sitting on a spinner having already been
 * charged. So the browser reports the payment too, and whichever path arrives first mints the
 * tickets. Both funnel into `markOrderPaid()`, whose conditional `PENDING → PAID` claim means
 * the loser writes nothing and reports `alreadyPaid: true`. That guard is the only thing
 * between a duplicate confirm and a double-issued ticket batch.
 *
 * ── What this route will not do ───────────────────────────────────────────────
 *
 * It will not take the client's word that a payment happened. The caller is the buyer's own
 * browser and everything in the body is attacker-controlled, so there are exactly two ways to
 * establish that money moved:
 *
 *   1. the `order_id|payment_id` HMAC, signed with the API key secret, which only Razorpay can
 *      produce; or
 *   2. re-fetching the payment from Razorpay and reading its status directly.
 *
 * A request with neither is refused. `markOrderPaid()` independently re-checks the captured
 * amount against `Order.totalPaise`, so a valid signature over a short payment still mints
 * nothing.
 *
 * The single exception is a ₹0 order, which never reached a gateway to have a signature. Its
 * proof is the order row itself: `totalPaise === 0` is a server-side fact, and
 * `markOrderPaid({ reason: "FREE" })` refuses to apply that reason to an order with a non-zero
 * total (`FREE_REASON_ON_PAID_ORDER`).
 */

export const dynamic = "force-dynamic";

/** Higher than /hold: a buyer polling after payment is legitimate, and this reserves nothing. */
const CONFIRM_RATE_LIMIT = 20;
const CONFIRM_RATE_WINDOW_MS = 60_000;

type ConfirmDto = {
  orderId: string;
  reference: string;
  status: "PAID";
  ticketCount: number;
  /** True when the webhook (or another tab) got there first. Nothing was re-issued. */
  alreadyPaid: boolean;
  /** Best-effort. A delivery failure never un-pays an order — it lands in Order.deliveryError. */
  delivered: boolean;
};

/**
 * Failure → status.
 *
 * The inventory group is the important one. `HOLD_EXPIRED` / `HOLD_EMPTY` mean the buyer paid
 * for seats the reap had already returned to sale: `markOrderPaid()` rolls back, records the
 * payment, and queues a full refund. That is a 409 rather than a 500 — the server did not
 * malfunction, the seats genuinely went — and the message has to be honest about the money.
 */
const STATUS_BY_REASON: Record<MarkOrderPaidFailureReason, number> = {
  ORDER_NOT_FOUND: 404,
  ORDER_NOT_PAYABLE: 409,
  PAYMENT_ID_REQUIRED: 400,
  FREE_REASON_ON_PAID_ORDER: 400,
  AMOUNT_MISMATCH: 409,
  NO_HOLD: 409,
  HOLD_EXPIRED: 409,
  HOLD_EMPTY: 409,
  HOLD_RELEASED: 409,
  HOLD_NOT_FOUND: 409,
  NO_ORDER_ITEMS: 409,
  INVENTORY_MISMATCH: 409,
  WRITE_FAILED: 500,
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const ip = getClientIp(req);
  if (!(await rateLimitAsync(ip, CONFIRM_RATE_LIMIT, CONFIRM_RATE_WINDOW_MS))) {
    return apiError("Too many requests. Wait a moment and try again.", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = checkoutConfirmSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  // Only the two facts needed to decide *how* to verify. Everything else — the amount check,
  // the hold, the mint — is markOrderPaid()'s, working from its own read.
  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: { id: true, status: true, totalPaise: true, razorpayOrderId: true },
  });
  if (!order) return apiError("Order not found", 404);

  // Already settled by the webhook. Report success rather than an error: the buyer's browser
  // asking twice is the normal case this route exists to serve, not a fault.
  if (order.status === "PAID") {
    const counted = await prisma.ticket.count({ where: { orderId: order.id } });
    const reference = await referenceFor(order.id);
    return apiOk<ConfirmDto>({
      orderId: order.id,
      reference,
      status: "PAID",
      ticketCount: counted,
      alreadyPaid: true,
      delivered: false,
    });
  }

  // ── The free path. No gateway, no signature. ────────────────────────────────
  if (order.totalPaise === 0) {
    return shape(await markOrderPaid({ orderId: order.id, reason: "FREE", fulfill: true }));
  }

  // ── The paid path. Establish that money actually moved. ─────────────────────
  const { razorpay_order_id: rzpOrderId, razorpay_payment_id: rzpPaymentId } = input;
  const signature = input.razorpay_signature;

  if (!rzpOrderId || !rzpPaymentId) {
    return apiError("This order requires a payment reference to confirm", 400);
  }

  // The gateway order id must match the one *we* attached to this order. Without this check a
  // caller could present a genuine, correctly-signed payment for a different (cheaper) order
  // and have it confirm this one.
  if (order.razorpayOrderId && order.razorpayOrderId !== rzpOrderId) {
    return apiError("That payment does not belong to this order", 409);
  }

  let verified = false;
  if (signature && verifyPaymentSignatureFromEnv(rzpOrderId, rzpPaymentId, signature)) {
    verified = true;
  } else if (isRazorpayConfigured()) {
    // No signature, or one that did not check out. Ask the gateway directly rather than
    // refusing outright — a real buyer whose browser mangled the callback has still paid.
    const fetched = await fetchRazorpayPayment(rzpPaymentId);
    if (!fetched.ok) {
      const status = fetched.reason === "NOT_FOUND" ? 404 : 502;
      return apiError(
        fetched.reason === "NOT_FOUND"
          ? "That payment could not be found"
          : "Could not reach the payment gateway. Your tickets will arrive shortly if the payment succeeded.",
        status
      );
    }
    const payment = fetched.value;
    // Belt and braces: the gateway's own record has to agree about which order it paid.
    verified =
      payment.status === "captured" &&
      (!payment.orderId || payment.orderId === rzpOrderId);
  }

  if (!verified) {
    // Fail closed. An unverifiable payment mints nothing — the webhook will settle it if it
    // was real.
    return apiError("This payment could not be verified", 400);
  }

  return shape(
    await markOrderPaid({
      orderId: order.id,
      reason: "CLIENT",
      payment: { razorpayPaymentId: rzpPaymentId },
      fulfill: true,
    })
  );
});

async function referenceFor(orderId: string): Promise<string> {
  const row = await prisma.order.findUnique({
    where: { id: orderId },
    select: { reference: true },
  });
  return row?.reference ?? "";
}

function shape(result: Awaited<ReturnType<typeof markOrderPaid>>): Response {
  if (!result.ok) {
    const status = STATUS_BY_REASON[result.reason] ?? 400;
    return Response.json(
      {
        success: false,
        error: result.message,
        reason: result.reason,
        // Present when the payment was taken but could not be turned into tickets. The buyer
        // needs to know a refund is queued, not just that something went wrong.
        ...(result.escalation ? { refundQueued: Boolean(result.escalation.refundId) } : {}),
      },
      { status }
    );
  }

  return Response.json(
    {
      success: true,
      data: {
        orderId: result.orderId,
        reference: result.reference,
        status: "PAID",
        ticketCount: result.ticketCount,
        alreadyPaid: result.alreadyPaid,
        delivered: result.delivery?.delivered ?? false,
      } satisfies ConfirmDto,
    },
    { status: 200 }
  );
}
