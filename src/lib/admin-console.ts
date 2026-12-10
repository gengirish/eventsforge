import { Prisma, type OrgPlan, type SettlementStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { loadOperatorActions, type OperatorActionDto } from "@/lib/operator-log";
import {
  PLAN_LIMIT_KEYS,
  loadOrgPlanOverrides,
  loadPlanUsage,
  parsePlanOverrides,
  type OrgPlanOverridesView,
  type PlanLimitKey,
  type PlanUsage,
} from "@/lib/plans";
import { getPlatformFee, resolveGatewayFee, type FeeRate, type GatewayFee } from "@/lib/platform-fees";
import { SETTLEMENT_HOLD_HOURS } from "@/lib/settlements";
import { loadWhatsAppSwitchView, type WhatsAppSwitchView } from "@/lib/whatsapp-switch";
import type { AdminOrgListQuery } from "@/lib/validations";

/**
 * What the /admin operator console reads. Cross-tenant by design — the one place in the codebase
 * that lists every organization — so every function here is reachable only from a route that has
 * already called `requireOperator()`. Nothing here writes; the writes stay in `plans.ts`,
 * `platform-fees.ts` and `settlements.ts`, which log them.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Organizations
// ─────────────────────────────────────────────────────────────────────────────

export type AdminOrgRow = {
  id: string;
  slug: string;
  name: string;
  plan: OrgPlan;
  createdAt: string;
  ownerEmail: string | null;
  /** PUBLISHED and not yet ended — the count the live-event cap reads. */
  liveEvents: number;
  /** Limits this org overrides. Empty when it follows its plan. */
  overriddenLimits: PlanLimitKey[];
  /** Its own fee pair, or null when it follows the platform rate. */
  feeOverride: FeeRate | null;
};

export type AdminOrgTotals = {
  orgs: number;
  byPlan: Record<OrgPlan, number>;
  customLimits: number;
  feeOverrides: number;
};

export type AdminOrgList = {
  items: AdminOrgRow[];
  total: number;
  page: number;
  pageSize: number;
  totals: AdminOrgTotals;
};

function orgListWhere(query: AdminOrgListQuery): Prisma.OrganizationWhereInput {
  const and: Prisma.OrganizationWhereInput[] = [];
  if (query.q) {
    and.push({
      OR: [
        { name: { contains: query.q, mode: "insensitive" } },
        { slug: { contains: query.q.toLowerCase() } },
        { admins: { some: { email: { contains: query.q, mode: "insensitive" } } } },
      ],
    });
  }
  if (query.plan) and.push({ plan: query.plan });
  const limits: Prisma.OrganizationWhereInput = { planOverrides: { not: Prisma.DbNull } };
  const fee: Prisma.OrganizationWhereInput = { platformFeeBps: { not: null } };
  if (query.custom === "limits") and.push(limits);
  if (query.custom === "fee") and.push(fee);
  if (query.custom === "any") and.push({ OR: [limits, fee] });
  return and.length > 0 ? { AND: and } : {};
}

async function orgTotals(): Promise<AdminOrgTotals> {
  const [byPlanRows, customLimits, feeOverrides] = await Promise.all([
    prisma.organization.groupBy({ by: ["plan"], _count: { _all: true } }),
    prisma.organization.count({ where: { planOverrides: { not: Prisma.DbNull } } }),
    prisma.organization.count({ where: { platformFeeBps: { not: null } } }),
  ]);
  const byPlan: Record<OrgPlan, number> = { FREE: 0, PARTNER: 0, PRO: 0 };
  for (const r of byPlanRows) byPlan[r.plan] = r._count._all;
  return { orgs: byPlan.FREE + byPlan.PARTNER + byPlan.PRO, byPlan, customLimits, feeOverrides };
}

/**
 * One page of organizations, newest first, filtered and paged in Postgres. `page` is clamped
 * against the real count, as `loadOrders()` does, so a stale `?page=9` shows the last page rather
 * than an empty table under a non-zero total.
 */
