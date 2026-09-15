import type { ReactNode } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { HELP_ROOT, HELP_SECTIONS, helpSectionHref } from "@/lib/help/registry";

/**
 * Header and footer for the public surface — DESIGN.md §4, §8.
 *
 * No `ClerkProvider` anywhere in here. Phase 0 kept Clerk out of the root layout so the app
 * builds with no publishable key, and these pages are the reason that matters: a signed-out
 * visitor must be able to read an event page, and pulling Clerk in would make the entire
 * public funnel depend on an auth vendor being configured. The organizer link is a plain
 * link — the middleware handles the sign-in redirect when someone follows it.
 *
 * The header is deliberately *not* the logo-left / links-centre / action-right arrangement
 * every SaaS ships. There are two elements and a 3px ink rule under them: the wordmark set
 * as a solid ink block, and one action. A hairline border here would have let the header
 * dissolve into the page; the heavy rule is what makes the top of the document feel printed.
 */

export function PublicHeader() {
  return (
    <header className="border-b border-[var(--line)] bg-[var(--canvas)]">
      <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-4 px-5 py-4 sm:px-8">
        {/*
          The wordmark, built the way intelliforge.tech builds theirs: one word, the second
          half in the amber `--forge` token. That single colour break is the parent brand's
          most recognisable signature, and it is why amber is reserved rather than spent on
          buttons — see DESIGN.md §2.
        */}
        <Link
          href="/"
          className="rounded-[var(--radius-tight)] font-[family-name:var(--font-display)] text-lg font-extrabold tracking-[-0.02em] text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:ring-offset-4 focus-visible:ring-offset-[var(--canvas)] focus-visible:outline-none"
        >
          Events<span className="text-[var(--forge)]">Forge</span>
        </Link>

        {/*
          Sign in and Get started, rendered **unconditionally** — this header does not read auth
          state, and that is deliberate.
          
          `/`, `/e/[slug]`, `/o/[orgSlug]` and every `/help` page are statically generated or ISR.
          Calling `auth()` here to swap the labels would turn all of them dynamic, and CLAUDE.md
          records that `/e/[slug]` serving *stale ISR* is the only reason the public site stayed
          up for an hour during the 2026-08-20 database outage. Trading that for a nav label is a
          bad deal.

          A signed-in visitor who clicks Sign in is not stranded: Clerk's `<SignIn>` redirects an
          already-authenticated user to `fallbackRedirectUrl`, which `/sign-in` sets to
          `/dashboard`. Slightly wrong label, correct destination, no dynamic rendering.

          These replace a single "Organizers" button that pointed at `/dashboard`. It worked —
          middleware bounces a signed-out visitor to `/sign-in` — but it was the only auth
          affordance on the entire public site, it did not say what it would do, and it offered a
          returning organizer and a first-time one exactly the same door.
        */}
        <nav aria-label="Account" className="flex items-center gap-2 sm:gap-3">
          <Button asChild variant="ghost" size="sm" className="sm:h-11 sm:px-4 sm:text-sm">
            <Link href="/sign-in">Sign in</Link>
          </Button>
          <Button asChild variant="default" size="sm" className="sm:h-11 sm:px-5 sm:text-sm">
            <Link href="/sign-up">Get started</Link>
          </Button>
        </nav>
      </div>
    </header>
  );
}

/**
 * The footer's link list — the first one it has ever carried.
 *
 * It stays short on purpose. The footer's job here is to make `/help` reachable from every
 * public page without turning into the link farm DESIGN.md §7 rules out; the three section
 * entries are there because an attendee and a door operator arrive with completely different
 * questions and neither should have to read past the other's track to find theirs.
 *
 * `/scan` is the one non-help entry, placed straight after "At the door". Until it was here the
 * public site never linked to the scanner at all: a volunteer told "go to EventsForge" landed on
 * `/` with no way to the door tool, which was reachable only by typing the path or from inside
 * the dashboard. It is a footer link rather than a header action because the header is two
 * elements on purpose (above), and attendees — most of this surface's visitors — never need it.
 * `robots.ts` still disallows `/scan`, so linking it here does not put it in a search index.
 */
const FOOTER_LINKS = [
  { href: HELP_ROOT, label: "Help centre" },
  ...HELP_SECTIONS.map((s) => ({
    href: helpSectionHref(s.id),
    label: s.label,
  })),
  { href: "/scan", label: "Door scanner" },
] as const;

export function PublicFooter() {
  return (
    <footer className="mt-24 border-t border-[var(--line)] bg-[var(--canvas)]">
      <div className="mx-auto flex max-w-[1200px] flex-col gap-6 px-5 py-8 sm:px-8">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="font-[family-name:var(--font-display)] text-lg font-extrabold tracking-[-0.02em] text-[var(--ink)]">
            Events<span className="text-[var(--forge)]">Forge</span>
          </p>
          <p className="text-sm text-[var(--ink-muted)]">
            Ticketing and registrations for events in India.
          </p>
        </div>

        <nav aria-label="Footer" className="flex flex-wrap gap-x-6 gap-y-2">
          {FOOTER_LINKS.map((link) => (
            <Link
              key={link.href}
              href={link.href}
              className="rounded-[var(--radius-tight)] text-sm text-[var(--ink-muted)] transition-colors duration-[var(--dur)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            >
              {link.label}
            </Link>
          ))}
        </nav>
      </div>
    </footer>
  );
}

/**
 * Header + footer with the skip link, but **without** `<main>`.
 *
 * `/help` needs its sidebar `<nav>` to be a sibling of `<main>` rather than a child of it —
 * a documentation sidebar nested inside the main landmark is the wrong document outline, and
 * screen-reader users navigating by landmark end up inside the content to reach the
 * navigation. Every other public page keeps using `PublicShell` below, unchanged.
 */
export function PublicChrome({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-[var(--canvas)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-[var(--radius-base)] focus:border focus:border-[var(--line-strong)] focus:bg-[var(--violet-glow)] focus:px-4 focus:py-2 focus:font-semibold focus:text-[var(--ink)]"
      >
        Skip to content
      </a>
      <PublicHeader />
      {children}
      <PublicFooter />
    </div>
  );
}

/** Header + `<main>` + footer, with the skip link every public page needs. */
export function PublicShell({
  children,
  width = "max-w-[1200px]",
}: {
  children: ReactNode;
  width?: string;
}) {
  return (
    <PublicChrome>
      <main id="main" className={`mx-auto w-full flex-1 px-5 py-10 sm:px-8 sm:py-16 ${width}`}>
        {children}
      </main>
    </PublicChrome>
  );
}
