import type { Metadata } from "next";
import { loadDashboard, loadEvents, loadOrders } from "@/components/dashboard/data";
import { OrderFilters } from "@/components/dashboard/order-filters";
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
 * **The filters are query params, and the filtering runs in Postgres.** The list is capped at 100
 * rows, so filtering the fetched page in the browser would search only the newest hundred orders
 * and confidently report "no results" for anyone older — the failure mode of a search that lies.
 * Reading them from the URL also makes a filtered view shareable and the back button work.
 *
 * A malformed param narrows nothing rather than erroring: `orderListQuerySchema` is applied with
 * `.catch()` per field, because an ops screen showing a validation error instead of the orders is
 * worse than one ignoring a typo someone left in the address bar.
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
  });

  const [{ items, total, limit }, events] = await Promise.all([
    loadOrders(state.session, filters),
    loadEvents(state.session),
  ]);

  const filtered = Boolean(filters.q || filters.status || filters.eventId || filters.delivery);
  const truncated = total > limit;

  return (
    <div className="space-y-6">
      <PageHeader title="Orders" description="Ticket sales across all of your events." />

      <OrderFilters events={events.map((e) => ({ id: e.id, title: e.title }))} />

      {items.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No orders match those filters"
            description="Try a different search term, or clear the filters to see every order."
          />
        ) : (
          <EmptyState
            title="No orders yet"
            description="Orders appear here once a buyer completes checkout on one of your published events."
          />
        )
      ) : (
        <>
          {/*
            Say what is on screen and what is not. The list is capped, and a capped list that
            reports nothing about the cap reads as "this is all of them" — which is exactly how a
            missing order becomes an hour of confusion.
          */}
          <p className="text-sm text-[var(--ink-muted)]" role="status">
            {truncated
              ? `Showing the newest ${items.length} of ${total} matching orders — narrow the search to see the rest.`
              : `${total} ${total === 1 ? "order" : "orders"}${filtered ? " matching" : ""}.`}
          </p>
          <OrderTable orders={items} />
        </>
      )}
    </div>
  );
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}