export async function listOrgsForOperator(query: AdminOrgListQuery, now = new Date()): Promise<AdminOrgList> {
  const where = orgListWhere(query);
  const [total, totals] = await Promise.all([prisma.organization.count({ where }), orgTotals()]);
  const pages = Math.max(1, Math.ceil(total / query.pageSize));
  const page = Math.min(query.page, pages);

  const rows = await prisma.organization.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * query.pageSize,
    take: query.pageSize,
    select: {
      id: true,
      slug: true,
      name: true,
      plan: true,
      createdAt: true,
      planOverrides: true,
      platformFeeBps: true,
      platformFeeFlatPaise: true,
      admins: { where: { role: "OWNER" }, orderBy: { createdAt: "asc" }, take: 1, select: { email: true } },
    },
  });

  const live =
    rows.length === 0
      ? []
      : await prisma.event.groupBy({
          by: ["orgId"],
          where: { orgId: { in: rows.map((r) => r.id) }, status: "PUBLISHED", endsAt: { gt: now } },
          _count: { _all: true },
        });
  const liveByOrg = new Map(live.map((l) => [l.orgId, l._count._all]));

  return {
    items: rows.map((r) => {
      const overrides = parsePlanOverrides(r.planOverrides);
      return {
        id: r.id,
        slug: r.slug,
        name: r.name,
        plan: r.plan,
        createdAt: r.createdAt.toISOString(),
        ownerEmail: r.admins[0]?.email ?? null,
        liveEvents: liveByOrg.get(r.id) ?? 0,
        overriddenLimits: PLAN_LIMIT_KEYS.filter((k) => k in overrides),
        feeOverride:
          r.platformFeeBps !== null && r.platformFeeFlatPaise !== null
            ? { bps: r.platformFeeBps, flatPaise: r.platformFeeFlatPaise }
            : null,
      };
    }),
    total,
    page,
    pageSize: query.pageSize,
    totals,
  };
}

export type AdminOrgDetail = {
  org: {
    id: string;
    slug: string;
    name: string;
    plan: OrgPlan;
    planUpdatedAt: string | null;
    createdAt: string;
    owner: { email: string; name: string | null } | null;
    eventCount: number;
    paidOrderCount: number;
  };
  usage: Omit<PlanUsage, "limits">;
  limits: OrgPlanOverridesView;
  fee: GatewayFee & { platform: FeeRate; override: FeeRate | null };
  /** Every WhatsApp gate for the org. The operator writes only `orgBlocked` (and the platform). */
  whatsapp: WhatsAppSwitchView;
  history: OperatorActionDto[];
};

