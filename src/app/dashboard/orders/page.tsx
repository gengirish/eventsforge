import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
import { EmptyState, NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";

export const metadata: Metadata = { title: "Orders" };

/**
 * `/dashboard/orders` — a real destination for the nav link, and honest about being empty.
 *
 * Orders exist only once checkout ships (phase 5). Linking to a 404 from the shell would look
 * like a bug; inventing a fake table would look like a feature.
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

  return (
    <div className="space-y-6">
      <PageHeader title="Orders" description="Ticket sales across all of your events." />
      <EmptyState
        title="No orders yet"
        description="Orders appear here once checkout is live. Publish an event and add ticket types in the meantime."
      />
    </div>
  );
}
