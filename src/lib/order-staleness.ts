/**
 * "Awaiting > 7 days" (QA D8) — a direct-UPI claim nobody has verified or rejected for a week.
 *
 * Display only. Nothing here verifies, rejects or cancels anything: a claim is still not a
 * payment, and an old one is still money a human has to look at in a bank app.
 */
export const AWAITING_STALE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Strictly more than `AWAITING_STALE_DAYS` since the claim; exactly 7 days is not yet stale. */
export function isAwaitingStale(
  order: { status: string; paymentClaimedAt: string | Date | null },
  now: Date
): boolean {
  if (order.status !== "PENDING" || order.paymentClaimedAt === null) return false;
  const claimed = new Date(order.paymentClaimedAt).getTime();
  if (Number.isNaN(claimed)) return false;
  return now.getTime() - claimed > AWAITING_STALE_DAYS * DAY_MS;
}
