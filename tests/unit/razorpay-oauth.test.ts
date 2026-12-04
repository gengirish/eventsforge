import crypto from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  authorizeUrl,
  createState,
  exchangeCode,
  isRazorpayOauthConfigured,
  OAUTH_STATE_HKDF_INFO,
  oauthRedirectUri,
  oauthStateKey,
  isTestModeRefusedHere,
  parseRefreshResponse,
  parseTokenResponse,
  publicTokenMode,
  razorpayOauthConfig,
  RazorpayOauthError,
  refreshTokens,
  verifyState,
} from "@/lib/razorpay-oauth";

const NOW = new Date("2026-12-04T06:00:00.000Z");
const ENC_KEY = crypto.randomBytes(32).toString("base64");

const TOKEN_JSON = {
  token_type: "Bearer",
  expires_in: 7862400,
  access_token: "eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9.access",
  refresh_token: "def50200refreshtokenvalue",
  public_token: "rzp_test_oauth_9xu1rkZqoXlClS",
  razorpay_account_id: "acc_Dhk2qDbmu6FwZH",
};

beforeEach(() => {
  vi.stubEnv("RAZORPAY_OAUTH_STATE_SECRET", "state-secret-at-least-32-characters-long");
  vi.stubEnv("PAYMENT_KEYS_ENCRYPTION_KEY", ENC_KEY);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("state", () => {
  it("round-trips to the org id with the matching cookie nonce", () => {
    const made = createState("org_abc123", NOW);
    expect(made).not.toBeNull();
    expect(verifyState(made!.state, made!.nonce, NOW)).toBe("org_abc123");
  });

  it("rejects a tampered payload (another org), a tampered mac, another browser's nonce, expiry and junk", () => {
    const { state, nonce } = createState("org_abc123", NOW)!;
    const [body, mac] = state.split(".");
    const forged = Buffer.from(
      JSON.stringify({ o: "org_victim", n: nonce, e: NOW.getTime() + 60_000 }),
    ).toString("base64url");
    expect(verifyState(`${forged}.${mac}`, nonce, NOW)).toBeNull();
    expect(verifyState(`${body}.${mac}x`, nonce, NOW)).toBeNull();
    // a different browser: a state minted elsewhere carries a different nonce
    expect(verifyState(state, createState("org_abc123", NOW)!.nonce, NOW)).toBeNull();
    expect(verifyState(state, null, NOW)).toBeNull();
    expect(verifyState(state, nonce, new Date(NOW.getTime() + 11 * 60_000))).toBeNull();
    expect(verifyState("nodot", nonce, NOW)).toBeNull();
    expect(verifyState(null, nonce, NOW)).toBeNull();
    expect(verifyState("x".repeat(2000), nonce, NOW)).toBeNull();
  });

  it("a state for org A can never be verified as org B", () => {
    const a = createState("org_A", NOW)!;
    expect(verifyState(a.state, a.nonce, NOW)).toBe("org_A");
    expect(verifyState(a.state, a.nonce, NOW)).not.toBe("org_B");
  });

  it("depends on the state secret when one is set", () => {
    const { state, nonce } = createState("org_abc123", NOW)!;
    vi.stubEnv("RAZORPAY_OAUTH_STATE_SECRET", "a-different-secret-also-32-chars-long");
    expect(verifyState(state, nonce, NOW)).toBeNull();
  });

  it("falls back to HKDF of the encryption key, and that key is not the encryption key", () => {
    vi.stubEnv("RAZORPAY_OAUTH_STATE_SECRET", "");
    const { state, nonce } = createState("org_abc123", NOW)!;
    expect(verifyState(state, nonce, NOW)).toBe("org_abc123");

    const derived = oauthStateKey()!;
    const expected = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        Buffer.from(ENC_KEY, "base64"),
        Buffer.alloc(0),
        Buffer.from("eventsforge:razorpay-oauth-state", "utf8"),
        32,
      ),
    );
    expect(OAUTH_STATE_HKDF_INFO).toBe("eventsforge:razorpay-oauth-state");
    expect(derived.equals(expected)).toBe(true);
    expect(derived.equals(Buffer.from(ENC_KEY, "base64"))).toBe(false);

    // a different encryption key derives a different state key
    vi.stubEnv("PAYMENT_KEYS_ENCRYPTION_KEY", crypto.randomBytes(32).toString("base64"));
    expect(verifyState(state, nonce, NOW)).toBeNull();
  });

  it("refuses rather than throws when neither key source is configured", () => {
    vi.stubEnv("RAZORPAY_OAUTH_STATE_SECRET", "");
    vi.stubEnv("PAYMENT_KEYS_ENCRYPTION_KEY", "");
    expect(oauthStateKey()).toBeNull();
    expect(createState("org_abc123", NOW)).toBeNull();
    expect(verifyState("a.b", "n", NOW)).toBeNull();
  });
});

