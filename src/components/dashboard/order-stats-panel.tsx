"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AlertTriangle, Download, ShieldQuestion } from "lucide-react";
import { api } from "@/components/api-client";
import { formatPaise } from "@/components/format";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { OrderStatsDto } from "@/app/api/_dto";

/**
 * The summary strip over `GET /api/orders/stats?eventId=&from=&to=` — leads, paid, refunded,
 * revenue and conversion for the org (or one event, when the page's own `eventId` filter is
 * set), plus the two "money that needs a human" counts and CSV export.
 *
 * **Read the eventId filter, do not add a second one.** `OrderFilters` already owns `?eventId=`
 * as URL state; this panel reads the same param rather than rendering its own event picker,
 * so "the stats above" and "the table below" can never point at two different events. This panel
 * does not surface `from`/`to` — there is no date-range control on this page yet, and the route
 * treats an absent bound as "no bound" (`orderStatsQuerySchema`), so omitting them is correct,
 * not a shortcut.
 *
 * **`upiAwaitingVerification` here is a number, not a second alert banner.** The page already
 * has one loud, reliable call-to-action for this fact — computed straight from Postgres via
 * `countOrdersAwaitingPayment()`, no network round trip, no loading flicker — immediately above
 * the filters. Rendering a second version of the same claim here, sourced from a different
 * endpoint, is exactly the "two views disagreeing about who paid" failure the task brief warns
 * against, so this tile links to the same `?payment=awaiting` queue rather than repeating the
 * warning copy. `GET /api/orders/stats`'s own doc comment computes it from the identical
 * `@@index([orgId, status, paymentClaimedAt])` predicate, so the two numbers should never drift
 * — but they are still two reads, and a real disagreement between them is worth reporting as a
 * bug rather than assumed away.
 */

function StatTile({
  label,
  value,
  href,
  tone,
}: {
  label: string;
  value: string;
  href?: string;
  tone?: "warning";
}) {
  const inner = (
    <>
      <dt className="text-xs text-[var(--ink-muted)]">{label}</dt>
      <dd
        className={`numeric text-xl font-semibold ${tone === "warning" ? "text-[var(--warning)]" : ""}`}
      >
        {value}
      </dd>
    </>
  );
  const className =
    "rounded-[var(--radius-base)] border border-[var(--line)] px-4 py-3" +
    (href ? " transition-colors hover:bg-[var(--surface-raised)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none" : "");

  if (href) {
    return (
      <Link href={href} className={className}>
        {inner}
      </Link>
    );
  }
  return <div className={className}>{inner}</div>;
}

export function OrderStatsPanel() {
  const params = useSearchParams();
  const eventId = params.get("eventId");

  const [stats, setStats] = useState<OrderStatsDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const qs = new URLSearchParams();
    if (eventId) qs.set("eventId", eventId);
    const query = qs.toString();

    void (async () => {
      // The loading/error reset happens inside the async body rather than in the effect body:
      // a synchronous setState during an effect triggers a cascading render, which the flat
      // eslint config rejects outright. Switching events therefore keeps showing the previous
      // numbers for one paint instead of flashing a skeleton — the better behaviour anyway,
      // since the panel sits above a table that does the same.
      if (!cancelled) {
        setLoading(true);
        setError(null);
      }
      const res = await api.get<OrderStatsDto>(`/api/orders/stats${query ? `?${query}` : ""}`);
      if (cancelled) return;
      setLoading(false);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setStats(res.data);
    })();

    return () => {
      cancelled = true;
    };
  }, [eventId]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Overview</CardTitle>
        <CardDescription>
          {eventId ? "For the selected event." : "Across all of your events."} Leads are orders
          started but never paid; conversion is paid ÷ (leads + paid).
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div
            aria-hidden="true"
            className="h-24 animate-pulse rounded-[var(--radius-base)] bg-[var(--surface-sunk)]"
          />
        ) : error ? (
          <p
            role="alert"
            className="flex gap-2 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
          >
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--critical)]" />
            <span>{error}</span>
          </p>
        ) : stats ? (
          <>
            <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <StatTile label="Leads" value={String(stats.leads)} />
              <StatTile label="Paid" value={String(stats.paid)} />
              <StatTile label="Refunded" value={String(stats.refunded)} />
              <StatTile label="Revenue" value={formatPaise(stats.revenuePaise)} />
              <StatTile label="Conversion" value={`${(stats.conversionBps / 100).toFixed(1)}%`} />
            </dl>

            {stats.upiAwaitingVerification > 0 || stats.stuckPaidNoTicket > 0 ? (
              <dl className="grid gap-3 sm:grid-cols-2">
                {stats.upiAwaitingVerification > 0 ? (
                  <StatTile
                    label="Awaiting UPI verification"
                    value={String(stats.upiAwaitingVerification)}
                    href="/dashboard/orders?payment=awaiting"
                    tone="warning"
                  />
                ) : null}
                {stats.stuckPaidNoTicket > 0 ? (
                  <StatTile
                    label="Paid, but no ticket issued"
                    value={String(stats.stuckPaidNoTicket)}
                    href="/dashboard/orders?status=PAID"
                    tone="warning"
                  />
                ) : null}
              </dl>
            ) : null}

            {stats.stuckPaidNoTicket > 0 ? (
              <p className="flex items-start gap-2 text-xs text-[var(--ink-muted)]">
                <ShieldQuestion aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                Money was received on these orders but no ticket exists — look for a{" "}
                <strong className="numeric">0</strong> in the Tickets column of a paid row below.
                This is the escalation queued when a hold runs out from under a payment already
                in flight; it does not fix itself and needs a manual refund or a manual mint.
              </p>
            ) : null}
          </>
        ) : null}

        {/*
          Exactly `?type=leads|paid` — the given contract carries no `eventId`/date scoping, so
          this does not invent one. A real `<a>`, not a button-that-calls-fetch: the response is
          a file download, and a native navigation is both the accessible choice and the only
          one that lets the browser's own download UI (and `Content-Disposition` filename) work
          without extra plumbing.

          `no-html-link-for-pages` is disabled per link rather than obeyed. It treats every App
          Router route handler as a page, so it reads these two as navigations to `/api/orders/
          export/` and demands `<Link />` — which would client-route to a CSV and render nothing.
          The rule does exempt `<a download>`, and that looked like the tidier answer, but adding
          the attribute changed the download itself: Chromium stopped honouring the response's
          `Content-Disposition` and saved `export.json` (guessed from the URL) before cancelling.
          A lint fix is not worth altering a working download, so the suppression stays.
        */}
        <div className="flex flex-wrap gap-3 border-t border-[var(--line)] pt-4">
          <Button asChild variant="outline" size="sm">
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a CSV download, not a page */}
            <a href="/api/orders/export?type=leads">
              <Download aria-hidden="true" className="size-3.5" />
              Export leads (CSV)
            </a>
          </Button>
          <Button asChild variant="outline" size="sm">
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a CSV download, not a page */}
            <a href="/api/orders/export?type=paid">
              <Download aria-hidden="true" className="size-3.5" />
              Export paid orders (CSV)
            </a>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
