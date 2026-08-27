import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { loadDashboard, loadEvent } from "@/components/dashboard/data";
import { AttendeeFilters } from "@/components/dashboard/attendee-filters";
import { AttendeeTable } from "@/components/dashboard/attendee-table";
import { OrdersPager } from "@/components/dashboard/orders-pager";
import {
  EmptyState,
  NoAccessPanel,
  PageHeader,
  ROLE_LABELS,
} from "@/components/dashboard/states";
import { loadAttendees } from "@/lib/attendees";
import { ATTENDEE_PAGE_SIZES, attendeeQuerySchema } from "@/lib/validations";

/**
 * `/dashboard/events/[id]/attendees` — the participant manifest.
 *
 * The first screen in the product whose unit is a **ticket** rather than an order. Everything
 * else — the order list, the order detail, both exports — is buyer-shaped, which answers "who
 * paid" and not "who is coming". For anything larger than a meetup those are different lists:
 * a four-seat order is four people, one of whom may have been handed their ticket by another.
 *
 * **Filtering and paging both run in Postgres**, exactly as on `/dashboard/orders`. One page is
 * fetched at a time, so filtering the fetched rows client-side would search only what is on
 * screen and confidently report "no attendees match" for somebody on page 3.
 *
 * `loadAttendees()` clamps `page` against the real match count and returns the page it actually
 * served; the pager renders *that*, not what the URL asked for. A stale `?page=40` from a
 * bookmark therefore lands on the last page rather than on an empty table under a "3,120
 * attendees" heading.
 */

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const state = await loadDashboard();
  if (state.kind !== "ready" || !state.canManage) return { title: "Attendees" };
  const { id } = await params;
  const event = await loadEvent(state.session, id);
  return { title: event ? `Attendees — ${event.title}` : "Attendees" };
}

export default async function AttendeesPage({ params, searchParams }: Props) {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="Only managers and owners can see the attendee list."
      />
    );
  }

  const { id } = await params;
  const event = await loadEvent(state.session, id);
  if (!event) notFound();

  /*
   * The same schema the export route parses, so the screen and the file cannot disagree about
   * what a filter means. Every field `.catch()`es, so a mangled query string narrows nothing
   * rather than erroring — `searchParams` is whatever was last in the address bar.
   */
  const raw = await searchParams;
  const query = attendeeQuerySchema.parse(
    Object.fromEntries(
      Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v])
    )
  );

  const { rows, columns, total, page, pageSize } = await loadAttendees(
    event.id,
    state.session.orgId,
    {
      q: query.q ?? null,
      tierId: query.tierId ?? null,
      status: query.status ?? null,
      checkedIn: query.checkedIn ?? null,
    },
    { page: query.page, pageSize: query.pageSize }
  );

  const filtered = Boolean(query.q || query.tierId || query.status || query.checkedIn);
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);

  const checkedIn = rows.filter((r) => r.checkedInAt !== null).length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Attendees"
        description={event.title}
        backHref={`/dashboard/events/${event.id}`}
        backLabel="Event"
      />

      <AttendeeFilters
        eventId={event.id}
        // Archived tiers are offered too. A tier archived mid-sale still has attendees on it,
        // and they are exactly the people somebody goes looking for.
        tiers={event.tiers.map((t) => ({ id: t.id, name: t.name }))}
      />

      {rows.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No attendees match those filters"
            description="Try a different search term, or clear the filters to see everyone."
          />
        ) : (
          <EmptyState
            title="No attendees yet"
            description="Attendees appear here as soon as an order is paid and its tickets are issued. A ticket handed on through a transfer shows its new holder."
            helpTo="organizers/the-attendee-list"
          />
        )
      ) : (
        <>
          <p className="text-sm text-[var(--ink-muted)]" role="status">
            {total > pageSize
              ? `Showing ${from}–${to} of ${total} ${filtered ? "matching " : ""}attendees.`
              : `${total} ${total === 1 ? "attendee" : "attendees"}${filtered ? " matching" : ""}.`}
            {/* Scoped to this page, and it says so. A count across the whole result set would
                need a second aggregate query, and quietly reporting one number as the other is
                how an organizer concludes the gate is broken. */}
            {checkedIn > 0 ? ` ${checkedIn} of these checked in.` : null}
          </p>
          <AttendeeTable rows={rows} columns={columns} timezone={event.timezone} />
          <OrdersPager
            page={page}
            pageSize={pageSize}
            total={total}
            label="Attendees"
            pageSizes={ATTENDEE_PAGE_SIZES}
            defaultPageSize={ATTENDEE_PAGE_SIZES[0]}
          />
        </>
      )}
    </div>
  );
}
