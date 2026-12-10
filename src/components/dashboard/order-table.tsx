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
              Event, ticket count, refunded amount and placed date live inside the Order cell, not
              in columns of their own (QA D11). The dashboard's content column is capped by
              `max-w-6xl` in dashboard/layout.tsx, so this table never gets more than ~1100px however
              wide the screen is, and nine columns need ~1180px even with every cell wrapping. A
              viewport breakpoint cannot help a container that stops growing: one layout, at every
              width. tests/e2e/qa-2026-12-05.spec.ts measures it at 1024, 1280 and 1536.
            */}
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Total</TableHead>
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
                <span className="mt-0.5 block font-sans text-xs whitespace-normal text-[var(--ink-muted)]">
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
              <TableCell className="numeric text-right font-medium">
                {formatPaise(order.totalPaise)}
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
              <TableCell className="max-w-[16rem] whitespace-normal">
                {order.status === "PAID" ? (
                  <div className="flex flex-wrap items-center gap-2">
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
                  <div className="flex flex-col items-start gap-2">
                    <p className="text-xs text-[var(--ink-muted)]">
                      UTR{" "}
                      <span className="numeric font-semibold text-[var(--ink)]">
                        {order.upiUtr ?? "not given"}
                      </span>
                      <br />
                      Match{" "}
                      <span className="numeric font-semibold text-[var(--ink)]">
                        {formatPaise(order.totalPaise)}
                      </span>{" "}
                      in your bank app
                    </p>
                    {/* The real action: opens the order, where Verify and Reject live. */}
                    <Link
                      href={`/dashboard/orders/${order.id}`}
                      className="inline-flex h-8 items-center rounded-[var(--radius-tight)] bg-primary px-3 text-xs font-semibold text-primary-foreground focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                    >
                      Review &amp; verify payment
                    </Link>
                    {/* Only sends a WhatsApp message; changes nothing about the order. */}
                    <WhatsappForwardButton orderId={order.id} kind="payment-received" />
                  </div>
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
