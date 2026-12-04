import type { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { saveConnection } from "@/lib/razorpay-connect";
import {
  OAUTH_STATE_COOKIE,
  exchangeCode,
  oauthRedirectUri,
  razorpayOauthConfig,
  verifyState,
} from "@/lib/razorpay-oauth";
import { backToSettings, withRedirectErrors } from "../_redirect";

/**
 * GET /api/org/razorpay/callback — Razorpay sends the organizer back here with `code` + `state`.
 *
 * Every step refuses by redirect, never JSON:
 *   1. OWNER session (requireRole; AuthError -> `owner_only`)
 *   2. state HMAC + expiry + this browser's nonce cookie   -> `invalid_state`
 *   3. Razorpay's `error` param                            -> `denied`
 *   4. the session's org IS the org the state names        -> `owner_only`
 *   5. exchange the code, then store it encrypted          -> `account_in_use` / `connected`
 *
 * A valid state proves who STARTED the flow, not who is finishing it, hence step 4. Nothing
 * here logs the code, the state or a token.
 */
export const GET = withRedirectErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const allowed = await rateLimitAsync(`rzp-callback:${getClientIp(req)}`, 20, 60_000);
  if (!allowed) return backToSettings("rate_limited");

  const params = req.nextUrl.searchParams;
  const stateOrgId = verifyState(
    params.get("state"),
    req.cookies.get(OAUTH_STATE_COOKIE)?.value
  );
  if (!stateOrgId) return backToSettings("invalid_state");

  if (params.get("error")) return backToSettings("denied");

  if (stateOrgId !== session.orgId) return backToSettings("owner_only");

  const code = params.get("code");
  if (!code || code.length > 512) return backToSettings("invalid_state");

  const cfg = razorpayOauthConfig();
  if (!cfg) return backToSettings("not_configured");

  const tokens = await exchangeCode(cfg, code, oauthRedirectUri());
  const saved = await saveConnection({
    orgId: session.orgId,
    adminId: session.adminId,
    tokens,
  });
  if (!saved.ok) {
    return backToSettings(saved.reason === "ACCOUNT_IN_USE" ? "account_in_use" : "not_configured");
  }
  return backToSettings("connected");
});
