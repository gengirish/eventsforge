/**
 * "Connect Razorpay": the organizer authorises IntelliForge's Razorpay Technology Partner app
 * on Razorpay's own consent page, and we get an access token for THEIR account. Money settles
 * into the host's own Razorpay balance. This is OAuth access to their account, not Route or the
 * sub-merchant model, and the platform `RAZORPAY_KEY_*` pair is never involved
 * (PLAN-RAZORPAY-CONNECT.md "What it is not").
 *
 * Ported from awaazos `lib/razorpay-oauth.ts`. Differences, all deliberate:
 *   - the CSRF state is keyed on `RAZORPAY_OAUTH_STATE_SECRET`, or HKDF-derived from
 *     `PAYMENT_KEYS_ENCRYPTION_KEY` (EventsForge has no `AUTH_SECRET`; auth is Clerk);
 *   - the redirect URI is `${siteUrl()}/api/org/razorpay/callback`;
 *   - every function that needs configuration returns null / refuses instead of throwing, so
 *     importing this module and booting with the integration unset is free.
 *
 * Server-only. Endpoints and token shape from Razorpay's partner OAuth docs:
 *   authorize  GET  https://auth.razorpay.com/authorize
 *   token      POST https://auth.razorpay.com/token   (code or refresh_token)
 *   revoke     POST https://auth.razorpay.com/revoke
 * Access tokens last ~90 days, refresh tokens 180 days, and refresh tokens ROTATE: issuing a new
 * one kills the old one. `getConnectCreds()` in `razorpay-connect.ts` therefore refreshes under a
 * row lock.
 *
 * Never log tokens, the client secret, the auth code or the state.
 */

import crypto from "node:crypto";

import { getSecretBoxKey } from "@/lib/secret-box";
import { siteUrl } from "@/lib/site-url";

const AUTH_BASE = "https://auth.razorpay.com";
const TIMEOUT_MS = 8_000;
const STATE_TTL_MS = 10 * 60 * 1000;
/** Refresh tokens live 180 days; treat them as dead a day early. */
const REFRESH_TOKEN_LIFETIME_MS = 179 * 24 * 60 * 60 * 1000;

/** HKDF `info` for the state key derived from the encryption key. Domain separation. */
export const OAUTH_STATE_HKDF_INFO = "eventsforge:razorpay-oauth-state";

/** The httpOnly cookie carrying the state's nonce. The connect route sets it with `path=/api/org/razorpay`. */
export const OAUTH_STATE_COOKIE = "ef_rzp_oauth";
export const OAUTH_STATE_COOKIE_PATH = "/api/org/razorpay";
export const OAUTH_STATE_MAX_AGE_S = STATE_TTL_MS / 1000;

export type OauthMode = "test" | "live";

export type RazorpayOauthConfig = { clientId: string; clientSecret: string; mode: OauthMode };

/** Null when the partner app is not set up on this deploy (the Connect button stays hidden). */
export function razorpayOauthConfig(): RazorpayOauthConfig | null {
  const clientId = process.env.RAZORPAY_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.RAZORPAY_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return null;
  // Anything but an explicit "live" is test mode: a typo must not take real money.
  const mode: OauthMode = process.env.RAZORPAY_OAUTH_MODE?.trim().toLowerCase() === "live" ? "live" : "test";
  return { clientId, clientSecret, mode };
}

export function isRazorpayOauthConfigured(): boolean {
  return razorpayOauthConfig() !== null;
}

/** The opt-in that lets a production deploy sell through a TEST-mode connection anyway. */
export const ALLOW_TEST_RAZORPAY_IN_PROD_ENV = "ALLOW_TEST_RAZORPAY_IN_PROD";

/**
 * True when a connection in `mode` must not take payments on this deploy: a TEST-mode connection
 * in production. A test-mode token creates test orders, Razorpay's test Checkout "pays" them with
 * fake cards, and the partner webhook then mints REAL tickets against money that never existed.
 * `ALLOW_TEST_RAZORPAY_IN_PROD=1` is the deliberate override (a staging deploy built with
 * `NODE_ENV=production`). The mirror of `ALLOW_LIVE_RAZORPAY_IN_DEV`.
 */
export function isTestModeRefusedHere(mode: OauthMode): boolean {
  return (
    mode === "test" &&
    process.env.NODE_ENV === "production" &&
    process.env[ALLOW_TEST_RAZORPAY_IN_PROD_ENV] !== "1"
  );
}

/** Where Razorpay sends the organizer back. Must be whitelisted on the partner application. */
export function oauthRedirectUri(): string {
  return `${siteUrl()}/api/org/razorpay/callback`;
}

export function authorizeUrl(cfg: RazorpayOauthConfig, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: "read_write",
    state,
  });
  return `${AUTH_BASE}/authorize?${q.toString()}`;
}

// --- State (CSRF) ---------------------------------------------------

