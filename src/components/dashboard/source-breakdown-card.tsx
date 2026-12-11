import Link from "next/link";
import { formatPaise } from "@/components/format";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ATTRIBUTION_FILTER_NONE } from "@/lib/attribution";
import type { SourceBreakdown } from "@/lib/attribution-report";

/**
 * "Bookings by source" on `/dashboard/events/[id]` — which link each paid booking came from.
 *
 * Pure presentation: `loadSourceBreakdown()` groups (case-insensitively) and totals, and every
 * figure here is printed as received — nothing is added up in the component. Renders nothing
 * until the event has a paid booking, so a new event does not carry an empty table.
 *
 * Tagged rows link to the orders list filtered to exactly the group the row counts: both sides
 * of the (source, image code) key are always sent, an empty side as `ATTRIBUTION_FILTER_NONE`,
 * plus `paid=1` for the same PAID / PARTIALLY_REFUNDED set. Sending only the non-empty side would
 * list every Instagram order under an "Instagram, no image code" row. The Untagged row has no
 * link: it also holds orders tagged with only a medium or campaign, which no filter expresses.
 */

function ordersHref(eventId: string, source: string | null, content: string | null): string {
  const q = new URLSearchParams({
    eventId,
    source: source ?? ATTRIBUTION_FILTER_NONE,
    content: content ?? ATTRIBUTION_FILTER_NONE,
    paid: "1",
  });
  return `/dashboard/orders?${q.toString()}`;
}

export function SourceBreakdownCard({
  eventId,
  breakdown,
}: {
  eventId: string;
  breakdown: SourceBreakdown;
}) {
  if (breakdown.totals.orders <= 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Bookings by source</CardTitle>
        <CardDescription>
          Bookings from untagged links, or from a guest who opened the link on another device or
          browser, count as Untagged.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-0">
        {/* Scrolls sideways on a phone rather than squeezing five columns into 360px. */}
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Source</TableHead>
                <TableHead>Image code</TableHead>
                <TableHead className="text-right">Orders</TableHead>
                <TableHead className="text-right">Tickets</TableHead>
                <TableHead className="text-right">Collected</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {breakdown.rows.map((row) => {
                const untagged = row.source === null && row.content === null;
                const key = `${row.source ?? ""}\u0000${row.content ?? ""}`;
                return (
                  <TableRow key={key}>
                    <TableCell className="font-medium">
                      {untagged ? (
                        "Untagged"
                      ) : row.source ? (
                        <Link
                          href={ordersHref(eventId, row.source, row.content)}
                          className="rounded-sm underline underline-offset-2 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                        >
                          {row.source}
                        </Link>
                      ) : (
                        <Link
                          href={ordersHref(eventId, null, row.content)}
                          className="rounded-sm text-[var(--ink-muted)] underline underline-offset-2 focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                        >
                          No source
                        </Link>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs">{row.content ?? "—"}</TableCell>
                    <TableCell className="numeric text-right">{row.orders}</TableCell>
                    <TableCell className="numeric text-right">{row.tickets}</TableCell>
                    <TableCell className="numeric text-right">{formatPaise(row.collectedPaise)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
