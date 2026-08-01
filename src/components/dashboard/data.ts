import { cache } from "react";
import { getClerkUserId, getSession, hasRole, type Session } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  toEventDto,
  toEventListItemDto,
  toOrgDto,
  type EventDto,
  type EventListItemDto,
  type OrgDto,
} from "@/app/api/_dto";

/**
 * Server-side reads for the dashboard.
 *
 * These are Server Components talking to Prisma directly, not `fetch()` calls against our own
 * API. Two reasons:
 *
 *   1. Fetching our own route over HTTP from a server component means reconstructing the
 *      caller's identity — the Clerk cookie in production, the `x-e2e-clerk-*` headers under
 *      `E2E_BYPASS_CLERK=1` — and getting that wrong fails open or fails confusingly.
 *      `getSession()` already has the answer in-process.
 *   2. `ef-api`'s handoff says exactly this: server components call `getSession()` directly.
 *
 * Writes are the opposite: they all go over HTTP to `src/app/api/**` so `requireRole()` stays
 * the single authorization choke point. Nothing in this file mutates.
 *
 * Every query carries an explicit `orgId: session.orgId` (CLAUDE.md "Multi-tenant isolation").
 * There is no code path here where an org id comes from a URL or a form.
 */

/**
 * The three auth states the dashboard has to tell apart, mirroring what the API returns:
 *
 *   signed-out       → API 401 "Sign in to continue"                    → redirect to /sign-in
 *   needs-bootstrap  → API 403 "No organization is linked to this…"     → org-creation form
 *   ready + !canManage → API 403 "You do not have access to this action" → no-access panel
 *
 * `canManage` is MANAGER+, matching `requireRole("MANAGER")` on /api/events. Hiding UI from a
 * SCANNER is a courtesy; the API is what actually refuses them.
 */
export type DashboardState =
  | { kind: "signed-out" }
  | { kind: "needs-bootstrap" }
  | { kind: "ready"; session: Session; org: OrgDto; canManage: boolean };

/**
 * `cache()` dedupes this across the layout and the page in one render pass — both need the
 * session and the org, and without it every dashboard route would run the pair of queries
 * twice.
 */
export const loadDashboard = cache(async (): Promise<DashboardState> => {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) return { kind: "signed-out" };

  const session = await getSession();
  if (!session) return { kind: "needs-bootstrap" };

  const org = await prisma.organization.findUnique({ where: { id: session.orgId } });
  if (!org) {
    // An Admin row whose organization is gone. Cascade delete makes this unreachable, but
    // treating it as "start over" beats rendering a console with no tenant behind it.
    return { kind: "needs-bootstrap" };
  }

  return {
    kind: "ready",
    session,
    // `finance` is present only for OWNER — the same allowlist GET /api/org applies. The nav
    // reads `org.finance !== null` rather than comparing a role string it assembled itself.
    org: toOrgDto(org, session.role === "OWNER"),
    canManage: hasRole(session.role, "MANAGER"),
  };
});

export async function loadEvents(session: Session): Promise<EventListItemDto[]> {
  const events = await prisma.event.findMany({
    where: { orgId: session.orgId },
    orderBy: [{ startsAt: "desc" }],
    take: 100,
    include: { _count: { select: { ticketTypes: true } } },
  });
  return events.map(toEventListItemDto);
}

export async function loadEvent(
  session: Session,
  eventId: string
): Promise<EventDto | null> {
  const event = await prisma.event.findFirst({
    // An id belonging to another organization simply does not match, so the page 404s rather
    // than confirming the record exists — same posture as GET /api/events/[id].
    where: { id: eventId, orgId: session.orgId },
    include: { ticketTypes: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] } },
  });
  return event ? toEventDto(event) : null;
}

/** Seats sold across a event's tiers, for the list view. */
export async function loadSeatCounts(
  session: Session
): Promise<Map<string, { sold: number; total: number }>> {
  const rows = await prisma.ticketType.groupBy({
    by: ["eventId"],
    where: { event: { orgId: session.orgId }, archivedAt: null },
    _sum: { quantitySold: true, quantityTotal: true },
  });
  return new Map(
    rows.map((r) => [
      r.eventId,
      { sold: r._sum.quantitySold ?? 0, total: r._sum.quantityTotal ?? 0 },
    ])
  );
}
