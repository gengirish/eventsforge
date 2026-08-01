import Link from "next/link";
import { formatEventWindow } from "@/components/format";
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
}: {
  events: EventListItemDto[];
  seats: Map<string, { sold: number; total: number }>;
}) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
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
            const count = seats.get(event.id) ?? { sold: 0, total: 0 };
            const city = event.city ? getCity(event.city) : undefined;
            return (
              <TableRow key={event.id}>
                <TableCell>
                  <Link
                    href={`/dashboard/events/${event.id}`}
                    className="font-medium underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  >
                    {event.title}
                  </Link>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {CATEGORY_LABELS[event.category]}
                    {city ? ` · ${city.label}` : event.isOnline ? " · Online" : ""}
                    {event.venueName ? ` · ${event.venueName}` : ""}
                  </p>
                </TableCell>
                <TableCell>
                  <EventStatusBadge status={event.status} />
                </TableCell>
                <TableCell className="whitespace-nowrap text-sm">
                  {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {count.sold} / {count.total}
                </TableCell>
                <TableCell className="text-right tabular-nums">{event.tierCount}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
