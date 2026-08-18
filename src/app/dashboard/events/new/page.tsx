import type { Metadata } from "next";
import { loadDashboard } from "@/components/dashboard/data";
import { EventForm } from "@/components/dashboard/event-form";
import { NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";

export const metadata: Metadata = { title: "New event" };

/**
 * `/dashboard/events/new` — creates a DRAFT.
 *
 * `POST /api/events` always creates a DRAFT; publishing is a separate status transition on the
 * event page, once there is at least one ticket type to sell.
 */
export default async function NewEventPage() {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Only managers and owners can create events."
      />
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="New event"
        description="Saved as a draft. Add ticket types next, then publish."
        backHref="/dashboard"
        backLabel="Events"
      />
      <EventForm
        orgDefaultPaymentMode={state.org.defaultPaymentMode}
        orgHasCollectionVpa={Boolean(state.org.collectionVpa)}
      />
    </div>
  );
}
