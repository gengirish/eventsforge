import type { Metadata } from "next";
import Link from "next/link";
import { loadUpcomingEvents } from "@/components/public/data";
import { EventFeed } from "@/components/public/event-feed";
import { HeroVisual } from "@/components/public/home/hero-visual";
import { Outcomes } from "@/components/public/home/outcomes";
import { Segments } from "@/components/public/home/segments";
import { StickyCta } from "@/components/public/home/sticky-cta";
import { Trust } from "@/components/public/home/trust";
import { PricingStrip } from "@/components/public/home/pricing-strip";
import { PublicShell } from "@/components/public/site-chrome";
import { Button } from "@/components/ui/button";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE, PRIMARY_CTA } from "@/lib/constants";
import { helpSectionHref } from "@/lib/help/links";

/**
 * `/` — the landing page.
 *
 * **Organizer-first (2026-12 redesign).** The buyer of this product is an organizer, so the page
 * sells to one: hero with the product shown, what it does, trust, price, event types. It no
 * longer advertises a consumer marketplace — the city list and its promise of city/category
 * browsing are gone until `/[city]` exists. Events on sale appear only when there are some.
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
      <div className="space-y-16 sm:space-y-24">
        {/*
          The hero is asymmetric on purpose. A centred headline over two side-by-side CTAs is
          the single most recognisable "an AI made this" layout, and the one this page had a
          milder version of. The measure is capped at ~14ch so the display face breaks into
          three heavy lines and reads as a poster rather than a paragraph.
        */}
        <section className="relative grid gap-x-10 gap-y-8 overflow-x-clip lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] lg:grid-rows-[auto_auto]">
          {/* The parent site's signature: a soft violet bloom behind the headline. Purely
              atmospheric, so it is hidden from assistive tech and sits behind everything. */}
          <span aria-hidden="true" className="bloom -top-24 -left-16 size-[26rem]" />

          <div className="relative space-y-5 sm:space-y-6 lg:col-start-1 lg:row-start-1 lg:self-end">
            <p className="label-caps text-[var(--ink-muted)]">Ticketing for India</p>
            <h1 className="max-w-[14ch] text-[clamp(2.5rem,8vw,4.25rem)] leading-[1.02] font-extrabold tracking-[-0.03em] text-balance">
              Sell tickets, scan at the door.
            </h1>
            <p className="max-w-[52ch] text-lg leading-relaxed text-[var(--ink-muted)] text-pretty">
              Conferences, workshops, marathons, treks, meetups. Collect exactly the
              registration details you need. Free events stay free.
            </p>
            {/*
              `/sign-up`, not `/dashboard`.
              
              Both work — middleware bounces a signed-out visitor from `/dashboard` to `/sign-in`
              — but they land a first-time organizer on a *sign in* form, and the only way on from
              there is to notice Clerk's small "Sign up" link. A landing page's primary call to
              action is aimed at somebody who has no account yet, so it should open the door they
              actually need.
            */}
            <div data-home-cta="hero" className="flex flex-wrap items-center gap-x-6 gap-y-3 pt-2">
              <Button asChild variant="default" size="lg">
                <Link href={PRIMARY_CTA.href}>{PRIMARY_CTA.label}</Link>
              </Button>
              {/* The one secondary action: show the door, which is the part of the product a
                  competitor's form-plus-spreadsheet cannot do. A text link, not a second button. */}
              <Link
                href={helpSectionHref("door")}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-tight)] font-semibold text-[var(--violet-text)] underline decoration-1 underline-offset-4 hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
              >
                See how scanning works <span aria-hidden="true">→</span>
              </Link>
            </div>
          </div>

          {/* The product, shown rather than described. Sample data, labelled as such.
              Source order is text → visual → price, so on a phone the visual lands straight
              under the CTA (inside the first screen) and the price follows it; from `lg` the
              grid puts the price back under the CTA and the visual beside both. */}
          <div className="lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-center">
            <HeroVisual />
          </div>

          <div className="relative lg:col-start-1 lg:row-start-2 lg:self-start">
            <PricingStrip />
          </div>
        </section>

        {/* Directly under the hero: what it does, then how to start. */}
        <Outcomes />

        <Segments />

        <Trust />

        {/*
          Rendered only when something is actually on sale. An empty marketplace grid — or a
          "0 on sale now" counter — tells a first-time organizer nobody uses this, which is the
          opposite of what the page is for. The empty state still lives in `EventFeed` for the
          surfaces that need it; the homepage simply never reaches it.
        */}
        {events.length > 0 ? (
          <section aria-labelledby="upcoming" className="space-y-6">
            <h2 id="upcoming" className="text-[26px] tracking-[-0.02em]">
              On sale now
            </h2>
            <EventFeed events={events} />
          </section>
        ) : null}


        {/*
          Closing CTA. One job: convert an organizer who scrolled the whole feed.

          Under the old light system this inverted to an ink block. On a dark canvas there is
          nothing to invert *to* — so it lifts instead, using level 3 elevation and a violet
          bloom. This is the one lit surface on the page (DESIGN.md §6).
        */}
        <section
          aria-labelledby="closing"
          className="surface-lit relative overflow-hidden rounded-[var(--radius-xl)] px-6 py-9 sm:px-10 sm:py-10"
        >
          <span aria-hidden="true" className="bloom -top-32 -right-24 size-[30rem]" />
          {/* Compact on purpose (2026-12): heading and CTA side by side from `lg`, so the card
              no longer carries a half-width block of empty space. */}
          <div className="relative flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div className="max-w-[52ch] space-y-3">
              <h2
                id="closing"
                className="text-[clamp(1.6rem,3.5vw,2.25rem)] leading-[1.1] tracking-[-0.02em] text-balance"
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
          </div>
        </section>
      </div>
      {/* Phones only: the CTA follows the reader once the hero's has scrolled away. */}
      <StickyCta />
    </PublicShell>
  );
}
