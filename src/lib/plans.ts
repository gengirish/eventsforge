import type { OrgPlan, PaymentMode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  PLAN_LIMITS,
  committedSeats,
  fieldTypeRefusal,
  liveEventRefusal,
  paymentModeRefusal,
  seatRefusal,
  type PlanLimits,
  type PlanRefusal,
  type SeatTier,
} from "@/lib/plan-limits";

/**
 * Organization plans — the database half. The limits, the rules and the reasoning live in
 * `src/lib/plan-limits.ts` (read its header first: limits are checked where an organizer
 * configures, never at checkout). Everything here reads, decides, and writes nothing — except
 * `setOrgPlan()`, the operator's write.
 */

export * from "@/lib/plan-limits";

// ─────────────────────────────────────────────────────────────────────────────
// Database-backed checks. Each reads, decides, and writes nothing.
// ─────────────────────────────────────────────────────────────────────────────

export async function loadOrgPlan(orgId: string): Promise<OrgPlan> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { plan: true },
  });
  // A missing org is the caller's 404 to report; FREE is the safe answer meanwhile, because a
  // plan check must never be the thing that widens access.
  return org?.plan ?? "FREE";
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
  const plan = await loadOrgPlan(input.orgId);
  const limits = PLAN_LIMITS[plan];
  const now = input.now ?? new Date();

  if (limits.maxLiveEvents !== null && input.endsAt > now) {
    const others = await prisma.event.count({ where: liveEventWhere(input.orgId, now, input.eventId) });
    const refusal = liveEventRefusal(plan, others);
    if (refusal) return refusal;
  }

  if (limits.maxSeatsPerEvent !== null) {
    const seats = committedSeats(await eventSeatTiers(input.eventId));
    // Publishing never changes the seat count, so "before" is 0: an over-cap event is refused
    // here even though a tier edit on it would be tolerated. A DRAFT is not yet selling, so
    // nothing live is disturbed by asking the organizer to size it to the plan first.
    const refusal = seatRefusal(plan, 0, seats);
    if (refusal) return refusal;
  }

  if (!limits.fileQuestions) {
    const fileFields = await prisma.registrationField.count({
      where: { eventId: input.eventId, type: "FILE", archivedAt: null },
    });
    if (fileFields > 0) return fieldTypeRefusal(plan, "FILE");
  }

  return paymentModeRefusal(plan, input.paymentMode);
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
  const plan = await loadOrgPlan(input.orgId);
  if (PLAN_LIMITS[plan].maxSeatsPerEvent === null) return null;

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

  return seatRefusal(plan, before, committedSeats(afterTiers));
}

/** What `/dashboard/billing` shows: the plan, its limits, and how much of each is used. */
export type PlanUsage = {
  plan: OrgPlan;
  limits: PlanLimits;
  liveEvents: number;
  /** The largest committed-seat count among the org's live events, for the seats row. */
  largestLiveEventSeats: number;
};

export async function loadPlanUsage(orgId: string, now = new Date()): Promise<PlanUsage> {
  const plan = await loadOrgPlan(orgId);
  const live = await prisma.event.findMany({
    where: liveEventWhere(orgId, now),
    select: {
      ticketTypes: { select: { quantityTotal: true, quantitySold: true, archivedAt: true } },
    },
  });
  return {
    plan,
    limits: PLAN_LIMITS[plan],
    liveEvents: live.length,
    largestLiveEventSeats: live.reduce((m, e) => Math.max(m, committedSeats(e.ticketTypes)), 0),
  };
}

/**
 * The operator's write. Records when, so `planUpdatedAt` can answer "since when has this org
 * been on PRO". Changing to the same plan is a no-op that still answers the current state.
 */
export async function setOrgPlan(
  orgId: string,
  plan: OrgPlan
): Promise<{ orgId: string; slug: string; plan: OrgPlan; previous: OrgPlan } | null> {
  const current = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, slug: true, plan: true },
  });
  if (!current) return null;
  if (current.plan !== plan) {
    await prisma.organization.update({
      where: { id: orgId },
      data: { plan, planUpdatedAt: new Date() },
    });
  }
  return { orgId: current.id, slug: current.slug, plan, previous: current.plan };
}
