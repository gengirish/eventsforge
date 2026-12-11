import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  loadDashboard,
  loadEvent,
  loadEventFields,
  loadEventPromos,
  loadEventSeatStats,
  loadExpiredHeldByTier,
} from "@/components/dashboard/data";
import {
  formatCapacity,
  formatDateTime,
  formatEventWindow,
  isoToZonedInput,
} from "@/components/format";
import { DuplicateEvent } from "@/components/dashboard/duplicate-event";
import { EventDangerZone } from "@/components/dashboard/event-danger-zone";
import { EventForm } from "@/components/dashboard/event-form";
import { FieldEditor } from "@/components/dashboard/field-editor";
import { InvitePanel } from "@/components/dashboard/invite-panel";
import { PromoEditor } from "@/components/dashboard/promo-editor";
import { PublishToggle } from "@/components/dashboard/publish-toggle";
import { ListingToggle } from "@/components/dashboard/listing-toggle";
import { SourceBreakdownCard } from "@/components/dashboard/source-breakdown-card";
import { loadSourceBreakdown } from "@/lib/attribution-report";
import { SetupNotice } from "@/components/dashboard/setup-notice";
import { parseSetupKind } from "@/components/dashboard/setup-kind";
import { ScannerPinCard } from "@/components/dashboard/scanner-pin-card";
import { TierEditor } from "@/components/dashboard/tier-editor";
import {
  ErrorPanel,
  EventStatusBadge,
  NoAccessPanel,
  PageHeader,
  ROLE_LABELS,
} from "@/components/dashboard/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { displayEventStatus } from "@/lib/event-display-status";
import Link from "next/link";
import { Users } from "lucide-react";

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** Today's `YYYY-MM-DD` in `timezone` — the `min` for the duplicate dialog's date box. This page
 *  is dynamic (it reads the session), so a clock read here is not baked into a cached render. */
function todayIn(timezone: string): string {
  return isoToZonedInput(new Date().toISOString(), timezone).split("T")[0];
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const state = await loadDashboard();
  if (state.kind !== "ready" || !state.canManage) return { title: "Event" };
  const { id } = await params;
  const event = await loadEvent(state.session, id);
  return { title: event ? event.title : "Event" };
}

/**
 * `/dashboard/events/[id]` — the event editor, with its ticket types inline.
 *
 * An id belonging to another organization does not match `orgId: session.orgId` and 404s,
 * rather than 403ing and thereby confirming the record exists.
 */
