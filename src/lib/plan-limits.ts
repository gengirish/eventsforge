import type { FieldType, OrgPlan, PaymentMode } from "@prisma/client";

/**
 * Organization plans — the pure half: the limits and the rules, no database. Client-safe, so the
 * dashboard can show a limit before the server refuses it. `src/lib/plans.ts` is the DB half.
 *
 * Organization plans — what an organizer may *configure*. Product decision of 2026-12-04, for
 * go-to-market.
 *
 * **The rule every caller follows: a limit is checked where the organizer configures, never
 * where a buyer checks out.** `takeHold()`, `createPendingOrder()` and every checkout route are
 * untouched. A capacity limit is enforced when a tier is sized, so inventory simply sells out
 * at the plan's ceiling; a live-event limit is enforced at publish. That is the same posture the
 * GATEWAY retirement took while it lasted (2026-12-04 to 2026-12-06: refused at the write
 * boundary, `/hold` untouched): a plan
 * change must never refuse a cart on a page that is already live, because the buyer did nothing
 * wrong and cannot fix it.
 *
 * It follows that **a downgrade unpublishes nothing.** An org over a FREE limit keeps selling
 * what is live and is refused only on the next change that would *exceed* the plan — and a
 * change that moves an over-limit event *toward* the limit (shrinking a tier, renaming one) is
 * always accepted, so nobody is locked out of fixing their own event.
 *
 * The plan is changed only by the platform operator (`POST /api/admin/orgs/plan`, behind
 * `requireAdminSecret()`), never by the organizer — `OWNER` is the organizer's role, and an
 * OWNER-editable plan is a self-granted upgrade.
 *
 * **The checks are reads followed by a write, and they race.** Two tiers created in the same
 * instant can together pass a seat cap; two publishes can together pass the live-event cap. That
 * is accepted deliberately: the loss is a FREE org getting slightly more than its plan, not an
 * oversold seat or a lost payment — the inventory counter predicate is still the only thing
 * between any of this and a door. Serialising it would mean a lock on the configure path for a
 * business limit, which is the wrong trade.
 */

export type PlanLimits = {
  /** Events PUBLISHED and not yet ended, at once. `null` is unlimited. */
  maxLiveEvents: number | null;
  /** Seats per event across all its tiers (see `committedSeats`). `null` is unlimited. */
  maxSeatsPerEvent: number | null;
  /** Whether `FILE` registration questions may be added. */
  fileQuestions: boolean;
  /** Whether the organizer may connect, or sell through, their own Razorpay account. */
  razorpayConnect: boolean;
};

export const PLAN_LIMITS: Record<OrgPlan, PlanLimits> = {
  // `razorpayConnect: true` on FREE is temporary (owner's call, 2026-12-04): Connect is open to every
  // plan while the rail is unproven. Flip it back to `false` to restore the gate; nothing else moves.
  FREE: { maxLiveEvents: 1, maxSeatsPerEvent: 100, fileQuestions: false, razorpayConnect: true },
  PARTNER: { maxLiveEvents: null, maxSeatsPerEvent: null, fileQuestions: true, razorpayConnect: true },
  PRO: { maxLiveEvents: null, maxSeatsPerEvent: null, fileQuestions: true, razorpayConnect: true },
};

export const PLAN_LABELS: Record<OrgPlan, string> = {
  FREE: "Free",
  PARTNER: "Partner",
  PRO: "Pro",
};

/** Every plan refusal answers 409 with this `code`, so a client can branch on it. */
export const PLAN_LIMIT_CODE = "PLAN_LIMIT";

const UPGRADE_HINT = "Ask IntelliForge to move you to a larger plan.";

export type PlanLimitKind = "LIVE_EVENTS" | "SEATS" | "FILE_QUESTIONS" | "RAZORPAY_CONNECT";

export type PlanRefusal = { kind: PlanLimitKind; message: string };

export function planLimits(plan: OrgPlan): PlanLimits {
  return PLAN_LIMITS[plan];
}

/**
 * Whether "Your own Razorpay account" can actually be used, not merely whether the plan includes
 * it. `COMING_SOON` is a plan that includes it on a deployment where the partner OAuth app is not
 * configured yet (`RazorpayConnectDto.configured` false) — which is production today.
 */
export type RazorpayConnectAvailability = "AVAILABLE" | "COMING_SOON" | "NOT_IN_PLAN";

export type PlanEntitlements = PlanLimits & {
  plan: OrgPlan;
  razorpayConnectAvailability: RazorpayConnectAvailability;
};

