import Link from "next/link";
import { formatDate, formatPaise } from "@/components/format";
import { OrderStatusBadge } from "@/components/dashboard/states";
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
 */

const IST = "Asia/Kolkata";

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
          </TableRow>
        </TableHeader>
        <TableBody>
          {orders.map((order) => (
            <TableRow key={order.id}>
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
                <OrderStatusBadge status={order.status} />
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
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
