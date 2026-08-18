import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadDashboard, loadEvent } from "@/components/dashboard/data";
import { formatDateTime, formatEventWindow } from "@/components/format";
import { EventForm } from "@/components/dashboard/event-form";
import { PublishToggle } from "@/components/dashboard/publish-toggle";
import { ScannerPinCard } from "@/components/dashboard/scanner-pin-card";
import { TierEditor } from "@/components/dashboard/tier-editor";
import {
  ErrorPanel,
  EventStatusBadge,
  NoAccessPanel,
  PageHeader,
  ROLE_LABELS,
} from "@/components/dashboard/states";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type Props = { params: Promise<{ id: string }> };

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
export default async function EventPage({ params }: Props) {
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
  const event = await loadEvent(state.session, id);
  if (!event) notFound();

  const activeTiers = event.tiers.filter((t) => t.archivedAt === null);
  const sold = event.tiers.reduce((n, t) => n + t.quantitySold, 0);
  const capacity = activeTiers.reduce((n, t) => n + t.quantityTotal, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title={event.title}
        description={formatEventWindow(event.startsAt, event.endsAt, event.timezone)}
        backHref="/dashboard"
        backLabel="Events"
        action={<PublishToggle event={event} />}
      />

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
            <EventStatusBadge status={event.status} />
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
                {sold} of {capacity}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Timezone</dt>
              <dd>{event.timezone}</dd>
            </div>
          </dl>
        </CardContent>
      </Card>

      <TierEditor event={event} />

      <ScannerPinCard event={event} />

      <EventForm
        event={event}
        orgDefaultPaymentMode={state.org.defaultPaymentMode}
        orgHasCollectionVpa={Boolean(state.org.collectionVpa)}
      />
    </div>
  );
}
