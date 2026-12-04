import {
  RAZORPAY_CONNECT_OUTCOMES,
  RAZORPAY_RECONNECT_WINDOW_DAYS,
  type RazorpayConnectOutcome,
} from "@/lib/constants";

/**
 * The `?razorpay=` enum on `/dashboard/settings`, a plain module for the same reason
 * `setup-kind.ts` is one: the page (a Server Component) parses it, and a function exported from
 * a `"use client"` file cannot be called there.
 *
 * Anything outside the known set, including attacker-chosen text, is ignored.
 */
export function parseRazorpayOutcome(
  raw: string | string[] | undefined
): RazorpayConnectOutcome | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v !== undefined && Object.hasOwn(RAZORPAY_CONNECT_OUTCOMES, v)
    ? (v as RazorpayConnectOutcome)
    : null;
}

/**
 * Whether the settings card should offer **Reconnect**: Razorpay refused the stored token
 * (`issue === "AUTH"`), or the refresh token runs out within `RAZORPAY_RECONNECT_WINDOW_DAYS`.
 *
 * Lives here, called by the page, because the comparison needs the clock and a clock read inside
 * a client component is a hydration mismatch. A plain function is neither.
 */
export function reconnectDue(
  c: { connected: boolean; issue: "AUTH" | "ACCOUNT" | null; refreshExpiresAt: string | null },
  now: Date = new Date()
): boolean {
  if (!c.connected) return false;
  if (c.issue === "AUTH") return true;
  if (!c.refreshExpiresAt) return false;
  const t = Date.parse(c.refreshExpiresAt);
  if (Number.isNaN(t)) return false;
  return t - now.getTime() < RAZORPAY_RECONNECT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
}
