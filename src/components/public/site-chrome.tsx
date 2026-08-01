import type { ReactNode } from "react";
import Link from "next/link";

/**
 * Header and footer for the public surface.
 *
 * No `ClerkProvider` anywhere in here. Phase 0 kept Clerk out of the root layout so the app
 * builds with no publishable key, and these pages are the reason that matters: a signed-out
 * visitor must be able to read an event page, and pulling Clerk in would make the entire
 * public funnel depend on an auth vendor being configured. "Organizers" is a plain link — the
 * middleware handles the sign-in redirect when someone follows it.
 */

export function PublicHeader() {
  return (
    <header className="border-b border-border">
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-6 py-4">
        <Link
          href="/"
          className="text-sm font-semibold tracking-tight focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          EventsForge
        </Link>
        <Link
          href="/dashboard"
          className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          Organizers
        </Link>
      </div>
    </header>
  );
}

export function PublicFooter() {
  return (
    <footer className="mt-16 border-t border-border">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-6 py-6 text-sm text-muted-foreground">
        <p>EventsForge</p>
        <p>Ticketing and registrations for events in India.</p>
      </div>
    </footer>
  );
}

/** Header + `<main>` + footer, with the skip link every public page needs. */
export function PublicShell({
  children,
  width = "max-w-5xl",
}: {
  children: ReactNode;
  width?: string;
}) {
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-card focus:px-3 focus:py-2 focus:ring-3 focus:ring-ring/50"
      >
        Skip to content
      </a>
      <PublicHeader />
      <main id="main" className={`mx-auto w-full flex-1 px-6 py-8 ${width}`}>
        {children}
      </main>
      <PublicFooter />
    </div>
  );
}
