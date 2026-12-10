import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { requireOperator } from "@/lib/operators";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { loadNotificationList, type NotificationListResult } from "@/lib/whatsapp-dashboard";
import { notificationListQuerySchema } from "@/lib/validations";

/**
 * GET /api/admin/notifications — WhatsApp notifications across every organization, for the
 * platform operator's triage. Operator only (`requireOperator`); the /admin console's WhatsApp tab
 * reads it.
 *
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" \
 *     'https://www.eventsforge.app/api/admin/notifications?state=FAILED&orgSlug=some-run-club'
 *
 * Query (all optional; a malformed value narrows nothing): `state` (QUEUED, SENT, DELIVERED, READ,
 * FAILED, NO_CONSENT, OFF, CANCELLED), `type` (TICKET_ISSUED, EVENT_REMINDER_24H, …), `eventId`,
 * `orgSlug`, `page`, `pageSize` (10–200, default 50).
 *
 * **Operator-only, never OWNER** — the same reason the settlement routes give, plus one of its own:
 * this listing crosses tenants, and every organizer-facing read is scoped by `orgId` from the
 * session. Organizers have `/dashboard/notifications` for their own rows.
 *
 * Each item carries the recipient number and the redacted failure reason, never the payload (which
 * holds a ticket's bearer token) or the provider's raw response — `loadNotificationList()` does not
 * select either.
 */
export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  await requireOperator(req);

  if (!(await rateLimitAsync(`admin-notifications:${getClientIp(req)}`, 60, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const sp = req.nextUrl.searchParams;
  const q = notificationListQuerySchema.parse({
    state: sp.get("state") ?? undefined,
    type: sp.get("type") ?? undefined,
    eventId: sp.get("eventId") ?? undefined,
    orgSlug: sp.get("orgSlug") ?? undefined,
    page: sp.get("page") ?? undefined,
    pageSize: sp.get("pageSize") ?? undefined,
  });

  const result = await loadNotificationList({
    orgId: null,
    orgSlug: q.orgSlug,
    state: q.state,
    type: q.type,
    eventId: q.eventId,
    page: q.page,
    pageSize: q.pageSize,
  });
  return apiOk<NotificationListResult>(result);
});
