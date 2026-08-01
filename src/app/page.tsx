import type { Metadata } from "next";
import Link from "next/link";
import { EventGrid } from "@/components/public/event-card";
import { loadUpcomingEvents } from "@/components/public/data";
import { PublicShell } from "@/components/public/site-chrome";
import { CITIES } from "@/lib/constants";

/**
 * `/` — the landing page.
 *
 * Phase 2 replaces the phase-0 placeholder with something honest: a short hero and the events
 * that are actually on sale. The full discovery surface (`/[city]`, `/[city]/[category]`,
 * `generateStaticParams`, sitemap) is phase 8; the city links below already point at those
 * routes, which do not exist yet, so they are rendered as a plain "coming soon" list rather
 * than as links that 404.
 *
 * **ISR, 5 minutes.** Nothing on this page is time-critical — an event that publishes at 14:00
 * appearing in the feed at 14:05 costs nothing, and the list is one query serving every
 * anonymous visitor. `/e/[slug]` uses a tighter 60s because that is where availability is read.
 *
 * `loadUpcomingEvents` returns `[]` instead of throwing when there is no database, because this
 * route is prerendered by `next build` and CI builds with every secret unset on purpose
 * (`.github/workflows/ci.yml`).
 */

export const revalidate = 300;

export const metadata: Metadata = {
  alternates: { canonical: "/" },
  openGraph: {
    type: "website",
    url: "/",
    siteName: "EventsForge",
    title: "EventsForge — sell tickets, collect registrations, scan at the door",
    description:
      "Conferences, workshops, marathons, treks and meetups across India. Free events stay free.",
    locale: "en_IN",
  },
};

export default async function Home() {
  const events = await loadUpcomingEvents(12);

  return (
    <PublicShell>
      <div className="space-y-12">
        <section className="max-w-2xl space-y-3 py-6">
          <p className="text-sm font-medium tracking-widest text-muted-foreground uppercase">
            EventsForge
          </p>
          <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
            Sell tickets, collect registrations, scan at the door.
          </h1>
          <p className="text-lg text-muted-foreground text-pretty">
            Conferences, workshops, marathons, treks, meetups. Free events stay free.
          </p>
          <p className="pt-2 text-sm">
            <Link
              href="/dashboard"
              className="font-medium underline underline-offset-4 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              Publish your event
            </Link>
          </p>
        </section>

        <section aria-labelledby="upcoming" className="space-y-4">
          <h2 id="upcoming" className="text-xl font-semibold tracking-tight">
            Upcoming events
          </h2>
          {events.length > 0 ? (
            <EventGrid events={events} />
          ) : (
            <p className="rounded-xl border border-dashed border-border px-6 py-12 text-center text-sm text-muted-foreground">
              No events are on sale right now. Check back shortly.
            </p>
          )}
        </section>

        <section aria-labelledby="cities" className="space-y-3">
          <h2 id="cities" className="text-sm font-medium text-muted-foreground">
            Cities we cover
          </h2>
          <ul className="flex flex-wrap gap-2">
            {CITIES.map((city) => (
              <li
                key={city.slug}
                className="rounded-full border border-border px-3 py-1 text-sm text-muted-foreground"
              >
                {city.label}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            Browsing by city and category arrives with the discovery release.
          </p>
        </section>
      </div>
    </PublicShell>
  );
}
