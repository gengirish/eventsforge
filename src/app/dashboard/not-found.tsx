import Link from "next/link";
import { EmptyState } from "@/components/dashboard/states";
import { Button } from "@/components/ui/button";

/**
 * The 404 for an organizer, not an attendee.
 *
 * `GET /dashboard/events/[id]` and `/dashboard/orders/[id]` both `notFound()` on an id that is
 * missing *or belongs to another organization* — the two are deliberately indistinguishable, so
 * this copy must not guess which happened. Without this file those routes would fall through to
 * the root 404, which offers "Browse upcoming events" to somebody who was mid-way through their
 * own console.
 *
 * It renders inside the dashboard layout, so the nav stays on screen and the way back is the
 * one already in front of them.
 */
export default function DashboardNotFound() {
  return (
    <EmptyState
      title="We could not find that"
      description="It may have been deleted, or the link may point at another organization's record. Check the address, or pick it up from your events list."
      action={
        <Button asChild variant="default">
          <Link href="/dashboard">Back to events</Link>
        </Button>
      }
    />
  );
}
