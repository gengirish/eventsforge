import { PAYMENT_ESCALATION_PREFIX, organizerNetPaise, splitPlatformFee } from "@/lib/checkout";
import { formatPaise } from "@/components/format";
import { gstPercentText } from "@/lib/gst-rules";
import type { OrderDetail } from "@/components/dashboard/data";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * Where this order's money went — the block an organizer needs to reconcile a settlement, and
 * the only place in the dashboard that shows a platform fee against the order that paid it.
 *
 * ── Every number is a stored snapshot, never a recomputation ──────────────────
 *
 * `platformFeeBpsSnapshot` and `feeBearerSnapshot` are read straight off the order.
 * CLAUDE.md is explicit that a historical fee must never be recomputed from the organization's
 * current settings: rates are editable, orders are not, and an old order re-priced at today's
 * rate is a ledger that disagrees with the money that actually moved. `organizerNetPaise()` is
 * imported for the same reason — it is the one definition of net, and it reads only stored
 * columns.
 *
 * ── Two blocks, because the fee bearer changes which one the fee appears in ───
 *
 * Under `BUYER` the fee sits *inside* `totalPaise`; under `ORGANIZER` it was never charged to
 * the buyer and still comes out of the settlement. Both subtract it from the net, which reads as
 * double-counting if the fee is shown once in a single running column. Splitting "what the buyer
 * paid" from "what reaches you" makes the difference legible instead: under ORGANIZER bearing
 * the fee simply does not appear in the first block.
 */

/** Statuses under which the buyer's money reached the organizer (or us, on the gateway rail). */
export function moneyReceived(status: OrderDetail["status"]): boolean {
  return status === "PAID" || status === "PARTIALLY_REFUNDED" || status === "REFUNDED";
}

/**
 * What to say about an order whose status is not a "received" one. Two shapes look unpaid by
 * status but are not "nothing reached you", and saying so would be the same false certainty as
 * the original D2 bug, in the other direction (review finding, 06/12/2026):
 *
 *  - **An escalated payment.** `escalateUnfulfillablePayment()` records a payment that arrived
 *    but could not become tickets (the seats were gone), leaves the order PENDING (or FAILED /
 *    CANCELLED for a late capture) and queues a full refund. Its marker is `deliveryError`
 *    starting with `PAYMENT_ESCALATION_PREFIX`.
 *  - **A UPI claim awaiting verification.** The buyer says they paid; only the organizer's bank
 *    app can say whether they did. A claim is not a payment, so the card asserts neither.
 */
function notReceivedLine(order: OrderDetail): string {
  if (order.deliveryError?.startsWith(PAYMENT_ESCALATION_PREFIX)) {
    return "A payment for this order was received, but tickets could not be issued — the seats were no longer available. A full refund has been queued; see Refunds below.";
  }
  if (order.status === "PENDING" && order.paymentClaimedAt) {
    return "The buyer says they have paid. Nothing is confirmed until you check your bank or UPI app and verify the payment.";
  }
  return order.status === "PENDING"
    ? "Not paid yet — nothing has reached you."
    : "This order was not paid — nothing has reached you.";
}

/** A `<dl>` row. `sign` is display only — the arithmetic is done by `organizerNetPaise()`. */
function Line({
  label,
  paise,
  sign,
  muted = false,
  strong = false,
}: {
  label: string;
  paise: number;
  sign?: "+" | "−";
  muted?: boolean;
  strong?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1">
      <dt className={muted ? "text-sm text-[var(--ink-muted)]" : "text-sm"}>{label}</dt>
      <dd
        className={
          strong
            ? "numeric text-sm font-semibold"
            : muted
              ? "numeric text-sm text-[var(--ink-muted)]"
              : "numeric text-sm"
        }
      >
        {sign ?? ""}
        {formatPaise(paise)}
      </dd>
    </div>
  );
}

