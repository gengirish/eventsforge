import { Prisma, type OrgPlan, type PaymentMode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { recordOperatorAction, type OperatorAudit } from "@/lib/operator-log";
import {
  PLAN_LIMITS,
  PLAN_LIMIT_KEYS,
  committedSeats,
  fieldTypeRefusal,
  liveEventRefusal,
  paymentModeRefusal,
  parsePlanOverrides,
  resolveOrgLimits,
  seatRefusal,
  type OrgLimits,
  type PlanLimitKey,
  type PlanLimits,
  type PlanOverrides,
  type PlanRefusal,
  type SeatTier,
} from "@/lib/plan-limits";

/**
 * Organization plans — the database half. The limits, the rules and the reasoning live in
 * `src/lib/plan-limits.ts` (read its header first: limits are checked where an organizer
 * configures, never at checkout). Everything here reads, decides, and writes nothing — except
 * `setOrgPlan()` and `setOrgPlanOverrides()`, the operator's writes.
 */

export * from "@/lib/plan-limits";

// ─────────────────────────────────────────────────────────────────────────────
// Database-backed checks. Each reads, decides, and writes nothing.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The org's effective limits — its plan with its operator-set overrides applied
 * (`resolveOrgLimits()`). Every check below starts here; there is deliberately no loader that
 * returns the bare plan, because a check reading only the plan silently ignores an override.
 */
export async function loadOrgLimits(orgId: string): Promise<OrgLimits> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { plan: true, planOverrides: true },
  });
  // A missing org is the caller's 404 to report; FREE with no overrides is the safe answer
  // meanwhile, because a plan check must never be the thing that widens access.
  return resolveOrgLimits(org?.plan ?? "FREE", org?.planOverrides ?? null);
}

/** Events that are PUBLISHED and have not ended — what "live" means for the cap. */
function liveEventWhere(orgId: string, now: Date, excludeEventId?: string) {
  return {
    orgId,
    status: "PUBLISHED" as const,
    endsAt: { gt: now },
    ...(excludeEventId ? { id: { not: excludeEventId } } : {}),
  };
}

async function eventSeatTiers(eventId: string): Promise<SeatTier[]> {
  return prisma.ticketType.findMany({
    where: { eventId },
    select: { quantityTotal: true, quantitySold: true, archivedAt: true },
  });
}

/**
 * Publishing an event (moving it to PUBLISHED from anything else). Checks every limit at once,
 * because publish is the one moment an event drafted under another plan — or duplicated from
 * one — becomes something buyers can reach.
 *
 * `endsAt` is the window the event will have after the PATCH: an event that has already ended
 * does not take a live slot, so it is not counted against itself or refused on its own account.
 */
export async function checkPublish(input: {
  orgId: string;
  eventId: string;
  paymentMode: PaymentMode;
  endsAt: Date;
  now?: Date;
}): Promise<PlanRefusal | null> {
  const limits = await loadOrgLimits(input.orgId);
  const now = input.now ?? new Date();

  if (limits.maxLiveEvents !== null && input.endsAt > now) {
    const others = await prisma.event.count({ where: liveEventWhere(input.orgId, now, input.eventId) });
    const refusal = liveEventRefusal(limits, others);
    if (refusal) return refusal;
  }

  if (limits.maxSeatsPerEvent !== null) {
    const seats = committedSeats(await eventSeatTiers(input.eventId));
    // Publishing never changes the seat count, so "before" is 0: an over-cap event is refused
    // here even though a tier edit on it would be tolerated. A DRAFT is not yet selling, so
    // nothing live is disturbed by asking the organizer to size it to the plan first.
    const refusal = seatRefusal(limits, 0, seats);
    if (refusal) return refusal;
  }

  if (!limits.fileQuestions) {
    const fileFields = await prisma.registrationField.count({
      where: { eventId: input.eventId, type: "FILE", archivedAt: null },
    });
    if (fileFields > 0) return fieldTypeRefusal(limits, "FILE");
  }

  return paymentModeRefusal(limits, input.paymentMode);
}

/**
 * A tier create or edit that may change the event's committed seats. `tierId` names the one
 * tier being written (`null` for a new tier); `next` is that tier as it
 * will be after the write.
 */
