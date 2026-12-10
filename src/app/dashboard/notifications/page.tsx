import type { Metadata } from "next";
import Link from "next/link";
import { loadDashboard, loadEvents } from "@/components/dashboard/data";
import { formatDateTime12 } from "@/components/format";
import { NotificationFilters } from "@/components/dashboard/notification-filters";
import { OrdersPager } from "@/components/dashboard/orders-pager";
import { EmptyState, NoAccessPanel, PageHeader, ROLE_LABELS } from "@/components/dashboard/states";
import { WhatsAppStateBadge } from "@/components/dashboard/whatsapp-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { pageRange } from "@/lib/pagination";
import { loadNotificationList, type NotificationListItem } from "@/lib/whatsapp-dashboard";
import { WHATSAPP_TYPE_LABEL } from "@/lib/whatsapp-status";
import { notificationListQuerySchema } from "@/lib/validations";

export const metadata: Metadata = { title: "WhatsApp messages" };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const IST = "Asia/Kolkata";
const PAGE_SIZES = [20, 50, 100, 200] as const;

/**
 * `/dashboard/notifications` — every WhatsApp message this organization's bookings produced, newest
 * first, with the failure reason. MANAGER+, scoped by `orgId` from the session (CLAUDE.md,
 * "Multi-tenant isolation"); the platform operator's cross-org view is
 * `GET /api/admin/notifications`, which has no UI.
 *
 * Filtered and paged in Postgres (`loadNotificationList()`), never in the browser — the same reason
 * `/dashboard/orders` gives. A malformed query param narrows nothing.
 *
 * Mobile-first: below `md` each message is a stacked card, because a seven-column table on a phone
 * is a horizontal scroll that hides the one column that matters (the reason). From `md` up it is a
 * table, like the orders list.
 */
export default async function NotificationsPage({ searchParams }: Props) {
  const state = await loadDashboard();
  if (state.kind !== "ready") return null;

  if (!state.canManage) {
    return (
      <NoAccessPanel
        role={ROLE_LABELS[state.session.role]}
        needs="WhatsApp messages are visible to managers and owners."
      />
    );
  }

  const raw = await searchParams;
  const filters = notificationListQuerySchema.parse({
    state: first(raw.state),
    type: first(raw.type),
    eventId: first(raw.eventId),
    page: first(raw.page),
    pageSize: first(raw.pageSize),
  });

  const [{ items, total, page, pageSize }, events] = await Promise.all([
    loadNotificationList({
      orgId: state.session.orgId,
      state: filters.state,
      type: filters.type,
      eventId: filters.eventId,
      page: filters.page,
      pageSize: filters.pageSize,
    }),
    loadEvents(state.session),
  ]);

  const filtered = Boolean(filters.state || filters.type || filters.eventId);
  // Filtered to one event, every row would repeat its title — drop the column and give the
  // width to the reason, which is what this screen is for.
  const showEvent = !filters.eventId;
  const { from, to } = pageRange(page, pageSize, total);

  return (
    <div className="space-y-6">
      <PageHeader
        title="WhatsApp messages"
        description="Ticket confirmations, reminders and event updates sent on WhatsApp, with the reason when one could not be delivered."
      />

      <NotificationFilters events={events.map((e) => ({ id: e.id, title: e.title }))} />

      {items.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No messages match those filters"
            description="Try a different status or event, or clear the filters to see every message."
          />
        ) : (
          <EmptyState
            title="No WhatsApp messages yet"
            description="A message is recorded here for every booking once it is paid — including bookings that did not ask for WhatsApp, so you can see why nothing was sent."
          />
        )
      ) : (
        <>
          <p className="text-sm text-[var(--ink-muted)]" role="status">
            {total > pageSize
              ? `Showing ${from}–${to} of ${total} ${filtered ? "matching " : ""}messages.`
              : `${total} ${total === 1 ? "message" : "messages"}${filtered ? " matching" : ""}.`}
          </p>

          <ul className="space-y-3 md:hidden" aria-label="WhatsApp messages">
            {items.map((m) => (
              <li
                key={m.id}
                className="rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)] p-4 text-sm"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold">{WHATSAPP_TYPE_LABEL[m.type] ?? m.type}</p>
                    <p className="text-[var(--ink-muted)]">{whenOf(m)}</p>
                  </div>
                  <WhatsAppStateBadge state={m.state} />
                </div>
                <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                  <dt className="text-[var(--ink-muted)]">To</dt>
                  <dd className="numeric">{recipient(m)}</dd>
                  <dt className="text-[var(--ink-muted)]">Booking</dt>
                  <dd>
                    <BookingLink m={m} />
                  </dd>
                  {m.eventTitle ? (
                    <>
                      <dt className="text-[var(--ink-muted)]">Event</dt>
                      <dd className="break-words">{m.eventTitle}</dd>
                    </>
                  ) : null}
                  {m.reason ? (
                    <>
                      <dt className="text-[var(--ink-muted)]">Reason</dt>
                      <dd className="break-words">{m.reason}</dd>
                    </>
                  ) : null}
                </dl>
              </li>
            ))}
          </ul>

          <div className="hidden overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)] md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Message</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead>To</TableHead>
                  <TableHead>Booking</TableHead>
                  {showEvent ? <TableHead>Event</TableHead> : null}
                  <TableHead className="text-right">Attempts</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((m) => (
                  <TableRow key={m.id}>
                    <TableCell className="font-medium">{WHATSAPP_TYPE_LABEL[m.type] ?? m.type}</TableCell>
                    <TableCell>
                      <WhatsAppStateBadge state={m.state} />
                    </TableCell>
                    <TableCell className="min-w-[14rem] max-w-[22rem] whitespace-normal break-words text-[var(--ink-muted)]">
                      {m.reason ?? "—"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-[var(--ink-muted)]">{whenOf(m)}</TableCell>
                    <TableCell className="numeric text-sm whitespace-nowrap">{recipient(m)}</TableCell>
                    <TableCell className="font-mono text-sm">
                      <BookingLink m={m} />
                    </TableCell>
                    {showEvent ? (
                      <TableCell className="min-w-[10rem] max-w-[14rem] whitespace-normal">{m.eventTitle ?? "—"}</TableCell>
                    ) : null}
                    <TableCell className="numeric text-right">{m.attempts}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <OrdersPager
            page={page}
            pageSize={pageSize}
            total={total}
            label="Messages"
            pageSizes={PAGE_SIZES}
            defaultPageSize={50}
          />
        </>
      )}
    </div>
  );
}

/** The most recent thing that happened to the message — what an organiser scanning the list wants. */
function whenOf(m: NotificationListItem): string {
  return formatDateTime12(m.readAt ?? m.deliveredAt ?? m.sentAt ?? m.scheduledFor ?? m.createdAt, IST);
}

function recipient(m: NotificationListItem): string {
  return m.recipientRole === "ORGANIZER" ? `${m.toPhone ?? "—"} (you)` : (m.toPhone ?? "—");
}

function BookingLink({ m }: { m: NotificationListItem }) {
  if (!m.orderId) return <>—</>;
  return (
    <Link
      href={`/dashboard/orders/${m.orderId}`}
      className="font-semibold underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
    >
      {m.orderReference ?? "Open"}
    </Link>
  );
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}
