import Link from "next/link";
import { EVENT_VIEWS, EVENT_VIEW_LABELS, type EventView } from "@/lib/event-display-status";

/**
 * View switcher for `/dashboard` — `?view=upcoming|ended|drafts|cancelled`, absent for All.
 *
 * Plain links, so the filter is a URL (shareable, back-button friendly) and the server component
 * re-reads it; there is no client state to drift from the query string. The chosen view is
 * marked with `aria-current`, not colour alone.
 */
export function EventViewFilter({ view }: { view: EventView }) {
  return (
    <nav aria-label="Filter events" className="flex flex-wrap items-center gap-2">
      {EVENT_VIEWS.map((v) => {
        const active = v === view;
        return (
          <Link
            key={v}
            href={v === "all" ? "/dashboard" : `/dashboard?view=${v}`}
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "rounded-[var(--radius-pill)] border border-[var(--ink)] bg-[var(--ink)] px-3 py-1 text-sm font-medium text-[var(--surface)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                : "rounded-[var(--radius-pill)] border border-[var(--line-strong)] px-3 py-1 text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            }
          >
            {EVENT_VIEW_LABELS[v]}
          </Link>
        );
      })}
    </nav>
  );
}
