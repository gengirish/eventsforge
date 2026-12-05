import { HOME_PENDING, HOME_PRICING } from "@/lib/constants";
import { PLAN_LIMITS } from "@/lib/plan-limits";
import { TodoSlot } from "@/components/public/home/todo-slot";

/**
 * The homepage's single statement of price, under the hero CTA. Stated once, in rupees.
 *
 * The Free-plan numbers are read from `PLAN_LIMITS` rather than typed, so a change to the plan
 * cannot leave the homepage promising the old limits. The paid-plan price is not in the repo:
 * `HOME_PENDING.paidPlanPrice` renders when supplied and is a dev-only TODO until then.
 */
export function PricingStrip() {
  const free = PLAN_LIMITS.FREE;
  const items = [
    <>
      <span className="numeric font-bold text-[var(--ink)]">{HOME_PRICING.platformFee}</span>{" "}
      {HOME_PRICING.platformFeeLabel}
    </>,
    <>
      Free plan: <span className="numeric text-[var(--ink)]">{free.maxLiveEvents}</span> live event, up to{" "}
      <span className="numeric text-[var(--ink)]">{free.maxSeatsPerEvent}</span> seats
    </>,
    <>{HOME_PRICING.gateway}</>,
  ];
  return (
    <div aria-label="Pricing" role="group" className="space-y-2">
      <ul className="flex flex-col gap-1.5 text-sm text-[var(--ink-muted)] sm:flex-row sm:flex-wrap sm:gap-x-4">
        {items.map((item, i) => (
          <li key={i} className="flex gap-2">
            <span aria-hidden="true" className="mt-[0.5rem] size-1 shrink-0 rounded-full bg-[var(--ink-muted)]" />
            <span>{item}</span>
          </li>
        ))}
      </ul>
      <p className="text-sm text-[var(--ink-muted)]">
        {HOME_PRICING.larger}
        {HOME_PENDING.paidPlanPrice ? ` — ${HOME_PENDING.paidPlanPrice}` : ""}.
      </p>
      {HOME_PENDING.paidPlanPrice ? null : (
        <TodoSlot need="the paid plan price in ₹ (HOME_PENDING.paidPlanPrice)" />
      )}
    </div>
  );
}
