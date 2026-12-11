import type { Metadata } from "next";
import Link from "next/link";
import { CircleDollarSign } from "lucide-react";
import {
  countOrdersAwaitingPayment,
  loadDashboard,
  loadEvents,
  loadOrders,
} from "@/components/dashboard/data";
import { OrderFilters } from "@/components/dashboard/order-filters";
import { OrdersPager } from "@/components/dashboard/orders-pager";
import { pageRange } from "@/lib/pagination";
import { OrderStatsPanel } from "@/components/dashboard/order-stats-panel";
import { OrderTable } from "@/components/dashboard/order-table";
import { EmptyState, NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { orderListQuerySchema } from "@/lib/validations";

export const metadata: Metadata = { title: "Orders" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/**
 * `/dashboard/orders` — every order across the org's events, newest first, searchable.
 *
 * Checkout is live (CLAUDE.md "What exists"), so this reads real `Order` rows rather than the
 * placeholder empty state the phase-0 scaffold shipped. There is no `GET /api/orders` route —
 * only `/api/refunds` was built this phase — so `loadOrders()` reads Postgres directly the same
 * way `loadEvents()` does, scoped by `orgId: session.orgId`.
 *
 * **The filters and the page are query params, and both are resolved in Postgres.** Filtering or
 * slicing the fetched rows in the browser would only ever search what is on screen and would
 * confidently report "no results" for anyone older — the failure mode of a search that lies.
 * Reading them from the URL also makes a filtered view shareable and the back button work.
 *
 * `page` is clamped by `loadOrders()` against the real match count, so the number rendered in the
 * pager is the page actually returned rather than the one the URL asked for — a stale `?page=7`
 * shows the last page instead of an empty table.
 *
 * A malformed param narrows nothing rather than erroring: `orderListQuerySchema` is applied with
 * `.catch()` per field, because an ops screen showing a validation error instead of the orders is
 * worse than one ignoring a typo someone left in the address bar.
 *
 * `payment=awaiting` is read directly rather than through `orderListQuerySchema` — that schema
 * belongs to `ef-api` (`src/lib/validations.ts`) and does not carry this field yet, so any other
 * value is simply ignored, the same "narrows nothing" posture the schema's own `.catch()` takes.
 * The count banner is independent of every other filter on purpose: an organizer filtering by
 * event or by a failed delivery still needs to know money is waiting elsewhere.
 */
export default async function OrdersPage({ searchParams }: Props) {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Orders are visible to managers and owners."
      />
    );
  }

  const raw = await searchParams;
  const filters = orderListQuerySchema.parse({
    // `searchParams` hands back `string | string[]`; a repeated key (`?q=a&q=b`) takes the first.
    q: first(raw.q),
    status: first(raw.status),
    eventId: first(raw.eventId),
    delivery: first(raw.delivery),
    page: first(raw.page),
    pageSize: first(raw.pageSize),
  });
  const awaitingPayment = first(raw.payment) === "awaiting";
  // Same posture as `payment`: any other value narrows nothing.
  const refundOutstanding = first(raw.refund) === "outstanding";
  // Link filters (`?source=&content=`): read directly like `payment`, because
  // `orderListQuerySchema` belongs to ef-api. Blank narrows nothing; the cap matches the column.
  const source = first(raw.source)?.trim().slice(0, 100) || undefined;
  const content = first(raw.content)?.trim().slice(0, 100) || undefined;
  // `?paid=1` — set by the "Bookings by source" card so its link lists what it counted.
  const paidOnly = first(raw.paid) === "1";

  const [{ items, total, page, pageSize }, events, awaitingCount] = await Promise.all([
    loadOrders(state.session, { ...filters, awaitingPayment, refundOutstanding, source, content, paidOnly }),
    loadEvents(state.session),
    countOrdersAwaitingPayment(state.session),
  ]);

  // Only the real filters count here — a page number is not one. Including it would render
  // "No orders match those filters" for a page that is merely past the end.
  const filtered = Boolean(
    filters.q || filters.status || filters.eventId || filters.delivery || awaitingPayment || refundOutstanding || source || content || paidOnly
  );
  const { from, to } = pageRange(page, pageSize, total);

  return (
    <div className="space-y-6">
      <PageHeader title="Orders" description="Ticket sales across all of your events." />

      <OrderStatsPanel />

      {/* Visible regardless of the filters above — money waiting on a human is the one thing
          this page must not let an organizer scroll past. */}
      {awaitingCount > 0 ? (
        <Link
          href="/dashboard/orders?payment=awaiting"
          className="flex items-center gap-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-4 py-3 text-sm transition-colors hover:bg-[color-mix(in_oklch,var(--warning),transparent_85%)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
        >
          <CircleDollarSign aria-hidden="true" className="size-5 shrink-0 text-[var(--warning)]" />
          <span>
            <strong className="numeric">{awaitingCount}</strong>{" "}
            {awaitingCount === 1 ? "order is" : "orders are"} awaiting payment verification —
            review {awaitingCount === 1 ? "it" : "them"} now.
          </span>
        </Link>
      ) : null}

      <OrderFilters events={events.map((e) => ({ id: e.id, title: e.title }))} />

      {items.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No orders match those filters"
            description="Try a different search term, or clear the filters to see every order."
            helpTo="organizers/reading-the-orders-list"
          />
        ) : (
          <EmptyState
            title="No orders yet"
            description="Orders appear here once a buyer completes checkout on one of your published events."
            helpTo="organizers/reading-the-orders-list"
          />
        )
      ) : (
        <>
          {/*
            Say which slice of what is on screen. The list used to be capped at 100 with no way
            to reach the rest, and it said so; now the rest is reachable and this line says where
            in it the reader is. `role="status"` so paging is announced rather than silently
            swapping the table out underneath a screen reader.
          */}
          <p className="text-sm text-[var(--ink-muted)]" role="status">
            {total > pageSize
              ? `Showing ${from}–${to} of ${total} ${filtered ? "matching " : ""}orders.`
              : `${total} ${total === 1 ? "order" : "orders"}${filtered ? " matching" : ""}.`}
          </p>
          <OrderTable orders={items} now={new Date()} />
          <OrdersPager page={page} pageSize={pageSize} total={total} />
        </>
      )}
    </div>
  );
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}
