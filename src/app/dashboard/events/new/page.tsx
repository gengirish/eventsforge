import type { Metadata } from "next";
import Link from "next/link";
import { loadDashboard } from "@/components/dashboard/data";
import { EventComposer } from "@/components/dashboard/event-composer";
import { NoAccessPanel, ROLE_LABELS } from "@/components/dashboard/states";
import { getPlanEntitlements, loadPlanUsage } from "@/lib/plans";

export const metadata: Metadata = { title: "New event" };

/**
 * The window the composer arrives prefilled with: the next half hour, and an hour after it.
 *
 * Computed **here**, on the server, and handed down as ISO instants. The composer is a client
 * component, so a clock read inside it is either a hydration mismatch (a `useState` initializer
 * runs during the server render too) or a `setState` inside an effect, which is a cascading
 * render the React compiler rule rejects. A prop is deterministic on both sides.
 *
 * Safe to read a clock here because this page is dynamic — `loadDashboard()` reads the session,
 * so there is no cached render for a stale "next half hour" to be baked into.
 */
function defaultWindow(): { defaultStartsAt: string; defaultEndsAt: string } {
  const HALF_HOUR = 30 * 60_000;
  const start = new Date(Math.ceil(Date.now() / HALF_HOUR) * HALF_HOUR);
  return {
    defaultStartsAt: start.toISOString(),
    defaultEndsAt: new Date(start.getTime() + 60 * 60_000).toISOString(),
  };
}

/**
 * `/dashboard/events/new` — the composer.
 *
 * Creates the event **and its first ticket type** in one submit, and optionally publishes it.
 * `POST /api/events` still only ever creates a DRAFT; the composer makes the other two calls
 * itself. See `event-composer.tsx` for the failure semantics of a three-call submit.
 *
 * No `PageHeader` here, unlike every other dashboard page: a visible "New event" heading would
 * sit directly above a 36px input placeheld "Event name" and say the same thing twice, at the
 * one moment the organizer is meant to start typing. The `<h1>` is still rendered, just
 * `sr-only` — dropping it would leave the page with no heading at all, which is what breaks
 * heading-by-heading navigation. A visible label is not the same thing as an accessible one,
 * and this file makes the same trade `composer-parts.tsx` documents for its rows.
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

  // Plan limits the composer can pre-empt. Counting live events needs the clock and the
  // database, so it happens here rather than in the client component.
  const usage = await loadPlanUsage(state.session.orgId);
  // The same entitlements Billing shows (QA D3) — see `getPlanEntitlements()`.
  const entitlements = getPlanEntitlements(usage.limits, {
    razorpayConnectConfigured: state.org.razorpayConnect.configured,
  });
  const maxLive = entitlements.maxLiveEvents;

  return (
    <div className="space-y-4">
      <h1 className="sr-only">New event</h1>
      <Link
        href="/dashboard"
        className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        ← Events
      </Link>
      <EventComposer
        orgName={state.org.name}
        orgDefaultPaymentMode={state.org.defaultPaymentMode}
        orgHasCollectionVpa={Boolean(state.org.collectionVpa)}
        razorpayConnect={{
          configured: state.org.razorpayConnect.configured,
          connected: state.org.razorpayConnect.connected,
        }}
        plan={{
          maxSeatsPerEvent: entitlements.maxSeatsPerEvent,
          liveEventsFull: maxLive !== null && usage.liveEvents >= maxLive,
          maxLiveEvents: maxLive,
          // Plan inclusion only; the composer combines it with `razorpayConnect.configured` above,
          // which is the other half of `entitlements.razorpayConnectAvailability`.
          razorpayConnect: entitlements.razorpayConnect,
        }}
        {...defaultWindow()}
      />
    </div>
  );
}
