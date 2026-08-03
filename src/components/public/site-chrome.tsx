import type { ReactNode } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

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

        <Button asChild variant="outline" size="sm" className="sm:h-11 sm:px-5 sm:text-sm">
          <Link href="/dashboard">Organizers</Link>
        </Button>
      </div>
    </header>
  );
}

export function PublicFooter() {
  return (
    <footer className="mt-24 border-t border-[var(--line)] bg-[var(--canvas)]">
      <div className="mx-auto flex max-w-[1200px] flex-col gap-3 px-5 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-8">
        <p className="font-[family-name:var(--font-display)] text-lg font-extrabold tracking-[-0.02em] text-[var(--ink)]">
          Events<span className="text-[var(--forge)]">Forge</span>
        </p>
        <p className="text-sm text-[var(--ink-muted)]">
          Ticketing and registrations for events in India.
        </p>
      </div>
    </footer>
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
    <div className="flex min-h-dvh flex-col bg-[var(--canvas)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50 focus:rounded-[var(--radius-base)] focus:border focus:border-[var(--line-strong)] focus:bg-[var(--violet-glow)] focus:px-4 focus:py-2 focus:font-semibold focus:text-[var(--ink)]"
      >
        Skip to content
      </a>
      <PublicHeader />
      <main id="main" className={`mx-auto w-full flex-1 px-5 py-10 sm:px-8 sm:py-16 ${width}`}>
        {children}
      </main>
      <PublicFooter />
    </div>
  );
}
