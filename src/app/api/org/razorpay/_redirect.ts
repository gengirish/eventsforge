import { NextResponse } from "next/server";
import { AuthError } from "@/lib/auth";
import { OAUTH_STATE_COOKIE, OAUTH_STATE_COOKIE_PATH } from "@/lib/razorpay-oauth";
import { siteUrl } from "@/lib/site-url";

/**
 * Browser-navigation answers for the Connect flow. The two routes here are top-level GETs the
 * organizer's browser follows (to Razorpay, and back from it), so a JSON body would strand them
 * on a raw `{"success":false}` page. Every outcome is therefore a 303 to
 * `/dashboard/settings?razorpay=<outcome>`.
 *
 * The base is the configured origin, never the request's Host header.
 */

/** Every value the `razorpay` query param can take. The settings card maps each to a toast. */
export type ConnectOutcome =
  | "connected"
  | "denied" //          the host declined on Razorpay's consent screen
  | "invalid_state" //   forged, expired, replayed or another browser's state
  | "owner_only" //      not signed in as OWNER of the org that started the flow
  | "account_in_use" //  that Razorpay account is live on another organization
  | "not_configured" //  the platform has no OAuth app / encryption key / state key
  | "plan_limit" //      the org's plan does not include Razorpay Connect (src/lib/plans.ts)
  | "rate_limited"
  | "error"; //          anything unexpected; detail is in the server log only

export function backToSettings(outcome: ConnectOutcome): NextResponse {
  const res = NextResponse.redirect(
    `${siteUrl()}/dashboard/settings?razorpay=${encodeURIComponent(outcome)}`,
    303
  );
  // Clear the nonce on every outcome: it belongs to one flow and must not outlive a failure.
  res.cookies.set(OAUTH_STATE_COOKIE, "", { path: OAUTH_STATE_COOKIE_PATH, maxAge: 0 });
  return res;
}

/**
 * `withApiErrors()`'s redirect-shaped sibling. `requireRole()` still throws and this wrapper is
 * still the only thing turning the throw into a response, so "a handler cannot forget its
 * guard" holds here too.
 *
 * Any `AuthError` becomes `owner_only` (signed-out requests are already bounced by middleware,
 * so what reaches here is a session with no admin row or too low a role). Everything else is
 * `error`, with detail logged server-side: the error's name and message only, never the URL,
 * whose query holds the authorization code and state.
 */
export function withRedirectErrors<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof AuthError) return backToSettings("owner_only");
      const name = err instanceof Error ? err.name : "unknown";
      const message = err instanceof Error ? err.message : "";
      console.error("[razorpay-connect] unhandled error", name, message);
      return backToSettings("error");
    }
  };
}
