import Link from "next/link";
import { Plus } from "lucide-react";
import { loadDashboard, loadEvents, loadSeatCounts } from "@/components/dashboard/data";
import { EventTable } from "@/components/dashboard/event-table";
import { EmptyState, NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { Button } from "@/components/ui/button";

/**
 * `/dashboard` — the event list.
 *
 * `requireRole("MANAGER")` guards `GET /api/events`, so a SCANNER gets the no-access panel
 * rather than an empty table that implies the organization has no events.
 */

export default async function DashboardPage() {
  const state = await loadDashboard();
  // The layout has already redirected or rendered the bootstrap form; this is belt and braces.
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Events are managed by managers and owners. Scanners check attendees in at the door."
      />
    );
  }

  const [events, seats] = await Promise.all([
    loadEvents(state.session),
    loadSeatCounts(state.session),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Events"
        description={`${events.length} event${events.length === 1 ? "" : "s"} in ${state.org.name}.`}
        action={
          events.length > 0 ? (
            // The one accent on this screen. The primary button means "the action that creates
            // something" across the product — it is "Create your event, free" on the landing page
            // and this here, and nothing else on the dashboard competes for it.
            <Button asChild variant="default">
              <Link href="/dashboard/events/new">
                <Plus aria-hidden="true" className="size-4" />
                New event
              </Link>
            </Button>
          ) : undefined
        }
      />

      {events.length === 0 ? (
        <EmptyState
          title="No events yet"
          description="Create a draft, add its ticket types, then publish it. Nothing is visible to the public until you do."
          helpTo="organizers/create-and-publish-an-event"
          action={
            <Button asChild variant="default">
              <Link href="/dashboard/events/new">
                <Plus aria-hidden="true" className="size-4" />
                Create your first event
              </Link>
            </Button>
          }
        />
      ) : (
        <EventTable events={events} seats={seats} />
      )}
    </div>
  );
}
