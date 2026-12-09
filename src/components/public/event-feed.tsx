"use client";

import { useMemo, useState } from "react";
import type { EventCategory } from "@prisma/client";
import { EventGrid } from "@/components/public/event-card";
import type { PublicEventCard } from "@/components/public/model";
import { categoryClass } from "@/lib/categories";
import { CATEGORY_LABELS } from "@/lib/constants";

/**
 * The listings feed with its category filter — DESIGN.md §4 "Category block".
 *
 * The design pattern this product sits in (marketplace / directory) puts a search bar at the
 * top as the primary CTA. There is no search: discovery is phase 8, `/[city]` does not exist,
 * and a search box that returns nothing is worse than no search box (DESIGN.md §7.6). So the
 * category strip does real work instead — it filters the events already on the page.
 *
 * That keeps the colour system honest. The blocks are not decoration explaining a taxonomy;
 * they are the control, and the colour a reader learns here is the same colour on the card
 * edge in the grid below.
 *
 * **Client-side on purpose.** The server sends at most 12 events, so filtering is a single
 * array pass with no round trip and no spinner. When phase 8 adds real pagination this
 * becomes a server filter and the buttons become links to `/[city]/[category]`.
 *
 * Only categories that actually have events get a block. A filter that yields an empty grid
 * is a dead end the user has to undo, and on a young marketplace most categories are empty.
 */
export function EventFeed({ events }: { events: PublicEventCard[] }) {
  const [active, setActive] = useState<EventCategory | null>(null);

  const present = useMemo(() => {
    const seen = new Map<EventCategory, number>();
    for (const e of events) seen.set(e.category, (seen.get(e.category) ?? 0) + 1);
    return [...seen.entries()].sort((a, b) => b[1] - a[1]);
  }, [events]);

  const shown = useMemo(
    () => (active ? events.filter((e) => e.category === active) : events),
    [events, active]
  );

  if (events.length === 0) {
    return (
      <p className="rounded-[var(--radius-lg)] border border-dashed border-[var(--line)] px-6 py-16 text-center text-[var(--ink-muted)]">
        No events are on sale right now. Check back shortly.
      </p>
    );
  }

  return (
    <div className="space-y-8">
      {present.length > 1 ? (
        <div className="flex flex-wrap gap-3" role="group" aria-label="Filter by category">
          <FilterBlock
            label="All"
            count={events.length}
            selected={active === null}
            onSelect={() => setActive(null)}
          />
          {present.map(([category, count]) => (
            <FilterBlock
              key={category}
              label={CATEGORY_LABELS[category]}
              count={count}
              className={categoryClass(category)}
              tinted
              selected={active === category}
              onSelect={() => setActive(active === category ? null : category)}
            />
          ))}
        </div>
      ) : null}

      <EventGrid events={shown} />
    </div>
  );
}

function FilterBlock({
  label,
  count,
  className = "",
  tinted = false,
  selected,
  onSelect,
}: {
  label: string;
  count: number;
  className?: string;
  tinted?: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onSelect}
      // Selected is the lime accent, not a darker version of the category colour.
      //
      // The first attempt inverted to ink, which collided head-on with the OTHER category —
      // its swatch is #1C1917 and the "selected" fill was #0C0B0A, so the two states were
      // indistinguishable on screen. Across nine hues there is no fill that is reliably
      // "more selected" than the others, and the accent is already what this product uses to
      // mean *you did something*. It also cannot clash: no category is lime.
      className={`${tinted && !selected ? `${className} cat` : ""} ${
        selected
          ? // White on --violet-from: 6.29:1 in either theme. --ink on --violet-glow was ~3.9:1
            // in dark and ~4.0:1 in light, short of 4.5:1 for this 11px label.
            "border-[var(--line-strong)] bg-[var(--violet-from)] text-white shadow-[var(--shadow-raised)]"
          : tinted
            ? "border-transparent"
            : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink)]"
      } label-caps inline-flex min-h-11 items-center gap-2 rounded-[var(--radius-lg)] border px-4 py-2 [touch-action:manipulation] transition-[transform,box-shadow,background-color] duration-[var(--dur)] ease-[var(--ease)] hover:translate-y-[-1px] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--canvas)] focus-visible:outline-none`}
    >
      {label}
      <span className="numeric text-[11px] opacity-70">{count}</span>
    </button>
  );
}