/**
 * **The one answer to "what may this organization do", for every surface that says so** (QA D3,
 * 05/12/2026). Billing said "Your own Razorpay account: Included" from `PLAN_LIMITS` alone, while
 * Settings and the new-event screen said "not available yet" from the deployment's Connect
 * configuration — two true facts, read separately, adding up to a contradiction.
 *
 * The numbers are `PLAN_LIMITS` unchanged, which is also what every server-side rule in this file
 * (`seatRefusal`, `liveEventRefusal`, `fieldTypeRefusal`, `paymentModeRefusal`) reads — so a
 * display built from this and a refusal from the server can never disagree about a limit. What
 * this adds is the feature switch that `PLAN_LIMITS` cannot know: `razorpayConnectConfigured` is
 * `RazorpayConnectDto.configured`, the same flag Settings reads.
 */
export function getPlanEntitlements(
  plan: OrgPlan,
  deployment: { razorpayConnectConfigured: boolean }
): PlanEntitlements {
  const limits = PLAN_LIMITS[plan];
  return {
    ...limits,
    plan,
    razorpayConnectAvailability: !limits.razorpayConnect
      ? "NOT_IN_PLAN"
      : deployment.razorpayConnectConfigured
        ? "AVAILABLE"
        : "COMING_SOON",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure rules
// ─────────────────────────────────────────────────────────────────────────────

export type SeatTier = {
  quantityTotal: number;
  quantitySold: number;
  /** A `Date` from Prisma or an ISO string from a DTO; only its nullness is read. */
  archivedAt: Date | string | null;
};

/**
 * Seats an event is committed to: every live tier's full capacity, plus whatever an *archived*
 * tier already sold. Archiving stops a tier selling but does not un-admit the people holding
 * its tickets, so those seats still count; its unsold remainder does not, since nobody can buy
 * it. Without the second term, archive-and-recreate would walk past any cap.
 */
export function committedSeats(tiers: readonly SeatTier[]): number {
  let total = 0;
  for (const t of tiers) total += t.archivedAt === null ? t.quantityTotal : t.quantitySold;
  return total;
}

/**
 * Refuses a seat change that would leave the event above the cap AND above where it already is.
 * The second condition is what lets an org that was already over the limit when it landed on
 * FREE (every org did, on 2026-12-04) still shrink, rename or edit its tiers.
 */
export function seatRefusal(plan: OrgPlan, before: number, after: number): PlanRefusal | null {
  const cap = PLAN_LIMITS[plan].maxSeatsPerEvent;
  if (cap === null || after <= cap || after <= before) return null;
  return {
    kind: "SEATS",
    message: `The ${PLAN_LABELS[plan]} plan allows up to ${cap} seats per event, across all its ticket types; this would make it ${after}. ${UPGRADE_HINT}`,
  };
}

/** `FILE` questions only. Existing FILE questions keep working; only adding one is refused. */
export function fieldTypeRefusal(plan: OrgPlan, type: FieldType): PlanRefusal | null {
  if (type !== "FILE" || PLAN_LIMITS[plan].fileQuestions) return null;
  return {
    kind: "FILE_QUESTIONS",
    message: `File-upload questions are not included in the ${PLAN_LABELS[plan]} plan. ${UPGRADE_HINT}`,
  };
}

/**
 * Choosing Razorpay Connect as a rail (event create, event switch, org default). Callers apply it
 * only to a *change*: an event already on the rail echoes it back unchanged with every edit, and
 * that must be accepted or a downgraded org could not edit its own live event.
 */
export function paymentModeRefusal(plan: OrgPlan, mode: PaymentMode): PlanRefusal | null {
  if (mode !== "RAZORPAY_CONNECT" || PLAN_LIMITS[plan].razorpayConnect) return null;
  return {
    kind: "RAZORPAY_CONNECT",
    message: `Selling through your own Razorpay account is not included in the ${PLAN_LABELS[plan]} plan. Use Direct UPI, or ${UPGRADE_HINT.charAt(0).toLowerCase()}${UPGRADE_HINT.slice(1)}`,
  };
}

export function liveEventRefusal(plan: OrgPlan, otherLiveEvents: number): PlanRefusal | null {
  const cap = PLAN_LIMITS[plan].maxLiveEvents;
  if (cap === null || otherLiveEvents < cap) return null;
  return {
    kind: "LIVE_EVENTS",
    message: `The ${PLAN_LABELS[plan]} plan allows ${cap} published event${cap === 1 ? "" : "s"} at a time, and you already have ${otherLiveEvents} that ${otherLiveEvents === 1 ? "has" : "have"} not ended. Unpublish one, or wait for it to end. ${UPGRADE_HINT}`,
  };
}