export function OrderMoneyCard({ order }: { order: OrderDetail }) {
  const buyerBears = order.feeBearerSnapshot === "BUYER";
  const isDirectUpi = order.paymentMode === "UPI_VPA";
  // The connected rail: the buyer paid the organizer's own Razorpay account. Like direct UPI,
  // nothing passes through IntelliForge, so there is no platform fee, no net owed and no payout.
  const isConnected = order.paymentMode === "RAZORPAY_CONNECT";
  /*
   * Did money actually arrive? A refund does not un-pay an order: `REFUNDED` and
   * `PARTIALLY_REFUNDED` are orders that were paid and then (partly) paid back, so the money
   * did reach the organizer — the refunded part is shown as its own line. This used to be
   * `status === "PAID"`, which told the organizer a refunded gateway order had "not settled",
   * and the direct-UPI / connected branches did not consult it at all — so a PENDING ₹2,000
   * UPI order claimed "the full ₹2,000.00 reached your account directly" (QA D2, 05/12/2026).
   */
  const received = moneyReceived(order.status);

  const net = organizerNetPaise({
    totalPaise: order.totalPaise,
    platformFeePaise: order.platformFeePaise,
    feeGstPaise: order.feeGstPaise,
    gatewayFeePaise: order.gatewayFeePaise,
    refundedPaise: order.refundedPaise,
    feeBearerSnapshot: order.feeBearerSnapshot,
  });
  const ticketGstLabel = `GST on tickets (${gstPercentText(order.ticketGstBpsSnapshot)})`;
  const feeGstLabel = `GST on platform fee (${gstPercentText(order.feeGstBpsSnapshot)})`;

  const ratePart = `${(order.platformFeeBpsSnapshot / 100).toFixed(2)}%`;
  /*
   * QA D9: the whole fee used to sit beside the percentage alone — "Platform fee (2.00%) ₹15.50"
   * on a ₹25 cart reads as 62%. It was ₹0.50 at 2% plus a flat ₹3 per paid ticket. Shown as its
   * two parts whenever the stored columns split cleanly; one line otherwise.
   */
  const feeParts = splitPlatformFee(order);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Money</CardTitle>
        <CardDescription>
          {isConnected ? (
            "This order is on the “Your Razorpay account” rail. No platform fee applies to it."
          ) : (
            <>
              Priced at {ratePart} plus any flat per-ticket component, the rate stored on this
              order when it was placed. Changing your fee settings never re-prices it.
            </>
          )}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-6">
        <div>
          <p className="label-caps mb-1 text-[var(--ink-faint)]">What the buyer paid</p>
          <dl className="divide-y divide-[var(--line)]">
            <Line label="Tickets" paise={order.subtotalPaise} />
            {order.discountPaise > 0 ? (
              <Line label="Promo discount" paise={order.discountPaise} sign="−" />
            ) : null}
            {/* Only under BUYER bearing is the fee part of what the buyer was charged. Under
                ORGANIZER it is absent here by design and appears only in the block below. */}
            {buyerBears && order.platformFeePaise > 0 ? (
              feeParts && feeParts.perTicketPaise > 0 ? (
                <>
                  <Line label={`Platform fee (${ratePart})`} paise={feeParts.percentPaise} sign="+" />
                  <Line label="Per-ticket fee" paise={feeParts.perTicketPaise} sign="+" />
                </>
              ) : (
                <Line label={`Platform fee (${ratePart})`} paise={order.platformFeePaise} sign="+" />
              )
            ) : null}
            {buyerBears && order.feeGstPaise > 0 ? (
              <Line label={feeGstLabel} paise={order.feeGstPaise} sign="+" />
            ) : null}
            {/* Ticket GST is always the buyer's, whoever bears the platform fee. */}
            {order.ticketGstPaise > 0 ? (
              <Line label={ticketGstLabel} paise={order.ticketGstPaise} sign="+" />
            ) : null}
            <Line
              label={received ? "Buyer paid" : order.status === "PENDING" ? "Buyer owes" : "Order total"}
              paise={order.totalPaise}
              strong
            />
          </dl>
        </div>

        <div>
          <p className="label-caps mb-1 text-[var(--ink-faint)]">What reaches you</p>

          {!received ? (
            /*
              Checked before the rail, on purpose: no rail may describe money arriving on an
              order that was never paid. "Nothing has reached you" is true on all three.
            */
            <p className="py-1 text-sm text-[var(--ink-muted)]">{notReceivedLine(order)}</p>
          ) : isConnected ? (
            <div className="space-y-2 py-1">
              <p className="text-sm text-[var(--ink-muted)]">
                Paid directly to your Razorpay account. This money never passed through
                IntelliForge, so there is no net for us to settle — Razorpay pays it out to you
                on its own schedule, after its own fee.
              </p>
              {order.refundedPaise > 0 ? (
                <p className="text-sm text-[var(--ink-muted)]">
                  {formatPaise(order.refundedPaise)} has been refunded — refunds on this rail
                  come out of your own Razorpay account.
                </p>
              ) : null}
            </div>
          ) : isDirectUpi ? (
            /*
              The direct-UPI rail never routes money through IntelliForge — the buyer paid the
              organizer's own VPA. There is no settlement to compute and reporting a "net" here
              would imply one is coming.
            */
            <div className="space-y-2 py-1">
              <p className="text-sm text-[var(--ink-muted)]">
                Paid straight to your UPI id. This money never passed through IntelliForge, so
                there is nothing for us to settle — the full{" "}
                <span className="numeric">{formatPaise(order.totalPaise)}</span> reached your
                account directly.
              </p>
              {order.platformFeePaise > 0 ? (
                /*
                  This rail cannot collect a take rate — the money goes buyer → organizer with no
                  point at which anything can be deducted (CLAUDE.md, "Direct UPI collection").
                  Harmless while the fee is 0; if a rate is ever restored, an order priced with a
                  fee that was never collectable should say so rather than sit in the ledger
                  looking settled.
                */
                <p className="text-sm text-[var(--warning)]">
                  A platform fee of {formatPaise(order.platformFeePaise)} was priced into this
                  order, but the direct-UPI rail has no point at which it can be deducted. It was
                  not collected.
                </p>
              ) : null}
              {order.refundedPaise > 0 ? (
                <p className="text-sm text-[var(--ink-muted)]">
                  {formatPaise(order.refundedPaise)} has been refunded — on this rail you pay that
                  back yourself, through the channel that collected it.
                </p>
              ) : null}
            </div>
          ) : (
            <dl className="divide-y divide-[var(--line)]">
              <Line label="Buyer paid" paise={order.totalPaise} muted />
              {order.platformFeePaise > 0 ? (
                <Line label="Platform fee" paise={order.platformFeePaise} sign="−" />
              ) : null}
              {order.feeGstPaise > 0 ? (
                <Line label="GST on platform fee" paise={order.feeGstPaise} sign="−" />
              ) : null}
              {order.gatewayFeePaise > 0 ? (
                <Line label="Razorpay fee" paise={order.gatewayFeePaise} sign="−" />
              ) : (
                /*
                  Razorpay reports its cut only on capture, so 0 on a gateway order means the
                  confirmation path did not carry it — not that the gateway was free. Saying
                  "₹0.00" would overstate the net by whatever Razorpay actually took.
                */
                <div className="flex items-baseline justify-between gap-4 py-1">
                  <dt className="text-sm">Razorpay fee</dt>
                  <dd className="text-sm text-[var(--ink-muted)]">Not reported yet</dd>
                </div>
              )}
              {order.refundedPaise > 0 ? (
                <Line label="Refunded" paise={order.refundedPaise} sign="−" />
              ) : null}
              <Line label="Your net" paise={net} strong />
              {order.ticketGstPaise > 0 ? (
                /* Paid out with the ticket money, not deducted: remitting it is the organizer's. */
                <p className="pt-2 text-xs text-[var(--ink-muted)]">
                  Includes {formatPaise(order.ticketGstPaise)} GST collected on your tickets, which
                  is yours to remit.
                </p>
              ) : null}
            </dl>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