export async function checkTierSeats(input: {
  orgId: string;
  eventId: string;
  tierId: string | null;
  next: { quantityTotal: number; archived: boolean };
}): Promise<PlanRefusal | null> {
  const limits = await loadOrgLimits(input.orgId);
  if (limits.maxSeatsPerEvent === null) return null;

  const tiers = await prisma.ticketType.findMany({
    where: { eventId: input.eventId },
    select: { id: true, quantityTotal: true, quantitySold: true, archivedAt: true },
  });
  const before = committedSeats(tiers);

  const afterTiers: SeatTier[] = tiers.filter((t) => t.id !== input.tierId);
  const existing = input.tierId ? tiers.find((t) => t.id === input.tierId) : undefined;
  afterTiers.push({
    quantityTotal: input.next.quantityTotal,
    quantitySold: existing?.quantitySold ?? 0,
    archivedAt: input.next.archived ? (existing?.archivedAt ?? new Date()) : null,
  });

  return seatRefusal(limits, before, committedSeats(afterTiers));
}

/** A live event above the plan's seat cap — sized before the cap existed, still selling. */
export type GrandfatheredEvent = { id: string; title: string; seats: number };

/** What `/dashboard/billing` shows: the plan, its limits, and how much of each is used. */
export type PlanUsage = {
  plan: OrgPlan;
  /** Effective: the plan with this org's overrides applied. `limits.overridden` names which. */
  limits: OrgLimits;
  /**
   * PUBLISHED and not yet ended — the only events the live-event cap counts. Billing used to
   * label this "Published events at a time", which read as a contradiction next to an events list
   * showing five PUBLISHED events whose dates had passed (QA D3). The count was right; the label
   * did not say what it counted. `endedPublishedEvents` is the other half of that picture.
   */
  liveEvents: number;
  /** PUBLISHED events whose `endsAt` has passed. Shown so the two numbers add up on screen. */
  endedPublishedEvents: number;
  /** The largest committed-seat count among the org's live events, for the seats row. */
  largestLiveEventSeats: number;
  /**
   * Live events above `maxSeatsPerEvent`, largest first. The cap is checked where an organizer
   * configures, never at checkout (see `plan-limits.ts`), so an event sized before the org landed
   * on FREE keeps selling. Billing says so by name rather than showing "Up to 100" beside an
   * event that has 1,000,000 — the grandfathering is a decision, so it is stated, not implied.
   * Empty on an unlimited plan.
   */
  grandfatheredEvents: GrandfatheredEvent[];
};

export async function loadPlanUsage(orgId: string, now = new Date()): Promise<PlanUsage> {
  const limits = await loadOrgLimits(orgId);
  const [live, endedPublishedEvents] = await Promise.all([
    prisma.event.findMany({
      where: liveEventWhere(orgId, now),
      select: {
        id: true,
        title: true,
        ticketTypes: { select: { quantityTotal: true, quantitySold: true, archivedAt: true } },
      },
    }),
    prisma.event.count({ where: { orgId, status: "PUBLISHED", endsAt: { lte: now } } }),
  ]);
  const seats = live.map((e) => ({ id: e.id, title: e.title, seats: committedSeats(e.ticketTypes) }));
  const cap = limits.maxSeatsPerEvent;
  return {
    plan: limits.plan,
    limits,
    liveEvents: live.length,
    endedPublishedEvents,
    largestLiveEventSeats: seats.reduce((m, e) => Math.max(m, e.seats), 0),
    grandfatheredEvents:
      cap === null
        ? []
        : seats.filter((e) => e.seats > cap).sort((a, b) => b.seats - a.seats || a.id.localeCompare(b.id)),
  };
}

/**
 * The operator's write. Records when, so `planUpdatedAt` can answer "since when has this org
 * been on PRO", and logs who and why in the same transaction. Changing to the same plan is a
 * no-op that still answers the current state, and logs nothing.
 */
export async function setOrgPlan(
  orgId: string,
  plan: OrgPlan,
  audit: OperatorAudit
): Promise<{ orgId: string; slug: string; plan: OrgPlan; previous: OrgPlan } | null> {
  const current = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, slug: true, plan: true },
  });
  if (!current) return null;
  if (current.plan !== plan) {
    await prisma.$transaction(async (tx) => {
      await tx.organization.update({
        where: { id: orgId },
        data: { plan, planUpdatedAt: new Date() },
      });
      await recordOperatorAction(tx, audit, {
        kind: "PLAN_SET",
        org: { id: current.id, slug: current.slug },
        before: { plan: current.plan },
        after: { plan },
      });
    });
  }
  return { orgId: current.id, slug: current.slug, plan, previous: current.plan };
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-organization overrides — the operator's read and write
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One key of an override change: a value sets it (`null` = unlimited on a numeric limit), the
 * string `"inherit"` removes it so the plan applies again. A key absent from the change is left
 * as it is, so the operator can adjust one limit without restating the others.
 */
export type PlanOverridePatch = {
  [K in PlanLimitKey]?: PlanLimits[K] | "inherit";
};