type StatePayload = { o: string; n: string; e: number };

/**
 * The HMAC key for `state`, or null when neither source is configured.
 *
 * `RAZORPAY_OAUTH_STATE_SECRET` wins when set. Otherwise it is HKDF-SHA256 over the
 * encryption key, so a deploy that has the box configured needs no extra variable, and the
 * derived key is useless as an AES key (and the AES key useless as an HMAC key).
 */
export function oauthStateKey(): Buffer | null {
  const explicit = process.env.RAZORPAY_OAUTH_STATE_SECRET?.trim();
  if (explicit) return Buffer.from(explicit, "utf8");
  try {
    const ikm = getSecretBoxKey();
    return Buffer.from(
      crypto.hkdfSync("sha256", ikm, Buffer.alloc(0), Buffer.from(OAUTH_STATE_HKDF_INFO, "utf8"), 32),
    );
  } catch {
    return null;
  }
}

function sign(key: Buffer, data: string): string {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * `state` = base64url(JSON{ orgId, nonce, expiry }) + "." + HMAC. The nonce also goes in an
 * httpOnly cookie (the ROUTE sets it), so a state minted in one browser cannot be completed in
 * another. Null when no state key is configured: the caller must refuse to start the flow.
 */
export function createState(orgId: string, now: Date = new Date()): { state: string; nonce: string } | null {
  const key = oauthStateKey();
  if (!key) return null;
  const nonce = crypto.randomBytes(24).toString("base64url");
  const payload: StatePayload = { o: orgId, n: nonce, e: now.getTime() + STATE_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return { state: `${body}.${sign(key, body)}`, nonce };
}

/**
 * The org id the state was minted for, or null if forged, expired, unconfigured or not this
 * browser's. Constant-time on both the HMAC and the nonce.
 *
 * The caller must still require the session to be OWNER of the org returned here: a valid state
 * proves who STARTED the flow, not who is finishing it.
 */
export function verifyState(
  state: string | null | undefined,
  cookieNonce: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!state || !cookieNonce || state.length > 1024) return null;
  const key = oauthStateKey();
  if (!key) return null;
  const dot = state.indexOf(".");
  if (dot <= 0) return null;
  const body = state.slice(0, dot);
  const mac = state.slice(dot + 1);
  if (!safeEqual(mac, sign(key, body))) return null;
  let payload: Partial<StatePayload>;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<StatePayload>;
  } catch {
    return null;
  }
  if (typeof payload.o !== "string" || typeof payload.n !== "string" || typeof payload.e !== "number") return null;
  if (payload.e < now.getTime()) return null;
  if (!safeEqual(payload.n, cookieNonce)) return null;
  return payload.o;
}

// --- Tokens ---------------------------------------------------------

export type OauthTokens = {
  accessToken: string;
  refreshToken: string;
  publicToken: string;
  accountId: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
};

export class RazorpayOauthError extends Error {
  constructor(
    public readonly status: number,
    public readonly op: string,
    /**
     * True when we cannot tell whether Razorpay acted: the call timed out or the connection died
     * after it may have been received, or a 2xx came back without tokens we could read. On a
     * REFRESH that matters, because refresh tokens rotate: Razorpay may already have killed the
     * one we hold. Never true for a non-2xx answer, which is a definite refusal.
     */
    public readonly outcomeUnknown: boolean = false,
  ) {
    // No response body: it can echo the code or a token.
    super(`Razorpay OAuth ${op} failed with HTTP ${status}`);
    this.name = "RazorpayOauthError";
  }
}

const PUBLIC_TOKEN_RE = /^rzp_(live|test)_oauth_[A-Za-z0-9]{6,64}$/;
const ACCOUNT_ID_RE = /^acc_[A-Za-z0-9]{6,40}$/;

/** "live" or "test" from the public token prefix. The `RazorpayConnection.mode` CHECK accepts only these. */
export function publicTokenMode(publicToken: string): OauthMode {
  return publicToken.startsWith("rzp_live_") ? "live" : "test";
}

/** Razorpay's token response to our shape. Throws `RazorpayOauthError(502)` on anything missing or malformed. */
export function parseTokenResponse(json: unknown, now: Date = new Date()): OauthTokens {
  const o = (json ?? {}) as Record<string, unknown>;
  const accessToken = typeof o.access_token === "string" ? o.access_token : "";
  const refreshToken = typeof o.refresh_token === "string" ? o.refresh_token : "";
  const publicToken = typeof o.public_token === "string" ? o.public_token : "";
  const accountId = typeof o.razorpay_account_id === "string" ? o.razorpay_account_id : "";
  const expiresIn = typeof o.expires_in === "number" && Number.isFinite(o.expires_in) ? o.expires_in : 0;
  if (
    accessToken.length < 16 ||
    refreshToken.length < 16 ||
    !PUBLIC_TOKEN_RE.test(publicToken) ||
    !ACCOUNT_ID_RE.test(accountId) ||
    expiresIn <= 0
  ) {
    throw new RazorpayOauthError(502, "token.parse");
  }
  return {
    accessToken,
    refreshToken,
    publicToken,
    accountId,
    accessExpiresAt: new Date(now.getTime() + expiresIn * 1000),
    refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_LIFETIME_MS),
  };
}

