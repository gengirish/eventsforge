import type { Metadata } from "next";
import Link from "next/link";
import { loadUpcomingEvents } from "@/components/public/data";
import { EventFeed } from "@/components/public/event-feed";
import { HeroVisual } from "@/components/public/home/hero-visual";
import { Outcomes } from "@/components/public/home/outcomes";
import { StickyCta } from "@/components/public/home/sticky-cta";
import { Trust } from "@/components/public/home/trust";
import { PricingStrip } from "@/components/public/home/pricing-strip";
import { jsonLdScript, siteJsonLd } from "@/components/public/jsonld";
import { PublicShell } from "@/components/public/site-chrome";
import { Button } from "@/components/ui/button";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE, PRIMARY_CTA } from "@/lib/constants";
import { helpSectionHref } from "@/lib/help/links";
import { siteUrl } from "@/lib/site-url";

/**
 * `/` — the landing page.
 *
 * **Organizer-first (2026-12 redesign).** The buyer of this product is an organizer, so the page
 * sells to one. It no longer advertises a consumer marketplace — the city list and its promise
 * of city/category browsing are gone until `/[city]` exists. Events on sale appear only when
 * there are some, and when there are, they come first (2026-12-09).
 *
 * **Minimal (2026-12-08).** Five blocks and nothing else: events on sale (when any), hero (with
 * the product shown and the price in one line), what it does, trust, closing CTA. One section layout
 * (`SplitSection`), no cards, no glows; whitespace separates sections and hairlines separate
 * rows. The event-type band and the three-step box were cut: the hero names the event types
 * and the closing CTA states the steps.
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
    // Next replaces the whole `openGraph` object per route rather than merging, so the layout's
    // default image never reached `/` — the homepage shipped with no og:image at all, and every
    // WhatsApp/LinkedIn/Slack preview of the bare domain was imageless (found 05/12/2026).
    images: [{ url: OG_DEFAULT_IMAGE, width: 2400, height: 1260, alt: OG_DEFAULT_ALT }], // actual pixels (scripts/build-og-image.mjs, 2×)
  },
};

export default async function Home() {
  const events = await loadUpcomingEvents(12);

  return (
    <PublicShell quietCta>
      {/* Entity data for crawlers and answer engines; escaped by `jsonLdScript()`. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScript(siteJsonLd(siteUrl())) }}
      />
      <div className="space-y-16 sm:space-y-24">
        {/*
          Live events first (2026-12-09): what is on sale now is the first thing on the page,
          above the organizer pitch.

          Rendered only when something is actually on sale. An empty marketplace grid, or a
          "0 on sale now" counter, tells a first-time organizer nobody uses this. With nothing
          on sale the hero is the top of the page again. The empty state still lives in
          `EventFeed` for the surfaces that need it; the homepage simply never reaches it.
        */}
        {events.length > 0 ? (
          <section aria-labelledby="upcoming" className="space-y-6">
            <h2 id="upcoming" className="text-[clamp(1.5rem,3vw,1.875rem)] leading-tight tracking-[-0.02em]">
              On sale now
            </h2>
            <EventFeed events={events} />
          </section>
        ) : null}

        {/*
          The hero is asymmetric on purpose. A centred headline over two side-by-side CTAs is
          the single most recognisable "an AI made this" layout. The measure is capped at ~14ch
          so the display face breaks into heavy lines and reads as a poster, not a paragraph.
        */}
        <section className="grid gap-x-16 gap-y-8 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] lg:grid-rows-[auto_auto]">
          <div className="space-y-6 lg:col-start-1 lg:row-start-1 lg:self-end">
            <h1 className="max-w-[14ch] text-[clamp(2.5rem,8vw,4.25rem)] leading-[1.02] font-extrabold tracking-[-0.03em] text-balance">
              Sell tickets, scan at the door.
            </h1>
            <p className="max-w-[48ch] text-lg leading-relaxed text-[var(--ink-muted)] text-pretty">
              Conferences, workshops, marathons, treks, meetups. Collect exactly the
              registration details you need. Free events stay free.
            </p>
            {/*
              `/sign-up`, not `/dashboard`. Both work (middleware bounces a signed-out visitor
              from `/dashboard` to `/sign-in`), but a landing page's primary call to action is
              aimed at somebody with no account yet, so it opens the door they actually need.
            */}
            <div data-home-cta="hero" className="flex flex-wrap items-center gap-x-6 gap-y-3 pt-2">
              <Button asChild variant="default" size="lg">
                <Link href={PRIMARY_CTA.href}>{PRIMARY_CTA.label}</Link>
              </Button>
              {/* The one secondary action: the door, the part a form-plus-spreadsheet cannot
                  do. A text link, not a second button. */}
              <Link
                href={helpSectionHref("door")}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-tight)] font-semibold text-[var(--ink-muted)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
              >
                See how scanning works <span aria-hidden="true">→</span>
              </Link>
            </div>
          </div>

          {/* The product, shown rather than described. Sample data, labelled as such.
              Source order is text → visual → price, so on a phone the visual lands straight
              under the CTA and the price follows it; from `lg` the grid puts the price back
              under the CTA and the visual beside both. */}
          <div className="lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-center">
            <HeroVisual />
          </div>

          <div className="lg:col-start-1 lg:row-start-2 lg:self-start">
            <PricingStrip />
          </div>
        </section>

        <Outcomes />

        <Trust />

        {/* Closing CTA. One job: convert an organizer who read to the bottom. A hairline and
            whitespace, not a lit card: the primary button is the page's lit surface. */}
        <section
          aria-labelledby="closing"
          className="flex flex-col gap-6 border-t border-[var(--line)] pt-12 sm:pt-16 lg:flex-row lg:items-end lg:justify-between"
        >
          <div className="max-w-[52ch] space-y-3">
            <h2
              id="closing"
              className="text-[clamp(1.5rem,3vw,1.875rem)] leading-tight tracking-[-0.02em] text-balance"
            >
              Running something? Put it on sale today.
            </h2>
            {/* Sources: create-and-publish-an-event.mdx; when-you-get-paid.mdx (UPI pays the
                organizer directly); download-the-list-and-scan-offline.mdx. */}
            <p className="text-[var(--ink-muted)]">
              Create an event, add your ticket types, publish. Buyers pay you directly, and
              every ticket carries a signed QR your volunteers can scan offline.
            </p>
          </div>
          <Button asChild variant="default" size="lg" data-home-cta="closing" className="self-start lg:self-auto">
            <Link href={PRIMARY_CTA.href}>{PRIMARY_CTA.label}</Link>
          </Button>
        </section>
      </div>
      {/* Phones only: the CTA follows the reader once the hero's has scrolled away. */}
      <StickyCta />
    </PublicShell>
  );
}
