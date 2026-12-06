import type { FeeBearer } from "@prisma/client";
import type { GatewayFee } from "@/lib/platform-fees";
import { formatPaise } from "@/components/format";

/**
 * How an organizer reads their effective GATEWAY take rate — Settings and Billing both use this,
 * so the two screens can never phrase one rate two ways. Client-safe: type-only imports from the
 * Prisma-backed module.
 *
 * "3.00% + ₹3.00 per paid ticket", "2.50% per paid order", "₹5.00 per paid ticket", "No fee".
 */
export function gatewayFeeRateText(fee: Pick<GatewayFee, "bps" | "flatPaise">): string {
  const pct = fee.bps > 0 ? `${(fee.bps / 100).toFixed(2)}%` : null;
  const flat = fee.flatPaise > 0 ? `${formatPaise(fee.flatPaise)} per paid ticket` : null;
  if (pct && flat) return `${pct} + ${flat}`;
  if (pct) return `${pct} of each paid order`;
  if (flat) return flat;
  return "No fee";
}

/** Who pays it, in the organizer's words. Mirrors `computeOrderMoney()`'s `feeBearer` branch. */
export function gatewayFeeBearerText(bearer: FeeBearer): string {
  return bearer === "BUYER"
    ? "added to the buyer's ticket price"
    : "deducted from your payout; buyers pay the ticket price only";
}

export function gatewayFeeSourceText(source: GatewayFee["source"]): string {
  return source === "ORG" ? "a rate agreed for your organization" : "the standard IntelliForge rate";
}