export default async function EventPage({ params, searchParams }: Props) {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Only managers and owners can edit events."
      />
    );
  }

  const { id } = await params;
  const found = await loadEvent(state.session, id);
  if (!found) notFound();

  /*
   * Expired holds are SHOWN as such, never released from here. An ended event's expired holds
   * sit ACTIVE for ever (nothing calls `takeHold()` on it again and release-holds is
   * unscheduled), which is how "1 held" survived 45 days (QA D2). Sweeping them on page load was
   * tried and refused in review: an expired hold can belong to a UPI buyer who has paid and is
   * waiting for this organizer to verify — `consumeHold()` accepts that hold on purpose, and
   * reaping it first turns "Verify" into a refund (the 2026-08-18 incident). A dashboard GET
   * must not be able to do that, so this is a read.
   */
  const event = found;

  const [promos, form, statsMap, expiredHeldByTier, sourceBreakdown] = await Promise.all([
    loadEventPromos(state.session, event.id),
    loadEventFields(state.session, event.id),
    loadEventSeatStats(state.session.orgId, [event.id]),
    loadExpiredHeldByTier(state.session.orgId, event.id),
    loadSourceBreakdown(state.session.orgId, event.id),
  ]);

  // An enum, never text: any other value is ignored (see setup-notice.tsx).
  const setupKind = parseSetupKind((await searchParams).setup);

  const activeTiers = event.tiers.filter((t) => t.archivedAt === null);
  // The same definition the events list uses — see `loadEventSeatStats()`.
  const stats = statsMap.get(event.id) ?? {
    sold: 0,
    total: 0,
    refundsPending: { count: 0, outstandingPaise: 0 },
  };
  const sold = stats.sold;
  const capacity = stats.total;
  const owed = stats.refundsPending;

  return (
    <div className="space-y-6">
      <PageHeader
        title={event.title}
        description={formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
        backHref="/dashboard"
        backLabel="Events"
        action={
          <div className="flex flex-wrap items-center gap-2">
            {/* Beside Publish rather than buried in a card: on the day of an event this is the
                page an organizer opens and the manifest is the only thing they want from it. */}
            <Button asChild variant="outline">
              <Link href={`/dashboard/events/${event.id}/attendees`}>
                <Users aria-hidden="true" className="size-4" />
                Attendees
              </Link>
            </Button>
            <DuplicateEvent event={event} minDate={todayIn(event.timezone)} />
            <PublishToggle event={event} />
          </div>
        }
      />

      {setupKind ? (
        <SetupNotice
          eventId={event.id}
          kind={setupKind}
          resolved={setupKind === "tier" ? activeTiers.length > 0 : event.status !== "DRAFT"}
        />
      ) : null}

      {event.status === "DRAFT" && activeTiers.length === 0 ? (
        <ErrorPanel
          title="This event cannot be published yet"
          detail="Add at least one ticket type below. The API refuses to publish an event with nothing to sell."
        />
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center gap-3">
            Status
            <EventStatusBadge status={displayEventStatus(event, new Date())} />
            {event.hiddenFromPublic ? <Badge variant="outline">Hidden from public pages</Badge> : null}
            {event.status === "CANCELLED" && owed.count > 0 ? (
              <Link
                href={`/dashboard/orders?eventId=${event.id}&refund=outstanding`}
                className="rounded-[var(--radius-pill)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
              >
                <Badge variant="warning">Refunds not started ({owed.count})</Badge>
              </Link>
            ) : null}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-muted-foreground">Public URL</dt>
              <dd className="font-mono break-all">/e/{event.slug}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Published</dt>
              <dd>
                {event.publishedAt
                  ? formatDateTime(event.publishedAt, event.timezone)
                  : "Not published"}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Seats sold</dt>
              <dd className="tabular-nums">
                {sold} of {formatCapacity(capacity)}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Timezone</dt>
              <dd>{event.timezone}</dd>
            </div>
          </dl>
          <div className="mt-6 border-t border-[var(--line)] pt-4">
            <ListingToggle event={event} />
          </div>
        </CardContent>
      </Card>

      {/* Renders nothing until the event has a paid booking. */}
      <SourceBreakdownCard eventId={event.id} breakdown={sourceBreakdown} />

      <TierEditor
        event={event}
        // An age floor is only enforceable when some live question is marked as the date of
        // birth; the tier editor says so rather than letting the gap surface at a gate.
        hasDateOfBirthField={Object.values(form.semantics).includes("DATE_OF_BIRTH")}
        seatCap={state.org.planLimits.maxSeatsPerEvent}
        expiredHeldByTier={expiredHeldByTier}
      />

      {/* Directly under the tiers, because a question is routinely scoped to one of them and
          the tier list is what the checkboxes in here refer to. */}
      <FieldEditor
        eventId={event.id}
        fields={form.fields}
        tiers={event.tiers}
        answerCounts={form.answerCounts}
        semantics={form.semantics}
        optionLimits={form.optionLimits}
        fileQuestions={state.org.planLimits.fileQuestions}
      />

      {/* Under the questions, because an invite has to answer them, and above promos because a
          comp is not a discount — it is a seat given away, and the two get confused often enough
          that their controls should not sit next to each other. */}
      <InvitePanel
        eventId={event.id}
        eventStatus={event.status}
        tiers={event.tiers}
        fields={form.fields}
      />

      {/* Below the tiers on purpose: a discount is a modifier on something that must already
          exist, and an event with nothing to sell has nothing to discount. */}
      <PromoEditor eventId={event.id} timezone={event.timezone} promos={promos} />

      <ScannerPinCard event={event} />

      <EventForm
        event={event}
        orgHasCollectionVpa={Boolean(state.org.collectionVpa)}
        razorpayConnect={{
          configured: state.org.razorpayConnect.configured,
          connected: state.org.razorpayConnect.connected,
        }}
      />

      {/* Last on the page on purpose — the two irreversible-ish actions sit below everything an
          organizer came here to do, not beside the publish button they press every day. */}
      <EventDangerZone
        event={event}
        orderCount={event.orderCount}
        ticketCount={event.ticketCount}
        refundsPending={owed}
      />
    </div>
  );
}
