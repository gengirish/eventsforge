"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";

/**
 * The root error boundary for the public surface.
 *
 * It exists because of a real outage. On 2026-08-20 the Neon compute quota was exhausted;
 * every Prisma call began failing, and `/e/[slug]` — which cannot render without a database —
 * threw. With no boundary above it, Next served its own built-in 500, and what a buyer holding
 * a link to an event actually saw was:
 *
 *     Application error: a server-side exception has occurred
 *     while loading eventsforge.intelliforge.tech. Digest: 4227342853
 *
 * That page names no product, offers no next step, and reads as "this site is broken for ever"
 * rather than "come back in a minute". `/dashboard` already had a boundary; the public funnel,
 * which is where the money is, did not.
 *
 * **This does not make a broken page work** — there is no event to render without Postgres, and
 * pretending otherwise would be worse than the digest. What it changes is that the failure is
 * stated in the product's own voice, is recoverable with one tap, and carries the reference a
 * human needs to find it in the logs.
 *
 * `error.message` is deliberately not rendered, for the same reason `dashboard/error.tsx` does
 * not render it: a server-side message can carry a connection string or a query. Prisma's does
 * — the message behind that digest names the database host and port.
 *
 * **Self-contained on purpose.** No `PublicShell`, no data, no `@/lib/help/registry` (which
 * would pull all 23 article descriptions into the client bundle of every route — the exact cost
 * `src/lib/help/links.ts` was split out to avoid). An error boundary that imports half the
 * application is one that can fail while reporting a failure.
 *
 * This does not catch a throw in `src/app/layout.tsx`; `global-error.tsx` does.
 */
export default function PublicError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[public]", error);
  }, [error]);

  return (
    <div className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-6 px-5 py-16 sm:px-8">
      <p className="label-caps text-[var(--ink-muted)]">EventsForge</p>

      <div className="space-y-3">
        <h1 className="text-3xl font-bold tracking-tight text-[var(--ink)] sm:text-4xl">
          This page isn&rsquo;t loading right now
        </h1>
        <p className="text-[var(--ink-muted)]">
          Something on our side is temporarily unavailable. Your tickets and orders are safe —
          nothing was lost. Try again in a moment.
        </p>
      </div>

      <div className="flex flex-wrap gap-3">
        <Button type="button" onClick={reset}>
          Try again
        </Button>
        <Button asChild variant="outline">
          <Link href="/">Back to events</Link>
        </Button>
      </div>

      {/*
        The digest is the only thing that connects what a buyer saw to a line in the runtime
        logs. It is a hash of the error, not a secret, and an attendee emailing "reference
        4227342853" is the difference between a diagnosable report and "the site was broken".
      */}
      {error.digest ? (
        <p className="border-t border-[var(--line)] pt-4 text-sm text-[var(--ink-muted)]">
          If it keeps happening, quote reference{" "}
          <span className="font-mono text-[var(--ink)]">{error.digest}</span>.
        </p>
      ) : null}
    </div>
  );
}
