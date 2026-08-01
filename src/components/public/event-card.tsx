import Link from "next/link";
import { CalendarDays, MapPin, Video } from "lucide-react";
import { formatEventWindow } from "@/components/format";
import { priceLabel, type PublicEventCard } from "@/components/public/model";
import { Badge } from "@/components/ui/badge";
import { CATEGORY_LABELS, getCity } from "@/lib/constants";

/**
 * One event in a list — the landing page and `/o/[orgSlug]`.
 *
 * The whole card is a single `<a>` wrapping the heading, so it is one tab stop with an
 * accessible name rather than a div with an onClick, and the title is a real heading so a
 * screen-reader user can jump between events.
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
  return (
    <article className="group flex flex-col overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-foreground/25">
      {event.bannerUrl ? (
        <EventBanner
          src={event.bannerUrl}
          alt=""
          className="aspect-[16/9] w-full bg-muted object-cover"
        />
      ) : (
        <div aria-hidden="true" className="aspect-[16/9] w-full bg-muted" />
      )}

      <div className="flex flex-1 flex-col gap-2 p-4">
        <Badge variant="outline" className="w-fit">
          {CATEGORY_LABELS[event.category]}
        </Badge>

        <h3 className="text-base leading-snug font-semibold text-balance">
          <Link
            href={`/e/${event.slug}`}
            className="underline-offset-4 after:absolute after:inset-0 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {event.title}
          </Link>
        </h3>

        <p className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <CalendarDays aria-hidden="true" className="size-4 shrink-0" />
          {formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
        </p>
        <p className="text-sm text-muted-foreground">
          <EventPlace event={event} />
        </p>

        <p className="mt-auto pt-2 text-sm">
          {event.fromPricePaise === null ? (
            <span className="text-muted-foreground">Sales closed</span>
          ) : event.fromPricePaise === 0 ? (
            <span className="font-medium">Free</span>
          ) : (
            <span className="font-medium">From {priceLabel(event.fromPricePaise)}</span>
          )}
          <span className="text-muted-foreground"> · {event.orgName}</span>
        </p>
      </div>
    </article>
  );
}

/** A responsive grid of cards. Used by both `/` and `/o/[orgSlug]`. */
export function EventGrid({ events }: { events: PublicEventCard[] }) {
  return (
    <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {events.map((event) => (
        <li key={event.id} className="relative">
          <EventCard event={event} />
        </li>
      ))}
    </ul>
  );
}