describe("config", () => {
  it("is null without client id + secret; anything but 'live' is test mode", () => {
    vi.stubEnv("RAZORPAY_OAUTH_CLIENT_ID", "");
    vi.stubEnv("RAZORPAY_OAUTH_CLIENT_SECRET", "s");
    expect(razorpayOauthConfig()).toBeNull();
    expect(isRazorpayOauthConfigured()).toBe(false);
    vi.stubEnv("RAZORPAY_OAUTH_CLIENT_ID", "Tu7LkS5XB21QzW");
    vi.stubEnv("RAZORPAY_OAUTH_MODE", "");
    expect(razorpayOauthConfig()?.mode).toBe("test");
    vi.stubEnv("RAZORPAY_OAUTH_MODE", "Live ");
    expect(razorpayOauthConfig()?.mode).toBe("live");
    vi.stubEnv("RAZORPAY_OAUTH_MODE", "production");
    expect(razorpayOauthConfig()?.mode).toBe("test");
    expect(isRazorpayOauthConfigured()).toBe(true);
  });

  it("builds the redirect URI from siteUrl() and the authorize URL with every param", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://events.example.test/");
    expect(oauthRedirectUri()).toBe("https://events.example.test/api/org/razorpay/callback");
    const url = new URL(
      authorizeUrl({ clientId: "cid", clientSecret: "sec", mode: "test" }, oauthRedirectUri(), "ST.ATE"),
    );
    expect(url.origin + url.pathname).toBe("https://auth.razorpay.com/authorize");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe("https://events.example.test/api/org/razorpay/callback");
    expect(url.searchParams.get("state")).toBe("ST.ATE");
    expect(url.toString()).not.toContain("sec");
  });
});

describe("parseTokenResponse", () => {
  it("maps a good response and derives expiries", () => {
    const t = parseTokenResponse(TOKEN_JSON, NOW);
    expect(t.accountId).toBe("acc_Dhk2qDbmu6FwZH");
    expect(t.publicToken).toBe("rzp_test_oauth_9xu1rkZqoXlClS");
    expect(t.accessExpiresAt.getTime()).toBe(NOW.getTime() + 7862400 * 1000);
    expect(t.refreshExpiresAt.getTime()).toBeGreaterThan(t.accessExpiresAt.getTime());
    expect(publicTokenMode(t.publicToken)).toBe("test");
    expect(publicTokenMode("rzp_live_oauth_abcdef123")).toBe("live");
  });

  it.each([
    ["not an object", null],
    ["no access token", { ...TOKEN_JSON, access_token: undefined }],
    ["short access token", { ...TOKEN_JSON, access_token: "short" }],
    ["no refresh token", { ...TOKEN_JSON, refresh_token: "" }],
    ["a platform key as the public token", { ...TOKEN_JSON, public_token: "rzp_live_abcdefghijkl" }],
    ["a malformed account id", { ...TOKEN_JSON, razorpay_account_id: "acct_1" }],
    ["no account id", { ...TOKEN_JSON, razorpay_account_id: undefined }],
    ["zero expiry", { ...TOKEN_JSON, expires_in: 0 }],
    ["string expiry", { ...TOKEN_JSON, expires_in: "7862400" }],
  ])("rejects %s", (_name, body) => {
    expect(() => parseTokenResponse(body, NOW)).toThrow(RazorpayOauthError);
  });
});

