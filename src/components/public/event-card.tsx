import Link from "next/link";
import { MapPin, Video } from "lucide-react";
import { formatDayBlock, formatEventWindow } from "@/components/format";
import { priceLabel, type PublicEventCard } from "@/components/public/model";
import { categoryClass } from "@/lib/categories";
import { CATEGORY_LABELS, getCity } from "@/lib/constants";

/**
 * One event in a list — the landing page and `/o/[orgSlug]`. DESIGN.md §4.
 *
 * The whole card is a single `<a>` wrapping the heading, so it is one tab stop with an
 * accessible name rather than a div with an onClick, and the title is a real heading so a
 * screen-reader user can jump between events.
 *
 * Three things carry the design here:
 *
 *   - **The category bar.** A 6px full-height edge in the category colour. It is the fastest
 *     scan cue on a page of twelve events and the entire reason the palette exists — a reader
 *     learns "green means treks" in one visit and never reads the label again.
 *   - **The date block.** Day and month in the display face at 28px, in the event's own zone.
 *     People choose events by *when* long before they read the title.
 *   - **The missing banner is a feature.** Most organizers do not upload one, and the old grey
 *     `bg-muted` rectangle made an unbannered event look broken. It is now a solid category
 *     block carrying the category name, which is honest and looks deliberate.
 */

/**
 * Banners render through a plain `<img>`, not `next/image`.
 *
 * `bannerUrl` is a free-text URL on the event form (`src/lib/validations.ts`: `optionalUrl`),
 * so it can point anywhere. `next/image` throws at request time on a hostname missing from
 * `next.config.ts` → `images.remotePatterns`, which would turn one organizer pasting a link
 * from their own CDN into a 500 on the highest-traffic page in the product. A slightly less
 * optimized banner is the cheaper failure. `loading="lazy"` keeps it off the critical path.
 */
export function EventBanner({
  src,
  alt,
  priority = false,
  className,
}: {
  src: string;
  alt: string;
  priority?: boolean;
  className?: string;
}) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- see the note above
    <img
      src={src}
      alt={alt}
      loading={priority ? "eager" : "lazy"}
      decoding="async"
      className={className}
    />
  );
}

/** Where the event is, in one line. Never `onlineUrl` — that belongs to ticket holders. */
export function EventPlace({ event }: { event: PublicEventCard }) {
  if (event.isOnline) {
    return (
      <span className="inline-flex items-center gap-1.5">
        <Video aria-hidden="true" className="size-4 shrink-0" />
        Online event
      </span>
    );
  }
  const city = event.city ? getCity(event.city) : undefined;
  const parts = [event.venueName, city?.label].filter(Boolean);
  return (
    <span className="inline-flex items-center gap-1.5">
      <MapPin aria-hidden="true" className="size-4 shrink-0" />
      {parts.length > 0 ? parts.join(", ") : "Venue to be announced"}
    </span>
  );
}

export function EventCard({ event }: { event: PublicEventCard }) {
  const cat = categoryClass(event.category);
  const when = formatDayBlock(event.startsAt, event.timezone);

  return (
    <article
      className={`${cat} group relative flex h-full flex-col overflow-hidden rounded-[var(--radius-block)] border-[1.5px] border-[var(--line-strong)] bg-[var(--surface)] shadow-[var(--block-shadow-raised)] block-press-raised`}
    >
      {/* The scan cue. aria-hidden because the category is already announced as text below. */}
      <span aria-hidden="true" className="cat-bar absolute inset-y-0 left-0 w-1.5" />

      {event.bannerUrl ? (
        <EventBanner
          src={event.bannerUrl}
          alt=""
          className="aspect-[16/9] w-full border-b-[1.5px] border-[var(--line-strong)] object-cover"
        />
      ) : (
        // Most organizers never upload a banner, so this is the common case, not the edge.
        // It was a 16:6 slab, which turned a grid of unbannered events into a wall of solid
        // colour that drowned the titles. A 56px band says the same thing and lets the card
        // breathe — the left edge bar is already carrying the category.
        <div
          aria-hidden="true"
          className="cat flex h-14 w-full items-center border-b-[1.5px] border-[var(--line-strong)] px-4"
        >
          <span className="label-caps">{CATEGORY_LABELS[event.category]}</span>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col gap-3 py-5 pr-5 pl-6">
        <div className="flex min-w-0 items-start gap-4">
          <div className="shrink-0 rounded-[var(--radius-tight)] border-[1.5px] border-[var(--line-strong)] px-2.5 py-1.5 text-center">
            <span className="numeric block text-[28px] leading-none font-bold text-[var(--ink)]">
              {when.day}
            </span>
            <span className="label-caps mt-1 block text-[var(--ink-muted)]">{when.month}</span>
          </div>

          {/*
            `[overflow-wrap:anywhere]` is load-bearing, not defensive. Event titles are
            organizer input and routinely contain an unbroken token — a hashtag, a URL, a
            registration code. One of those sets the card's min-content width, and with a
            grid track sized to the content the whole page then scrolls sideways on a phone.
            Found exactly that way, at 375px, against real rows.
          */}
          <h3 className="min-w-0 text-[19px] leading-[1.25] font-bold tracking-[-0.01em] text-pretty [overflow-wrap:anywhere]">
            <Link
              href={`/e/${event.slug}`}
              className="after:absolute after:inset-0 focus-visible:ring-3 focus-visible:ring-[var(--accent)] focus-visible:outline-none"
            >
              {event.title}
            </Link>
          </h3>
        </div>

        <p className="text-[13px] text-[var(--ink-muted)]">
          {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
        </p>
        <p className="text-[13px] text-[var(--ink-muted)] [overflow-wrap:anywhere]">
          <EventPlace event={event} />
        </p>

        <div className="mt-auto flex min-w-0 items-baseline justify-between gap-3 border-t-[1.5px] border-[var(--line)] pt-3">
          {event.fromPricePaise === null ? (
            <span className="text-[13px] text-[var(--ink-muted)]">Sales closed</span>
          ) : event.fromPricePaise === 0 ? (
            <span className="numeric text-base font-bold text-[var(--ink)]">Free</span>
          ) : (
            <span className="numeric text-base font-bold text-[var(--ink)]">
              From {priceLabel(event.fromPricePaise)}
            </span>
          )}
          <span className="truncate text-[13px] text-[var(--ink-muted)]">{event.orgName}</span>
        </div>
      </div>
    </article>
  );
}

/**
 * A responsive grid of cards. Used by both `/` and `/o/[orgSlug]`.
 *
 * `min-w-0` on the `<li>` is the one that matters. A grid item defaults to
 * `min-width: auto`, which resolves to its *min-content* width, so a single unbreakable
 * token anywhere inside — and event titles are full of them — widens the whole track and
 * scrolls the page sideways. No amount of `min-w-0` on descendants fixes it; the constraint
 * has to be released on the grid item itself.
 */
export function EventGrid({ events }: { events: PublicEventCard[] }) {
  return (
    <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {events.map((event) => (
        <li key={event.id} className="relative min-w-0">
          <EventCard event={event} />
        </li>
      ))}
    </ul>
  );
}
