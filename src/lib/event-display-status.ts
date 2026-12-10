import type { EventStatus } from "@prisma/client";

/**
 * Derived display status for an event (QA D8).
 *
 * `EventStatus` is not changed and nothing writes `COMPLETED` automatically, by design. So a
 * PUBLISHED event whose end has passed would read "Published" for ever on the dashboard. This
 * derives `ENDED` for display only: it is never stored, never sent to an API and never used to
 * decide whether anyone may buy (`takeHold()` decides that from `endsAt` itself).
 *
 * Pure and client-safe. The clock is an argument — read it in a server component or an event
 * handler, never during a client component's render (hydration mismatch).
 */
export type DisplayEventStatus = EventStatus | "ENDED";

type StatusInput = { status: EventStatus; endsAt: string | Date };

export function displayEventStatus(event: StatusInput, now: Date): DisplayEventStatus {
  if (event.status !== "PUBLISHED") return event.status;
  const end = event.endsAt instanceof Date ? event.endsAt : new Date(event.endsAt);
  // An unparseable date is not evidence the event ended.
  if (Number.isNaN(end.getTime())) return event.status;
  return now.getTime() > end.getTime() ? "ENDED" : "PUBLISHED";
}

/** True for any event whose door has closed for good: ended, completed or cancelled. */
export function isFinishedEvent(event: StatusInput, now: Date): boolean {
  const s = displayEventStatus(event, now);
  return s === "ENDED" || s === "COMPLETED" || s === "CANCELLED";
}

export const EVENT_VIEWS = ["all", "upcoming", "ended", "drafts", "cancelled"] as const;
export type EventView = (typeof EVENT_VIEWS)[number];

export const EVENT_VIEW_LABELS: Record<EventView, string> = {
  all: "All",
  upcoming: "Upcoming",
  ended: "Ended",
  drafts: "Drafts",
  cancelled: "Cancelled",
};

/** Anything unrecognised narrows nothing — an ops screen ignores a typo in the address bar. */
export function parseEventView(raw: string | undefined): EventView {
  return (EVENT_VIEWS as readonly string[]).includes(raw ?? "") ? (raw as EventView) : "all";
}

function bucket(s: DisplayEventStatus): Exclude<EventView, "all"> {
  switch (s) {
    case "PUBLISHED":
      return "upcoming";
    case "DRAFT":
      return "drafts";
    case "CANCELLED":
      return "cancelled";
    case "ENDED":
    case "COMPLETED":
      return "ended";
  }
}

const RANK: Record<Exclude<EventView, "all">, number> = {
  upcoming: 0,
  drafts: 1,
  ended: 2,
  cancelled: 3,
};

type ListInput = StatusInput & { startsAt: string | Date };

const ms = (d: string | Date) => (d instanceof Date ? d : new Date(d)).getTime();

/**
 * Filter by view, then order: upcoming first (soonest first), then drafts, then ended and
 * cancelled (most recent first). Stable for equal keys.
 */
export function filterAndSortEvents<T extends ListInput>(
  events: readonly T[],
  view: EventView,
  now: Date
): T[] {
  const tagged = events.map((event) => ({
    event,
    b: bucket(displayEventStatus(event, now)),
  }));
  const kept = view === "all" ? tagged : tagged.filter((t) => t.b === view);
  return kept
    .sort((a, b) => {
      if (RANK[a.b] !== RANK[b.b]) return RANK[a.b] - RANK[b.b];
      const diff = ms(a.event.startsAt) - ms(b.event.startsAt);
      return a.b === "upcoming" || a.b === "drafts" ? diff : -diff;
    })
    .map((t) => t.event);
}
