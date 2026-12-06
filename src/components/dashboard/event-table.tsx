import Link from "next/link";
import { formatCapacity, formatEventWindow, formatPaise } from "@/components/format";
import { Badge } from "@/components/ui/badge";
import type { EventSeatStats } from "@/components/dashboard/data";
import { EventStatusBadge } from "@/components/dashboard/states";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { EventListItemDto } from "@/app/api/_dto";
import { displayEventStatus } from "@/lib/event-display-status";
import { categoryClass } from "@/lib/categories";
import { CATEGORY_LABELS, getCity } from "@/lib/constants";

/**
 * The dashboard event list.
 *
 * Dates render with `formatEventWindow`, which takes the event's own `timezone` column — an
 * organizer in Dubai looking at a Bengaluru event sees the Bengaluru start time, because that
 * is the time their attendees will show up.
 *
 * "Seats sold" comes from the summed tier counters the server already computed. Nothing here
 * derives availability client-side from a payload that may be a minute old.
 */

export function EventTable({
  events,
  seats,
  now,
}: {
  events: EventListItemDto[];
  seats: Map<string, EventSeatStats>;
  /** Read once in the server page; a clock read in here would be a hydration hazard. */
  now: Date;
}) {
  return (
    // The table scrolls inside its own container, never the page (DESIGN.md §8).
    <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)]">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Event</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>When</TableHead>
            <TableHead className="text-right">Seats sold</TableHead>
            <TableHead className="text-right">Ticket types</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {events.map((event) => {
            const count = seats.get(event.id) ?? {
              sold: 0,
              total: 0,
              refundsPending: { count: 0, outstandingPaise: 0 },
            };
            const owed = event.status === "CANCELLED" ? count.refundsPending : null;
            const city = event.city ? getCity(event.city) : undefined;
            return (
              <TableRow key={event.id}>
                {/*
                  `min-w` matters more than `max-w` here. Without a floor the Event column
                  collapses to about 100px on a phone and titles break mid-syllable
                  ("Watercolou / r Basics"), because the table is competing for width with
                  four other columns. With a floor the table overflows into its own
                  horizontal scroll — which is what the container is for — and the title
                  wraps on word boundaries.
                */}
                <TableCell className="min-w-[15rem] max-w-[22rem] whitespace-normal">
                  {/* A category swatch beside the title, so the dashboard list uses the same
                      colour vocabulary the public cards do. */}
                  <span className="flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className={`${categoryClass(event.category)} cat-bar mt-1 h-4 w-1 shrink-0 rounded-full`}
                    />
                    <span className="min-w-0">
                      <Link
                        href={`/dashboard/events/${event.id}`}
                        // `break-word`, not `anywhere`: with a column floor in place a normal
                        // title should break between words, and only an genuinely unbreakable
                        // token should split.
                        className="font-semibold underline-offset-4 [overflow-wrap:break-word] hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                      >
                        {event.title}
                      </Link>
                      <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">
                        {CATEGORY_LABELS[event.category]}
                        {city ? ` · ${city.label}` : event.isOnline ? " · Online" : ""}
                        {event.venueName ? ` · ${event.venueName}` : ""}
                      </span>
                    </span>
                  </span>
                </TableCell>
                <TableCell>
                  <EventStatusBadge status={displayEventStatus(event, now)} />
                  {event.hiddenFromPublic ? (
                    <Badge variant="outline" className="mt-1.5">
                      Hidden
                    </Badge>
                  ) : null}
                  {owed && owed.count > 0 ? (
                    <Badge variant="warning" className="mt-1.5">
                      Refunds not started ({owed.count})
                    </Badge>
                  ) : null}
                </TableCell>
                <TableCell className="text-sm whitespace-nowrap text-[var(--ink-muted)]">
                  {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
                </TableCell>
                <TableCell className="numeric text-right font-medium">
                  {owed && owed.count > 0 ? (
                    <>
                      {count.sold} sold ·{" "}
                      <span title={`${formatPaise(owed.outstandingPaise)} not yet refunded`}>
                        {owed.count} not refunded
                      </span>
                    </>
                  ) : (
                    <>
                      {count.sold} / {formatCapacity(count.total)}
                    </>
                  )}
                </TableCell>
                <TableCell className="numeric text-right font-medium">
                  {event.tierCount}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
