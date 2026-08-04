import type { Metadata } from "next";
import { loadDashboard, loadOrders } from "@/components/dashboard/data";
import { OrderTable } from "@/components/dashboard/order-table";
import { EmptyState, NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";

export const metadata: Metadata = { title: "Orders" };

/**
 * `/dashboard/orders` — every order across the org's events, newest first.
 *
 * Checkout is live (CLAUDE.md "What exists"), so this reads real `Order` rows rather than the
 * placeholder empty state the phase-0 scaffold shipped. There is no `GET /api/orders` route —
 * only `/api/refunds` was built this phase — so `loadOrders()` reads Postgres directly the same
 * way `loadEvents()` does, scoped by `orgId: session.orgId`.
 */
export default async function OrdersPage() {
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

  const orders = await loadOrders(state.session);

  return (
    <div className="space-y-6">
      <PageHeader title="Orders" description="Ticket sales across all of your events." />
      {orders.length === 0 ? (
        <EmptyState
          title="No orders yet"
          description="Orders appear here once a buyer completes checkout on one of your published events."
        />
      ) : (
        <OrderTable orders={orders} />
      )}
    </div>
  );
}