/**
 * What a REFRESH answered. Unlike the code exchange, the account id and the public token may be
 * absent: Razorpay's refresh response is not documented to repeat them, and refusing a response
 * that rotated our refresh token because it omitted a field we already have would discard the
 * only live refresh token the host has (locking them out until they reconnect). Null means "not
 * in the response"; the caller fills it from the stored row.
 */
export type RefreshedTokens = Omit<OauthTokens, "accountId" | "publicToken"> & {
  accountId: string | null;
  publicToken: string | null;
};

/** Used only when a refresh response carries no usable `expires_in`: renew again within the day. */
const FALLBACK_ACCESS_LIFETIME_S = 24 * 60 * 60;

/**
 * Razorpay's refresh response to our shape, tolerant of everything except the two tokens. A
 * missing or malformed `razorpay_account_id` / `public_token` comes back null; a missing
 * `expires_in` gets a short fallback so the next call renews again. Throws
 * `RazorpayOauthError(502, …, outcomeUnknown)` when either token is missing: Razorpay may have
 * rotated and we cannot read what it issued.
 */
export function parseRefreshResponse(json: unknown, now: Date = new Date()): RefreshedTokens {
  const o = (json ?? {}) as Record<string, unknown>;
  const accessToken = typeof o.access_token === "string" ? o.access_token : "";
  const refreshToken = typeof o.refresh_token === "string" ? o.refresh_token : "";
  if (accessToken.length < 16 || refreshToken.length < 16) {
    throw new RazorpayOauthError(502, "token.refresh.parse", true);
  }
  const publicToken =
    typeof o.public_token === "string" && PUBLIC_TOKEN_RE.test(o.public_token) ? o.public_token : null;
  const accountId =
    typeof o.razorpay_account_id === "string" && ACCOUNT_ID_RE.test(o.razorpay_account_id)
      ? o.razorpay_account_id
      : null;
  const expiresIn =
    typeof o.expires_in === "number" && Number.isFinite(o.expires_in) && o.expires_in > 0
      ? o.expires_in
      : FALLBACK_ACCESS_LIFETIME_S;
  return {
    accessToken,
    refreshToken,
    publicToken,
    accountId,
    accessExpiresAt: new Date(now.getTime() + expiresIn * 1000),
    refreshExpiresAt: new Date(now.getTime() + REFRESH_TOKEN_LIFETIME_MS),
  };
}

async function postAuth(path: string, body: Record<string, string>): Promise<{ status: number; json: unknown }> {
  // The signal covers the body read as well as the headers.
  const res = await fetch(`${AUTH_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
  });
  const ok = res.status >= 200 && res.status < 300;
  return { status: res.status, json: ok ? ((await res.json()) as unknown) : null };
}

/** Authorization-code exchange. Throws `RazorpayOauthError` on a non-2xx or malformed answer. */
export async function exchangeCode(cfg: RazorpayOauthConfig, code: string, redirectUri: string): Promise<OauthTokens> {
  const { status, json } = await postAuth("/token", {
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
    code,
    mode: cfg.mode,
  });
  if (status < 200 || status >= 300) throw new RazorpayOauthError(status, "token.code");
  return parseTokenResponse(json);
}

/**
 * Refresh. Throws `RazorpayOauthError` carrying the HTTP status on a non-2xx (a definite refusal),
 * and with `outcomeUnknown` set when the transport failed (timeout, reset, unreadable body) or a
 * 2xx carried no tokens: in both of those Razorpay may already have rotated the refresh token.
 * The account id and public token may come back null; see `RefreshedTokens`.
 */
export async function refreshTokens(cfg: RazorpayOauthConfig, refreshToken: string): Promise<RefreshedTokens> {
  let answer: { status: number; json: unknown };
  try {
    answer = await postAuth("/token", {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
  } catch {
    // Timeout, reset or an unreadable 2xx body: the request may have been acted on.
    throw new RazorpayOauthError(0, "token.refresh", true);
  }
  if (answer.status < 200 || answer.status >= 300) throw new RazorpayOauthError(answer.status, "token.refresh");
  return parseRefreshResponse(answer.json);
}

/** Best effort: the organizer is disconnected on our side whatever Razorpay answers. */
export async function revokeToken(
  cfg: RazorpayOauthConfig,
  token: string,
  hint: "access_token" | "refresh_token",
): Promise<boolean> {
  try {
    const { status } = await postAuth("/revoke", {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      token,
      token_type_hint: hint,
    });
    return status >= 200 && status < 300;
  } catch {
    return false;
  }
}
