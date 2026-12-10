/**
 * The pure, client-safe half of GST: the rule that turns a platform rate and an org's override
 * into the effective rates, and how a rate reads on screen. `platform-gst.ts` is the DB half.
 *
 * Kept apart so the admin console and the public checkout can import the rule and the label
 * without pulling Prisma into a client bundle.
 */

export type GstRates = { ticketGstBps: number; feeGstBps: number };

/** `Organization.ticketGstBps` / `feeGstBps`. NULL inherits that one platform rate. */
export type GstOverride = { ticketGstBps: number | null; feeGstBps: number | null };

export type EffectiveGst = GstRates & {
  /** Where each rate came from, so a screen can say "set for your organization". */
  ticketSource: "ORG" | "PLATFORM";
  feeSource: "ORG" | "PLATFORM";
};

/** Each column independently: an override wins, NULL inherits. */
export function resolveGstRates(org: GstOverride, platform: GstRates): EffectiveGst {
  return {
    ticketGstBps: org.ticketGstBps ?? platform.ticketGstBps,
    feeGstBps: org.feeGstBps ?? platform.feeGstBps,
    ticketSource: org.ticketGstBps === null ? "PLATFORM" : "ORG",
    feeSource: org.feeGstBps === null ? "PLATFORM" : "ORG",
  };
}

/** 1800 → "18%", 1250 → "12.5%", 0 → "0%". Integer arithmetic, like every money helper here. */
export function gstPercentText(bps: number): string {
  const whole = Math.trunc(bps / 100);
  const frac = bps % 100;
  if (frac === 0) return `${whole}%`;
  return `${whole}.${String(frac).padStart(2, "0").replace(/0$/, "")}%`;
}