describe("token endpoint", () => {
  const cfg = { clientId: "cid", clientSecret: "sec", mode: "test" as const };

  it("exchangeCode posts the code grant and parses the answer", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(TOKEN_JSON), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const t = await exchangeCode(cfg, "the-code", "https://x.test/cb");
    expect(t.accountId).toBe("acc_Dhk2qDbmu6FwZH");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://auth.razorpay.com/token");
    expect(JSON.parse(init.body as string)).toMatchObject({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: "https://x.test/cb",
      mode: "test",
    });
  });

  it("a non-2xx throws a RazorpayOauthError carrying the status and no body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "echoes refresh-token-xyz" }), { status: 400 })),
    );
    await expect(refreshTokens(cfg, "refresh-token-xyz")).rejects.toMatchObject({ status: 400, op: "token.refresh" });
    await refreshTokens(cfg, "refresh-token-xyz").catch((e: Error) => {
      expect(e.message).not.toContain("refresh-token-xyz");
    });
  });

  it("a 200 with a malformed body is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "x" }), { status: 200 })));
    await expect(exchangeCode(cfg, "c", "https://x.test/cb")).rejects.toBeInstanceOf(RazorpayOauthError);
  });

  // Review finding 7: the refresh answer need not repeat the account id or the public token, and
  // the strict code-exchange parser refused it, discarding tokens Razorpay had already rotated.
  it("a refresh answer without razorpay_account_id and public_token is ACCEPTED, those two null", async () => {
    const body: Record<string, unknown> = { ...TOKEN_JSON };
    delete body.razorpay_account_id;
    delete body.public_token;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
    const t = await refreshTokens(cfg, "refresh-token-xyz");
    expect(t).toMatchObject({
      accessToken: TOKEN_JSON.access_token,
      refreshToken: TOKEN_JSON.refresh_token,
      accountId: null,
      publicToken: null,
    });
  });

  it("a transport failure on refresh is outcomeUnknown (Razorpay may have rotated); a 4xx is not", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("timed out", "TimeoutError"); }));
    await expect(refreshTokens(cfg, "r")).rejects.toMatchObject({ outcomeUnknown: true, op: "token.refresh" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    await expect(refreshTokens(cfg, "r")).rejects.toMatchObject({ outcomeUnknown: false, status: 401 });
  });
});

describe("parseRefreshResponse", () => {
  it("keeps the two tokens, nulls a missing or malformed account id / public token, and survives a missing expiry", () => {
    const t = parseRefreshResponse(
      { access_token: TOKEN_JSON.access_token, refresh_token: TOKEN_JSON.refresh_token, razorpay_account_id: "nope", public_token: "rzp_live_platformkey1" },
      NOW,
    );
    expect(t.accountId).toBeNull();
    expect(t.publicToken).toBeNull();
    expect(t.accessExpiresAt.getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("refuses an answer with no tokens, as outcomeUnknown (a rotation we could not read)", () => {
    expect(() => parseRefreshResponse({ refresh_token: TOKEN_JSON.refresh_token }, NOW)).toThrow(
      expect.objectContaining({ outcomeUnknown: true }),
    );
  });
});

describe("isTestModeRefusedHere (finding 6)", () => {
  it("refuses only TEST mode, only in production, and only without the override", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isTestModeRefusedHere("test")).toBe(true);
    expect(isTestModeRefusedHere("live")).toBe(false);
    vi.stubEnv("ALLOW_TEST_RAZORPAY_IN_PROD", "1");
    expect(isTestModeRefusedHere("test")).toBe(false);
    vi.stubEnv("ALLOW_TEST_RAZORPAY_IN_PROD", "");
    vi.stubEnv("NODE_ENV", "development");
    expect(isTestModeRefusedHere("test")).toBe(false);
  });
});
