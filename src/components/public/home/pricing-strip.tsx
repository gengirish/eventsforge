import { HOME_PENDING, HOME_PRICING } from "@/lib/constants";
import { PLAN_LIMITS } from "@/lib/plan-limits";
import { TodoSlot } from "@/components/public/home/todo-slot";

/**
 * The homepage's single statement of price, under the hero CTA. Stated once, in rupees, as
 * one quiet line (2026-12-08 minimal redesign).
 *
 * The Free-plan numbers are read from `PLAN_LIMITS` rather than typed, so a change to the plan
 * cannot leave the homepage promising the old limits. The paid-plan price is not in the repo:
 * `HOME_PENDING.paidPlanPrice` renders when supplied and is a dev-only TODO until then.
 */
export function PricingStrip() {
  const free = PLAN_LIMITS.FREE;
  return (
    <div aria-label="Pricing" role="group" className="space-y-2">
      <p className="max-w-[60ch] text-sm leading-relaxed text-[var(--ink-muted)]">
        <span className="numeric text-[var(--ink)]">{HOME_PRICING.platformFee}</span>{" "}
        {HOME_PRICING.platformFeeLabel}
        <span aria-hidden="true"> · </span>
        Free plan: <span className="numeric text-[var(--ink)]">{free.maxLiveEvents}</span> live event, up to{" "}
        <span className="numeric text-[var(--ink)]">{free.maxSeatsPerEvent}</span> seats
        <span aria-hidden="true"> · </span>
        {HOME_PRICING.larger}
        {HOME_PENDING.paidPlanPrice ? ` — ${HOME_PENDING.paidPlanPrice}` : ""}.
      </p>
      {HOME_PENDING.paidPlanPrice ? null : (
        <TodoSlot need="the paid plan price in ₹ (HOME_PENDING.paidPlanPrice)" />
      )}
    </div>
  );
}
