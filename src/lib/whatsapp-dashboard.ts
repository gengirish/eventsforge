import "server-only";
import type { NotificationStatus, NotificationType, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasWhatsAppConsent } from "@/lib/whatsapp-outbox";
import {
  aggregateBookingWhatsApp,
  badgeStateOf,
  statusesForBadge,
  WHATSAPP_TYPES,
  type BookingWhatsApp,
  type WhatsAppBadgeState,
} from "@/lib/whatsapp-status";

/**
 * What the dashboard reads about WhatsApp notifications. Every query here is scoped by an explicit
 * `orgId` (CLAUDE.md, "Multi-tenant isolation") — except `loadNotificationList({ orgId: null })`,
 * which only `GET /api/admin/notifications` calls, behind `requireAdminSecret()`.
 *
 * **No query here selects `payload` or `providerResponse`.** The payload carries a ticket token in
 * `buttonParamValue` — a bearer credential — and a response body is the provider's, unvetted. The
 * failure reason (`error`) is the only free text that leaves, and it was redacted when written.
 */

/**
 * The booking-confirmed badge for each order: the latest message per ticket, aggregated. Resends
 * write new rows, so "latest per ticket" is what makes a successful resend clear an earlier failure.
 */
export async function loadBookingWhatsApp(
  orgId: string,
  orderIds: readonly string[]
): Promise<Map<string, BookingWhatsApp>> {
  const out = new Map<string, BookingWhatsApp>();
  if (orderIds.length === 0) return out;

  const rows = await prisma.notificationLog.findMany({
    where: { orgId, orderId: { in: [...orderIds] }, channel: "WHATSAPP", type: "TICKET_ISSUED" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { orderId: true, ticketId: true, status: true },
  });

  const latest = new Map<string, Map<string, NotificationStatus>>();
  for (const row of rows) {
    if (!row.orderId || !row.ticketId) continue;
    const perTicket = latest.get(row.orderId) ?? new Map<string, NotificationStatus>();
    if (!perTicket.has(row.ticketId)) perTicket.set(row.ticketId, row.status); // newest first
    latest.set(row.orderId, perTicket);
  }
  for (const [orderId, perTicket] of latest) {
    const badge = aggregateBookingWhatsApp([...perTicket.values()].map(badgeStateOf));
    if (badge) out.set(orderId, badge);
  }
  return out;
}

export type NotificationListItem = {
  id: string;
  createdAt: string;
  type: NotificationType;
  state: WhatsAppBadgeState;
  recipientRole: "ATTENDEE" | "ORGANIZER";
  toPhone: string | null;
  attempts: number;
  /** The failure or skip reason, already redacted when written. */
  reason: string | null;
  scheduledFor: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  orderId: string | null;
  orderReference: string | null;
  eventId: string | null;
  eventTitle: string | null;
  /** Present only on the cross-org admin listing. */
  orgSlug?: string;
};

export type NotificationListFilter = {
  /** `null` only for the platform operator's cross-org listing. */
  orgId: string | null;
  orgSlug?: string;
  state?: WhatsAppBadgeState;
  type?: NotificationType;
  eventId?: string;
  /** One booking's messages — the order page's history. */
  orderId?: string;
  page?: number;
  pageSize?: number;
};

export type NotificationListResult = {
  items: NotificationListItem[];
  total: number;
  page: number;
  pageSize: number;
};

export const NOTIFICATION_PAGE_SIZE = 50;

/**
 * WhatsApp notifications, newest first, filtered and paged in Postgres — never filtered in the
 * browser, for the reason `loadOrders()` gives: filtering one page client-side reports "nothing
 * here" for a row on page 3. Fan-out jobs (`toPhone` null) are internal bookkeeping and excluded.
 */
export async function loadNotificationList(filter: NotificationListFilter): Promise<NotificationListResult> {
  const where: Prisma.NotificationLogWhereInput = {
    channel: "WHATSAPP",
    type: { in: WHATSAPP_TYPES },
    toPhone: { not: null },
    ...(filter.orgId ? { orgId: filter.orgId } : {}),
    ...(filter.orgId === null && filter.orgSlug ? { org: { slug: filter.orgSlug } } : {}),
    ...(filter.state ? { status: { in: statusesForBadge(filter.state) } } : {}),
    ...(filter.type ? { type: filter.type } : {}),
    ...(filter.eventId ? { eventId: filter.eventId } : {}),
    ...(filter.orderId ? { orderId: filter.orderId } : {}),
  };

  const total = await prisma.notificationLog.count({ where });
  const pageSize = Math.min(Math.max(filter.pageSize ?? NOTIFICATION_PAGE_SIZE, 1), 200);
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(Math.floor(filter.page ?? 1), 1), lastPage);

  const rows = await prisma.notificationLog.findMany({
    where,
    // `id` breaks ties so paging is a total order — the same rule as `loadOrders()`.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: pageSize,
    skip: (page - 1) * pageSize,
    select: {
      id: true,
      createdAt: true,
      type: true,
      status: true,
      recipientRole: true,
      toPhone: true,
      attempts: true,
      error: true,
      scheduledFor: true,
      sentAt: true,
      deliveredAt: true,
      readAt: true,
      orderId: true,
      eventId: true,
      event: { select: { title: true } },
      org: filter.orgId === null ? { select: { slug: true } } : false,
    },
  });

  // Order references in one query rather than a relation NotificationLog does not declare.
  const orderIds = [...new Set(rows.map((r) => r.orderId).filter((id): id is string => !!id))];
  const references = new Map(
    (
      await prisma.order.findMany({
        where: { id: { in: orderIds }, ...(filter.orgId ? { orgId: filter.orgId } : {}) },
        select: { id: true, reference: true },
      })
    ).map((o) => [o.id, o.reference])
  );

  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    total,
    page,
    pageSize,
    items: rows.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      type: r.type,
      state: badgeStateOf(r.status),
      recipientRole: r.recipientRole,
      toPhone: r.toPhone,
      attempts: r.attempts,
      reason: r.error,
      scheduledFor: iso(r.scheduledFor),
      sentAt: iso(r.sentAt),
      deliveredAt: iso(r.deliveredAt),
      readAt: iso(r.readAt),
      orderId: r.orderId,
      orderReference: r.orderId ? references.get(r.orderId) ?? null : null,
      eventId: r.eventId,
      eventTitle: r.event?.title ?? null,
      ...(filter.orgId === null && "org" in r && r.org ? { orgSlug: (r.org as { slug: string }).slug } : {}),
    })),
  };
}

export type OrganiserWhatsAppStatus = {
  /** `Organization.notificationPhone`, E.164, or null when none is set. */
  phone: string | null;
  /**
   * True when that number replied STOP and has not opted in since — new-booking alerts to it are
   * recorded as "No consent" and not sent. The dispatcher re-checks this at send time.
   */
  paused: boolean;
  pausedAt: string | null;
};

/**
 * The organiser alert number and whether it is paused by a STOP — for the Settings page, so an
 * owner whose alerts went quiet is told why. Same rule as the outbox's `organiserOptedOut()`.
 */
export async function loadOrganiserWhatsAppStatus(orgId: string): Promise<OrganiserWhatsAppStatus> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { notificationPhone: true } });
  const phone = org?.notificationPhone ?? null;
  if (!phone) return { phone: null, paused: false, pausedAt: null };
  const pref = await prisma.notificationPreference.findUnique({
    where: { phone },
    select: { whatsappOptIn: true, whatsappOptInAt: true, whatsappOptOutAt: true },
  });
  const paused = !!pref?.whatsappOptOutAt && !hasWhatsAppConsent(pref);
  return { phone, paused, pausedAt: paused && pref?.whatsappOptOutAt ? pref.whatsappOptOutAt.toISOString() : null };
}
