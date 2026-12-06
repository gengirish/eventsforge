import Link from "next/link";
import { formatDate, formatDateTime, formatPaise } from "@/components/format";
import { OrderStatusBadge } from "@/components/dashboard/states";
import { OrderRowLink } from "@/components/dashboard/order-row-link";
import { ResendButton } from "@/components/dashboard/resend-button";
import { WhatsappButton } from "@/components/dashboard/whatsapp-button";
import { BookingWhatsAppBadge } from "@/components/dashboard/whatsapp-badge";
import { WhatsappForwardButton } from "@/components/dashboard/whatsapp-forward-button";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { OrderListItem } from "@/components/dashboard/data";

/**
 * The dashboard order list — every order across the org's events, newest first.
 *
 * Dates render DD/MM/YYYY in `Asia/Kolkata` (CLAUDE.md conventions) — orders are an internal
 * ops surface, not an attendee-facing one, so there is no per-event timezone to honour here the
 * way `EventTable` honours each event's own zone.
 *
 * The whole row opens the order (`OrderRowLink`), and the reference in the first cell stays a
 * real link — the row affordance is for the pointer, the link is what keyboard, right-click and
 * "copy link address" use. See `OrderRowLink` for why the row is not itself the link.
 */

const IST = "Asia/Kolkata";

/** True once a buyer has submitted a UTR on the direct-UPI rail and nobody has verified or
 * rejected it yet — the same predicate `AWAITING_PAYMENT_WHERE` in `data.ts` filters on, kept in
 * sync by eye since it is three field reads, not a query. */
function isAwaitingPayment(order: OrderListItem): boolean {
  return order.status === "PENDING" && order.paymentClaimedAt !== null;
}

export function OrderTable({ orders }: { orders: OrderListItem[] }) {
  return (
    <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)]">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Order</TableHead>
            <TableHead>Buyer</TableHead>
            <TableHead>Event</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Tickets</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Refunded</TableHead>
            <TableHead>Placed</TableHead>
            <TableHead>Ticket email</TableHead>
            <TableHead>WhatsApp</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {orders.map((order) => (
            <OrderRowLink key={order.id} orderId={order.id}>
              <TableCell className="font-mono text-sm">
                <Link
                  href={`/dashboard/orders/${order.id}`}
                  className="font-semibold underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                >
                  {order.reference}
                </Link>
              </TableCell>
              <TableCell className="min-w-[12rem] max-w-[16rem] whitespace-normal">
                <span className="block font-medium">{order.buyerName}</span>
                <span className="block text-xs text-[var(--ink-muted)]">{order.buyerEmail}</span>
              </TableCell>
              <TableCell className="min-w-[12rem] max-w-[18rem] whitespace-normal">
                {order.eventTitle}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <OrderStatusBadge status={order.status} />
                  {isAwaitingPayment(order) ? (
                    <Badge variant="warning">Awaiting verification</Badge>
                  ) : null}
                </div>
              </TableCell>
              <TableCell className="numeric text-right font-medium">
                {order.ticketCount}
              </TableCell>
              <TableCell className="numeric text-right font-medium">
                {formatPaise(order.totalPaise)}
              </TableCell>
              <TableCell className="numeric text-right font-medium">
                {order.refundedPaise > 0 ? formatPaise(order.refundedPaise) : "—"}
              </TableCell>
              <TableCell className="text-sm whitespace-nowrap text-[var(--ink-muted)]">
                {formatDate(order.createdAt, IST)}
              </TableCell>
              {/*
                State first, action second — deliberately in that order and in one cell.
                A resend button on its own invites a blind click; sitting next to "Never sent" or
                a failure badge, it is a response to something the operator can see. Only a PAID
                order has tickets to send, so those are the only rows with a resend/forward pair.
                An order still `isAwaitingPayment` has no ticket to send but does have a buyer worth
                telling their claim arrived — that row gets `payment-received` instead of a dash, so
                a backlog of UPI claims can be worked from this list without opening each one.
              */}
              <TableCell className="whitespace-nowrap">
                {order.status === "PAID" ? (
                  <div className="flex items-center gap-2">
                    {order.deliveryError ? (
                      <Badge variant="destructive" title={order.deliveryError}>
                        Failed
                      </Badge>
                    ) : order.deliveredAt ? (
                      <span className="text-xs text-[var(--ink-muted)]">
                        {formatDateTime(order.deliveredAt, IST)}
                      </span>
                    ) : (
                      <Badge variant="destructive">Never sent</Badge>
                    )}
                    <ResendButton
                      orderId={order.id}
                      buyerEmail={order.buyerEmail}
                      delivered={order.deliveredAt !== null}
                    />
                    <WhatsappForwardButton orderId={order.id} kind="ticket" />
                  </div>
                ) : isAwaitingPayment(order) ? (
                  <WhatsappForwardButton orderId={order.id} kind="payment-received" />
                ) : (
                  <span className="text-sm text-[var(--ink-muted)]">—</span>
                )}
              </TableCell>
              {/*
                WhatsApp via Omnly — the same state-then-action shape as the email cell. Resend is
                offered only where it can work: a paid booking whose buyer gave a number and ticked
                the WhatsApp box. Anything else would only earn a refusal toast.
              */}
              <TableCell className="whitespace-nowrap">
                <div className="flex items-center gap-2">
                  <BookingWhatsAppBadge whatsapp={order.whatsapp} />
                  {order.status === "PAID" && order.hasPhone && order.whatsappOptIn ? (
                    <WhatsappButton orderId={order.id} buyerName={order.buyerName} label="Resend" />
                  ) : null}
                </div>
              </TableCell>
            </OrderRowLink>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
