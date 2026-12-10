import { NextResponse, type NextRequest } from "next/server";
import { requireRole } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_COOKIE_PATH,
  OAUTH_STATE_MAX_AGE_S,
  authorizeUrl,
  createState,
  isRazorpayOauthConfigured,
  oauthRedirectUri,
  razorpayOauthConfig,
} from "@/lib/razorpay-oauth";
import { isSecretBoxConfigured } from "@/lib/secret-box";
import { backToSettings, withRedirectErrors } from "../_redirect";
import { loadOrgLimits, paymentModeRefusal } from "@/lib/plans";

/**
 * GET /api/org/razorpay/connect — start the Razorpay OAuth flow. OWNER only.
 *
 * A browser navigation, not a fetch: it answers a 303 to Razorpay's consent screen, or a 303
 * back to settings with an outcome. Connecting decides where buyers' money lands, which is
 * payout-class authority, hence OWNER and not MANAGER.
 *
 * The state is HMAC-signed and names the org; its nonce rides in an httpOnly cookie scoped to
 * this path prefix so only the callback ever sees it.
 */
export const GET = withRedirectErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  // Plan limit, checked before anything else so a FREE org is never sent to Razorpay's consent
  // screen for a connection it could not sell through. The callback needs this flow's state, so
  // gating the start is gating the connection.
  if (paymentModeRefusal(await loadOrgLimits(session.orgId), "RAZORPAY_CONNECT")) {
    return backToSettings("plan_limit");
  }

  if (!isRazorpayOauthConfigured() || !isSecretBoxConfigured()) {
    return backToSettings("not_configured");
  }
  const cfg = razorpayOauthConfig();
  if (!cfg) return backToSettings("not_configured");

  const allowed = await rateLimitAsync(
    `rzp-connect:${session.adminId}:${getClientIp(req)}`,
    10,
    60_000
  );
  if (!allowed) return backToSettings("rate_limited");

  const minted = createState(session.orgId);
  if (!minted) return backToSettings("not_configured");

  const res = NextResponse.redirect(authorizeUrl(cfg, oauthRedirectUri(), minted.state), 303);
  res.cookies.set(OAUTH_STATE_COOKIE, minted.nonce, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    // Lax, not Strict: the callback is a top-level GET arriving from razorpay.com, and Strict
    // would drop the cookie on exactly that navigation.
    sameSite: "lax",
    path: OAUTH_STATE_COOKIE_PATH,
    maxAge: OAUTH_STATE_MAX_AGE_S,
  });
  return res;
});
