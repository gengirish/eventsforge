import type { PublicTier } from "@/components/public/model";

/** Wire shape of `GET /api/availability/[eventId]`. Counts only. */
export type LiveAvailabilityDto = {
  tiers: { id: string; quantityAvailable: number; onSale: boolean }[];
};

/**
 * Lay fresh counts over the ISR snapshot.
 *
 * Only `quantityAvailable` and the on-sale / sold-out distinction move. A tier whose state is
 * `not-yet` or `closed` is left alone — the server's `onSale` is false for those too, so it
 * cannot tell us which. A tier missing from the answer keeps its ISR numbers.
 */
export function applyLiveAvailability(
  tiers: PublicTier[],
  live: LiveAvailabilityDto["tiers"]
): PublicTier[] {
  const byId = new Map(live.map((t) => [t.id, t]));
  return tiers.map((tier) => {
    const fresh = byId.get(tier.id);
    if (!fresh) return tier;
    const quantityAvailable = Math.max(0, fresh.quantityAvailable);
    let sale = tier.sale;
    if (tier.sale.kind === "on-sale" && quantityAvailable === 0) sale = { kind: "sold-out" };
    else if (tier.sale.kind === "sold-out" && quantityAvailable > 0 && fresh.onSale)
      sale = { kind: "on-sale" };
    return { ...tier, quantityAvailable, sale };
  });
}

/**
 * The inline note shown when a typed quantity is changed. Null when nothing was changed.
 * Names the binding limit: the organizer's per-order max, or the seats left when that is lower.
 */
export function clampNote(
  typed: number,
  tier: Pick<PublicTier, "maxPerOrder" | "quantityAvailable">,
  range: { min: number; max: number }
): string | null {
  if (typed > range.max) {
    return tier.quantityAvailable < tier.maxPerOrder
      ? `Only ${range.max} left`
      : `Max ${range.max} per order`;
  }
  if (typed < range.min) return `Minimum ${range.min} per order`;
  return null;
}
