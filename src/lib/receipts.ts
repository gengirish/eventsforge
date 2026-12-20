import crypto from "node:crypto";
import type { OrderStatus, PaymentMode, RefundStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * The buyer's payment receipt — `/receipt/[token]`.
 *
 * **Its own credential.** `Ticket.token` would have been the easy key and is the wrong one: a
 * ticket can be handed on, and its new holder must not learn what the buyer paid. So the order
 * carries a separate token, and only the buyer's copy of the ticket email contains it.
 *
 * **Every amount is a stored snapshot.** Nothing here reads `Organization`'s fee or GST settings —
 * a receipt that re-priced an old order at today's rate would disagree with the money that moved.
 *
 * **It is a payment receipt, not a GST tax invoice.** No GSTIN, legal name or invoice number is
 * stored anywhere in this system, and the page says so rather than leaving a buyer to assume.
 */

/** Statuses under which the buyer's money arrived. A refund does not un-pay an order. */
const RECEIVED: readonly OrderStatus[] = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"];

function hasReceipt(order: { status: OrderStatus; totalPaise: number }): boolean {
  return order.totalPaise > 0 && RECEIVED.includes(order.status);
}

/**
 * The order's receipt token, minted on first use. `null` when there is nothing to receipt (free or
 * unpaid) **or when anything goes wrong**: its caller is ticket delivery, and a receipt link is
 * never worth a ticket email. Call it after the payment has committed — the payment transaction
 * is a lock window and is exactly four statements.
 *
 * The conditional UPDATE is the guard, not the read above it: two concurrent sends both see NULL,
 * one wins, and the loser re-reads the winner's token so both emails carry the same working link.
 */
export async function ensureReceiptToken(orderId: string): Promise<string | null> {
  try {
    const select = { receiptToken: true, status: true, totalPaise: true } as const;
    const order = await prisma.order.findUnique({ where: { id: orderId }, select });
    if (!order || !hasReceipt(order)) return null;
    if (order.receiptToken) return order.receiptToken;

    const token = crypto.randomBytes(32).toString("base64url");
    const claimed = await prisma.order.updateMany({
      where: { id: orderId, receiptToken: null },
      data: { receiptToken: token },
    });
    if (claimed.count === 1) return token;

    return (await prisma.order.findUnique({ where: { id: orderId }, select }))?.receiptToken ?? null;
  } catch (err) {
    console.error(`[receipts] could not issue a receipt link for ${orderId}`, err);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure halves
// ─────────────────────────────────────────────────────────────────────────────

const METHOD_LABELS: Record<string, string> = {
  card: "Card",
  upi: "UPI",
  netbanking: "Netbanking",
  wallet: "Wallet",
  emi: "EMI",
  paylater: "Pay later",
};

export type ReceiptPayment = {
  method: string;
  /** Null when there is no reference the buyer could look up. */
  reference: { label: string; value: string } | null;
};

/**
 * How the money moved, in words the buyer can match against their own bank statement.
 *
 * Decided from the rail snapshot. A `manual_…` id is synthesized by us for money collected outside
 * Razorpay; printing it as a "payment ID" would send a buyer looking for something that does not
 * exist, so only a real `pay_…` id or the buyer's own UTR is ever shown.
 */
export function describePayment(order: {
  paymentModeSnapshot: PaymentMode;
  paymentMethod: string | null;
  razorpayPaymentId: string | null;
  upiUtr: string | null;
}): ReceiptPayment {
  if (order.paymentModeSnapshot === "UPI_VPA") {
    return {
      method: order.upiUtr ? "UPI, paid to the organizer" : "Paid to the organizer",
      reference: order.upiUtr ? { label: "UPI reference (UTR)", value: order.upiUtr } : null,
    };
  }
  if (!order.razorpayPaymentId?.startsWith("pay_")) {
    return { method: "Recorded by the organizer", reference: null };
  }
  const label = order.paymentMethod ? METHOD_LABELS[order.paymentMethod.toLowerCase()] : undefined;
  return {
    method: label ? `${label}, through Razorpay` : "Razorpay",
    reference: { label: "Razorpay payment ID", value: order.razorpayPaymentId },
  };
}

/**
 * Split what has been refunded into "sent" and "still on its way".
 *
 * `Order.refundedPaise` moves when a refund is *queued*, so on its own it would tell a buyer they
 * have money back that nobody has sent. Sent means the gateway processed it, or the organizer
 * recorded their own transfer (`payoutMarkedAt` — an offline refund keeps `status = FAILED`).
 */
export function splitRefunds(
  refundedPaise: number,
  refunds: { amountPaise: number; status: RefundStatus; payoutMarkedAt: Date | null }[]
): { sentPaise: number; pendingPaise: number } {
  const sent = refunds
    .filter((r) => r.status === "PROCESSED" || r.payoutMarkedAt !== null)
    .reduce((sum, r) => sum + r.amountPaise, 0);
  const sentPaise = Math.min(sent, refundedPaise);
  return { sentPaise, pendingPaise: refundedPaise - sentPaise };
}

// ─────────────────────────────────────────────────────────────────────────────
// The read behind the page
// ─────────────────────────────────────────────────────────────────────────────

/**
 * An allowlist of what the holder of a receipt link may see. Absent on purpose: the buyer's email
 * and phone, every ticket token and attendee name (a forwarded receipt must not admit anybody),
 * Razorpay's cut, and a platform fee the *organizer* bore — that one was never charged to the buyer.
 *
 * An unknown token and an order with nothing to receipt are the same `null`, so the 404 confirms
 * nothing.
 */
export async function loadReceipt(token: string) {
  if (!token || token.length < 16) return null;

  const order = await prisma.order.findUnique({
    where: { receiptToken: token },
    select: {
      reference: true,
      status: true,
      buyerName: true,
      paidAt: true,
      subtotalPaise: true,
      discountPaise: true,
      platformFeePaise: true,
      feeGstPaise: true,
      feeGstBpsSnapshot: true,
      ticketGstPaise: true,
      ticketGstBpsSnapshot: true,
      totalPaise: true,
      refundedPaise: true,
      feeBearerSnapshot: true,
      paymentModeSnapshot: true,
      paymentMethod: true,
      razorpayPaymentId: true,
      upiUtr: true,
      items: {
        select: { id: true, tierNameSnapshot: true, quantity: true, unitPricePaise: true },
        orderBy: { id: "asc" },
      },
      refunds: { select: { amountPaise: true, status: true, payoutMarkedAt: true } },
      event: { select: { title: true, startsAt: true, timezone: true } },
      org: { select: { name: true, supportEmail: true } },
    },
  });
  if (!order || !hasReceipt(order)) return null;

  const buyerBoreFee = order.feeBearerSnapshot === "BUYER";
  return {
    reference: order.reference,
    buyerName: order.buyerName,
    paidAt: order.paidAt?.toISOString() ?? null,
    items: order.items,
    subtotalPaise: order.subtotalPaise,
    discountPaise: order.discountPaise,
    bookingFeePaise: buyerBoreFee ? order.platformFeePaise : 0,
    bookingFeeGstPaise: buyerBoreFee ? order.feeGstPaise : 0,
    feeGstBps: order.feeGstBpsSnapshot,
    ticketGstPaise: order.ticketGstPaise,
    ticketGstBps: order.ticketGstBpsSnapshot,
    totalPaise: order.totalPaise,
    refunds: splitRefunds(order.refundedPaise, order.refunds),
    payment: describePayment(order),
    event: {
      title: order.event.title,
      startsAt: order.event.startsAt.toISOString(),
      timezone: order.event.timezone,
    },
    org: order.org,
  };
}

export type Receipt = NonNullable<Awaited<ReturnType<typeof loadReceipt>>>;
