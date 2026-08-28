import type { Metadata } from "next";
import Link from "next/link";
import { loadUpcomingEvents } from "@/components/public/data";
import { EventFeed } from "@/components/public/event-feed";
import { PublicShell } from "@/components/public/site-chrome";
import { Button } from "@/components/ui/button";
import { CATEGORIES, CITIES } from "@/lib/constants";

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
      <div className="space-y-16 sm:space-y-24">
        {/*
          The hero is asymmetric on purpose. A centred headline over two side-by-side CTAs is
          the single most recognisable "an AI made this" layout, and the one this page had a
          milder version of. The measure is capped at ~14ch so the display face breaks into
          three heavy lines and reads as a poster rather than a paragraph.
        */}
        <section className="relative grid gap-10 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:items-end">
          {/* The parent site's signature: a soft violet bloom behind the headline. Purely
              atmospheric, so it is hidden from assistive tech and sits behind everything. */}
          <span aria-hidden="true" className="bloom -top-24 -left-16 size-[26rem]" />

          <div className="relative space-y-6">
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
            <div className="flex flex-wrap items-center gap-3 pt-2">
              <Button asChild variant="default" size="lg">
                <Link href="/sign-up">Create your account</Link>
              </Button>
              <Button asChild variant="outline" size="lg">
                <Link href="/sign-in">Sign in</Link>
              </Button>
            </div>
            <p className="text-sm text-[var(--ink-muted)]">
              No setup fee · ₹0 on free tickets · nothing to install
            </p>
          </div>

          {/*
            The proof block. Three numbers in JetBrains Mono, and the one place amber appears
            on this page besides the wordmark — DESIGN.md §2 caps the signature at one use per
            screen, and a real number is worth more than a decorative accent.

            Nothing is aria-hidden: these are real claims and a screen reader should read them.
          */}
          <dl className="relative grid grid-cols-3 gap-px overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--line)] shadow-[var(--shadow-raised)]">
            {[
              // Every one of these is derived from something real — the city list, the
              // category enum, and the feed that is rendered directly below. A hero stat
              // nobody can check is the kind of copy that quietly becomes false.
              { k: String(CITIES.length), l: "cities" },
              { k: String(CATEGORIES.length), l: "categories" },
              { k: String(events.length), l: "on sale now" },
            ].map((stat) => (
              <div key={stat.l} className="bg-[var(--surface)] px-4 py-6 text-center">
                <dt className="sr-only">{stat.l}</dt>
                <dd>
                  <span className="numeric block text-[32px] leading-none font-bold text-[var(--forge)]">
                    {stat.k}
                  </span>
                  <span className="label-caps mt-2 block text-[var(--ink-muted)]">{stat.l}</span>
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="upcoming" className="space-y-6">
          <h2 id="upcoming" className="text-[26px] tracking-[-0.02em]">
            Upcoming events
          </h2>
          <EventFeed events={events} />
        </section>

        <section aria-labelledby="cities" className="space-y-4">
          <h2 id="cities" className="text-[26px] tracking-[-0.02em]">
            Cities we cover
          </h2>
          {/*
            Still not links. `/[city]` does not exist until phase 8 and a chip that 404s is a
            worse experience than a chip that plainly is not a control yet (DESIGN.md §7.6).
            They are styled as flat outlined chips rather than as blocks precisely so they do
            not look pressable — the category blocks above are the ones that do something.
          */}
          <ul className="flex flex-wrap gap-2">
            {CITIES.map((city) => (
              <li
                key={city.slug}
                className="label-caps rounded-[var(--radius-pill)] border border-[var(--line)] px-3 py-2 text-[var(--ink-muted)]"
              >
                {city.label}
              </li>
            ))}
          </ul>
          <p className="text-sm text-[var(--ink-muted)]">
            Browsing by city and category arrives with the discovery release.
          </p>
        </section>

        {/*
          Closing CTA. One job: convert an organizer who scrolled the whole feed.

          Under the old light system this inverted to an ink block. On a dark canvas there is
          nothing to invert *to* — so it lifts instead, using level 3 elevation and a violet
          bloom. This is the one lit surface on the page (DESIGN.md §6).
        */}
        <section className="surface-lit relative overflow-hidden rounded-[var(--radius-xl)] px-6 py-12 sm:px-12 sm:py-16">
          <span aria-hidden="true" className="bloom -top-32 -right-24 size-[30rem]" />
          <div className="relative max-w-[46ch] space-y-5">
            <h2 className="text-[clamp(1.75rem,4vw,2.5rem)] leading-[1.1] tracking-[-0.02em] text-balance">
              Running something? Put it on sale today.
            </h2>
            <p className="text-[var(--ink-muted)]">
              Create an event, add your tiers, publish. Payments settle to your account and
              every ticket carries a signed QR your staff can scan offline.
            </p>
            {/* Same destination as the hero. Somebody who has read to the bottom of the page is
                still, overwhelmingly, somebody without an account. */}
            <Button asChild variant="default" size="lg">
              <Link href="/sign-up">Create your account</Link>
            </Button>
          </div>
        </section>
      </div>
    </PublicShell>
  );
}