/** Everything the org panel shows, in one round trip from the browser. `null` for an unknown id. */
export async function loadOrgForOperator(orgId: string): Promise<AdminOrgDetail | null> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      slug: true,
      name: true,
      plan: true,
      planUpdatedAt: true,
      createdAt: true,
      platformFeeBps: true,
      platformFeeFlatPaise: true,
      whatsappEnabled: true,
      whatsappBlocked: true,
      admins: { where: { role: "OWNER" }, orderBy: { createdAt: "asc" }, take: 1, select: { email: true, name: true } },
      _count: { select: { events: true } },
    },
  });
  if (!org) return null;

  const [usage, limits, platform, paidOrderCount, history, whatsapp] = await Promise.all([
    loadPlanUsage(orgId),
    loadOrgPlanOverrides(orgId),
    getPlatformFee(),
    prisma.order.count({ where: { orgId, status: "PAID" } }),
    loadOperatorActions({ orgId, take: 20 }),
    loadWhatsAppSwitchView(org),
  ]);
  if (!limits) return null;

  // `limits` (the overrides view) carries the effective limits too; the usage's copy is dropped so
  // the panel has one source for them.
  const { limits: _effective, ...usageRest } = usage;
  void _effective;
  const override =
    org.platformFeeBps !== null && org.platformFeeFlatPaise !== null
      ? { bps: org.platformFeeBps, flatPaise: org.platformFeeFlatPaise }
      : null;

  return {
    org: {
      id: org.id,
      slug: org.slug,
      name: org.name,
      plan: org.plan,
      planUpdatedAt: org.planUpdatedAt?.toISOString() ?? null,
      createdAt: org.createdAt.toISOString(),
      owner: org.admins[0] ? { email: org.admins[0].email, name: org.admins[0].name } : null,
      eventCount: org._count.events,
      paidOrderCount,
    },
    usage: usageRest,
    limits,
    fee: {
      ...resolveGatewayFee(org, platform),
      platform: { bps: platform.bps, flatPaise: platform.flatPaise },
      override,
    },
    whatsapp,
    history: history.items,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Settlements
// ─────────────────────────────────────────────────────────────────────────────

/**
 * An event with paid gateway orders no batch has claimed. `pastHold` counts those paid more than
 * `SETTLEMENT_HOLD_HOURS` ago — an upper bound on what a cut would claim, not a promise: the cut
 * also skips orders whose Razorpay fee has not been reported and orders with a refund in flight,
 * and may claim carried-forward refunds this count does not see. The cut's own answer is the truth.
 */
export type SettlementCandidate = {
  eventId: string;
  eventTitle: string;
  orgId: string;
  orgSlug: string;
  orgName: string;
  unsettledOrders: number;
  pastHold: number;
  oldestPaidAt: string | null;
};

export type AdminSettlementRow = {
  id: string;
  reference: string;
  status: SettlementStatus;
  orgId: string;
  orgSlug: string;
  orgName: string;
  eventId: string;
  eventTitle: string;
  grossPaise: number;
  platformFeePaise: number;
  feeGstPaise: number;
  gatewayFeePaise: number;
  refundedPaise: number;
  netPaise: number;
  orderCount: number;
  utrReference: string | null;
  notes: string | null;
  settledAt: string | null;
  createdAt: string;
};

export type SettlementQueue = {
  holdHours: number;
  candidates: SettlementCandidate[];
  pending: AdminSettlementRow[];
  recent: AdminSettlementRow[];
};

const SETTLEMENT_SELECT = {
  id: true,
  reference: true,
  status: true,
  orgId: true,
  eventId: true,
  grossPaise: true,
  platformFeePaise: true,
  feeGstPaise: true,
  gatewayFeePaise: true,
  refundedPaise: true,
  netPaise: true,
  utrReference: true,
  notes: true,
  settledAt: true,
  createdAt: true,
  org: { select: { slug: true, name: true } },
  event: { select: { title: true } },
  _count: { select: { orders: true } },
} satisfies Prisma.SettlementSelect;

type SettlementRow = Prisma.SettlementGetPayload<{ select: typeof SETTLEMENT_SELECT }>;

function toSettlementRow(s: SettlementRow): AdminSettlementRow {
  return {
    id: s.id,
    reference: s.reference,
    status: s.status,
    orgId: s.orgId,
    orgSlug: s.org.slug,
    orgName: s.org.name,
    eventId: s.eventId,
    eventTitle: s.event.title,
    grossPaise: s.grossPaise,
    platformFeePaise: s.platformFeePaise,
    feeGstPaise: s.feeGstPaise,
    gatewayFeePaise: s.gatewayFeePaise,
    refundedPaise: s.refundedPaise,
    netPaise: s.netPaise,
    orderCount: s._count.orders,
    utrReference: s.utrReference,
    notes: s.notes,
    settledAt: s.settledAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(),
  };
}

type CandidateRow = {
  eventId: string;
  eventTitle: string;
  orgId: string;
  orgSlug: string;
  orgName: string;
  unsettledOrders: number;
  pastHold: number;
  oldestPaidAt: Date | null;
};

export async function loadSettlementQueue(now = new Date()): Promise<SettlementQueue> {
  const cutoff = new Date(now.getTime() - SETTLEMENT_HOLD_HOURS * 60 * 60 * 1000);
  const [candidates, pending, recent] = await Promise.all([
    // The same three conjuncts the cut's step 3 starts from (`status`, rail, `settlementId IS
    // NULL`), so an event the cut could never touch is never offered.
    prisma.$queryRaw<CandidateRow[]>(Prisma.sql`
      SELECT o."eventId", e."title" AS "eventTitle", org."id" AS "orgId", org."slug" AS "orgSlug",
             org."name" AS "orgName",
             count(*)::int AS "unsettledOrders",
             (count(*) FILTER (WHERE o."paidAt" < ${cutoff}))::int AS "pastHold",
             min(o."paidAt") AS "oldestPaidAt"
      FROM "Order" o
      JOIN "Event" e ON e."id" = o."eventId"
      JOIN "Organization" org ON org."id" = o."orgId"
      WHERE o."status" = 'PAID'
        AND o."paymentModeSnapshot" = 'GATEWAY'
        AND o."settlementId" IS NULL
      GROUP BY o."eventId", e."title", org."id", org."slug", org."name"
      ORDER BY "pastHold" DESC, "oldestPaidAt" ASC
      LIMIT 200
    `),
    prisma.settlement.findMany({
      where: { status: "PENDING" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 200,
      select: SETTLEMENT_SELECT,
    }),
    prisma.settlement.findMany({
      where: { status: "SETTLED" },
      orderBy: [{ settledAt: "desc" }, { id: "desc" }],
      take: 30,
      select: SETTLEMENT_SELECT,
    }),
  ]);

  return {
    holdHours: SETTLEMENT_HOLD_HOURS,
    candidates: candidates.map((c) => ({ ...c, oldestPaidAt: c.oldestPaidAt?.toISOString() ?? null })),
    pending: pending.map(toSettlementRow),
    recent: recent.map(toSettlementRow),
  };
}

/** The org a set of batches belongs to, for the log. Null when they span orgs or do not exist. */
export async function settlementsOrg(ids: readonly string[]): Promise<{ id: string; slug: string } | null> {
  const rows = await prisma.settlement.findMany({
    where: { id: { in: [...ids] } },
    select: { org: { select: { id: true, slug: true } } },
  });
  const orgs = new Map(rows.map((r) => [r.org.id, r.org]));
  return orgs.size === 1 ? [...orgs.values()][0] : null;
}
