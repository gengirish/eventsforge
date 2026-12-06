import Link from "next/link";
import { formatDate, formatDateTime, formatPaise } from "@/components/format";
import { OrderStatusBadge } from "@/components/dashboard/states";
import { OrderRowLink } from "@/components/dashboard/order-row-link";
import { ResendButton } from "@/components/dashboard/resend-button";
import { WhatsappButton } from "@/components/dashboard/whatsapp-button";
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
import { isAwaitingStale } from "@/lib/order-staleness";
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

export function OrderTable({ orders, now }: { orders: OrderListItem[]; now: Date }) {
  return (
    <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)]">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Order</TableHead>
            <TableHead>Buyer</TableHead>
            {/*
              Below xl the Event, Tickets, Refunded and Placed columns fold into the Order cell
              (QA D11) so the table fits 1024px with no horizontal scroll. Same data, shown
              once on screen at either width.
            */}
            <TableHead className="hidden xl:table-cell">Event</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="hidden text-right xl:table-cell">Tickets</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="hidden text-right xl:table-cell">Refunded</TableHead>
            <TableHead className="hidden xl:table-cell">Placed</TableHead>
            <TableHead>Ticket email</TableHead>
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
                <span className="mt-0.5 block font-sans text-xs whitespace-normal text-[var(--ink-muted)] xl:hidden">
                  {order.eventTitle}
                  <br />
                  {formatDate(order.createdAt, IST)} · {order.ticketCount}{" "}
                  {order.ticketCount === 1 ? "ticket" : "tickets"}
                  {order.refundedPaise > 0 ? ` · ${formatPaise(order.refundedPaise)} refunded` : ""}
                </span>
              </TableCell>
              <TableCell className="max-w-[14rem] whitespace-normal">
                <span className="block font-medium">{order.buyerName}</span>
                <span className="block text-xs [overflow-wrap:anywhere] text-[var(--ink-muted)]">{order.buyerEmail}</span>
              </TableCell>
              <TableCell className="hidden max-w-[18rem] whitespace-normal xl:table-cell xl:min-w-[12rem]">
                {order.eventTitle}
              </TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1.5">
                  <OrderStatusBadge status={order.status} />
                  {isAwaitingPayment(order) ? (
                    <Badge variant="warning">Awaiting verification</Badge>
                  ) : null}
                  {isAwaitingStale(order, now) ? (
                    <Badge variant="destructive">Awaiting &gt; 7 days</Badge>
                  ) : null}
                </div>
              </TableCell>
              <TableCell className="numeric hidden text-right font-medium xl:table-cell">
                {order.ticketCount}
              </TableCell>
              <TableCell className="numeric text-right font-medium">
                {formatPaise(order.totalPaise)}
              </TableCell>
              <TableCell className="numeric hidden text-right font-medium xl:table-cell">
                {order.refundedPaise > 0 ? formatPaise(order.refundedPaise) : "—"}
              </TableCell>
              <TableCell className="hidden text-sm whitespace-nowrap text-[var(--ink-muted)] xl:table-cell">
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
              <TableCell className="max-w-[16rem] whitespace-normal xl:max-w-none xl:whitespace-nowrap">
                {order.status === "PAID" ? (
                  <div className="flex flex-wrap items-center gap-2 xl:flex-nowrap">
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
                    <WhatsappButton orderId={order.id} buyerName={order.buyerName} />
                    <WhatsappForwardButton orderId={order.id} kind="ticket" />
                  </div>
                ) : isAwaitingPayment(order) ? (
                  <WhatsappForwardButton orderId={order.id} kind="payment-received" />
                ) : (
                  <span className="text-sm text-[var(--ink-muted)]">—</span>
                )}
              </TableCell>
            </OrderRowLink>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