export type OrgPlanOverridesView = {
  orgId: string;
  slug: string;
  plan: OrgPlan;
  /** The plan's own limits, before any override — what the org would get with none. */
  planLimits: PlanLimits;
  /** Only the keys that are overridden. `{}` when the org simply follows its plan. */
  overrides: PlanOverrides;
  /** What every check enforces and every dashboard surface shows. */
  effective: OrgLimits;
  overridesUpdatedAt: string | null;
};

const OVERRIDE_SELECT = {
  id: true,
  slug: true,
  plan: true,
  planOverrides: true,
  planOverridesUpdatedAt: true,
} as const;

type OverrideRow = {
  id: string;
  slug: string;
  plan: OrgPlan;
  planOverrides: Prisma.JsonValue | null;
  planOverridesUpdatedAt: Date | null;
};

function toOverridesView(org: OverrideRow): OrgPlanOverridesView {
  return {
    orgId: org.id,
    slug: org.slug,
    plan: org.plan,
    planLimits: { ...PLAN_LIMITS[org.plan] },
    overrides: parsePlanOverrides(org.planOverrides),
    effective: resolveOrgLimits(org.plan, org.planOverrides),
    overridesUpdatedAt: org.planOverridesUpdatedAt?.toISOString() ?? null,
  };
}

export async function loadOrgPlanOverrides(orgId: string): Promise<OrgPlanOverridesView | null> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: OVERRIDE_SELECT });
  return org ? toOverridesView(org) : null;
}

/** `next` with its keys in `PLAN_LIMIT_KEYS` order, so two maps compare by content. */
function canonical(o: PlanOverrides): string {
  const out: Record<string, unknown> = {};
  for (const k of PLAN_LIMIT_KEYS) if (k in o) out[k] = o[k];
  return JSON.stringify(out);
}

/**
 * The operator's write. `patch` is merged onto what is stored (see `PlanOverridePatch`);
 * `clearAll` drops every override. An empty map is stored as SQL NULL rather than `{}`, so "no
 * overrides" has one representation.
 *
 * Like a plan change, **an override applies to the next configure, never to a live page**: a
 * tightened limit unpublishes nothing and refuses no buyer (see `plan-limits.ts`).
 *
 * A read-then-write: two operators patching the same org at once can lose one patch. Accepted —
 * this is a hand-driven admin call, and the response states exactly what was stored.
 */
export async function setOrgPlanOverrides(
  orgId: string,
  change: { clearAll: true } | { patch: PlanOverridePatch },
  audit: OperatorAudit
): Promise<{ view: OrgPlanOverridesView; changed: boolean } | null> {
  const current = await prisma.organization.findUnique({ where: { id: orgId }, select: OVERRIDE_SELECT });
  if (!current) return null;

  const before = parsePlanOverrides(current.planOverrides);
  const next: Record<string, unknown> = "clearAll" in change ? {} : { ...before };
  if ("patch" in change) {
    for (const key of PLAN_LIMIT_KEYS) {
      if (!(key in change.patch)) continue;
      const value = change.patch[key];
      if (value === "inherit") delete next[key];
      else next[key] = value;
    }
  }

  // A stored value that does not parse reads as `{}`. Writing over it is a repair even when the
  // parsed maps compare equal, so it is never treated as a no-op.
  const unreadable = current.planOverrides !== null && Object.keys(before).length === 0;
  if (!unreadable && canonical(before) === canonical(next as PlanOverrides)) {
    return { view: toOverridesView(current), changed: false };
  }

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.organization.update({
      where: { id: orgId },
      data: {
        planOverrides: Object.keys(next).length === 0 ? Prisma.DbNull : (next as Prisma.InputJsonObject),
        planOverridesUpdatedAt: new Date(),
      },
      select: OVERRIDE_SELECT,
    });
    // `before` is the stored value as it was, unreadable or not, so a repair is visible in the log.
    await recordOperatorAction(tx, audit, {
      kind: "LIMITS_SET",
      org: { id: current.id, slug: current.slug },
      before: (current.planOverrides ?? {}) as Prisma.InputJsonValue,
      after: next as Prisma.InputJsonObject,
    });
    return row;
  });
  return { view: toOverridesView(updated), changed: true };
}

/** Every org that currently overrides its plan, by slug — the operator's audit view. */
export async function listOrgPlanOverrides(limit = 500): Promise<OrgPlanOverridesView[]> {
  const rows = await prisma.organization.findMany({
    where: { planOverrides: { not: Prisma.DbNull } },
    select: OVERRIDE_SELECT,
    orderBy: { slug: "asc" },
    take: limit,
  });
  return rows.map(toOverridesView);
}
