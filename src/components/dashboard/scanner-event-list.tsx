import Link from "next/link";
import { KeyRound, MapPin, Monitor } from "lucide-react";
import { formatDateTime, formatEventWindow } from "@/components/format";
import { ScannerLink } from "@/components/dashboard/scanner-link";
import { EventStatusBadge } from "@/components/dashboard/states";
import type { ScannerEventRow } from "@/components/dashboard/data";
import { displayEventStatus, isFinishedEvent } from "@/lib/event-display-status";
import { Button } from "@/components/ui/button";

/**
 * One card per event on `/dashboard/scan`, each carrying the address of its door.
 *
 * A server component with a client island (`ScannerLink`) rather than a client component:
 * nothing here reacts to anything except the copy button, and the list is the whole page.
 *
 * **PIN state is stated on every row, not just the ones missing it.** "A PIN is set — 18/08/2026"
 * is what an organizer checks the morning of an event; a row that says nothing reads as fine and
 * is indistinguishable from a row nobody has configured.
 */
export function ScannerEventList({
  events,
  canManage,
  muted = false,
  now,
}: {
  events: readonly ScannerEventRow[];
  /** MANAGER+. Below it, the "set a PIN" link would land on a page the API refuses anyway. */
  canManage: boolean;
  /** Past and cancelled events: still reachable, visibly not today's job. */
  muted?: boolean;
  /** Read once in the server page, never in render. */
  now: Date;
}) {
  return (
    <ul className="space-y-3">
      {events.map((event) => {
        // A finished event needs no door warning: nobody is about to open it. The PIN still works.
        const finished = isFinishedEvent(event, now);
        return (
        <li
          key={event.id}
          className={
            muted
              ? "space-y-3 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-4 opacity-75"
              : "space-y-3 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-4"
          }
        >
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div className="min-w-0 space-y-1">
              <h3 className="text-base font-semibold [overflow-wrap:anywhere]">
                {canManage ? (
                  <Link
                    href={`/dashboard/events/${event.id}`}
                    className="underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                  >
                    {event.title}
                  </Link>
                ) : (
                  event.title
                )}
              </h3>
              <p className="text-sm text-[var(--ink-muted)]">
                {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
              </p>
              <p className="flex items-center gap-1.5 text-sm text-[var(--ink-muted)]">
                {event.isOnline ? (
                  <>
                    <Monitor className="size-3.5" aria-hidden />
                    Online
                  </>
                ) : (
                  <>
                    <MapPin className="size-3.5" aria-hidden />
                    {event.venueName ?? event.city ?? "Venue not set"}
                  </>
                )}
              </p>
            </div>
            <EventStatusBadge status={displayEventStatus(event, now)} />
          </div>

          <p className="flex items-center gap-1.5 text-sm">
            <KeyRound className="size-3.5 shrink-0" aria-hidden />
            {event.hasScannerPin ? (
              <span className="text-positive">
                A PIN is set
                {/* The event's own timezone, like every other timestamp about this event. */}
                {event.scannerPinSetAt
                  ? ` — ${formatDateTime(event.scannerPinSetAt, event.timezone)}`
                  : ""}
                .
              </span>
            ) : finished ? (
              <span className="text-[var(--ink-muted)]">No PIN set.</span>
            ) : (
              <span className="text-warning">
                No PIN set — door staff cannot open this scanner yet.
              </span>
            )}
          </p>

          <ScannerLink eventId={event.id} />

          {canManage && !event.hasScannerPin && !finished ? (
            <Button asChild variant="outline" size="sm">
              <Link href={`/dashboard/events/${event.id}`}>Set a door PIN</Link>
            </Button>
          ) : null}
        </li>
        );
      })}
    </ul>
  );
}
