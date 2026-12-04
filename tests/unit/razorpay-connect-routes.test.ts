import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Razorpay Connect routes (PLAN-RAZORPAY-CONNECT.md, "Routes: ef-api").
 *
 * Auth, Prisma and the connection store are replaced; the redirect wrapper, the state HMAC
 * (`createState` / `verifyState`), the schemas and `withApiErrors` are the real ones, so a
 * tampered state is judged by the real verifier.
 */

const h = vi.hoisted(() => ({
  session: { adminId: "admin_1", orgId: "org_A", role: "OWNER" as string },
  saveConnection: vi.fn(),
  disconnect: vi.fn(),
  getConnectionStatus: vi.fn(),
  exchangeCode: vi.fn(),
  eventCount: vi.fn(),
  eventFindFirst: vi.fn(),
  eventUpdate: vi.fn(),
  ticketCount: vi.fn(),
  orgFindUnique: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async (min: string) => {
      if (h.session.role === "NONE") {
        throw new actual.AuthError("NO_ADMIN", 403, "No organization");
      }
      if (min === "OWNER" && h.session.role !== "OWNER") {
        throw new actual.AuthError("FORBIDDEN", 403, "Forbidden");
      }
      return { ...h.session, email: "o@example.com", clerkUserId: "u1" };
    },
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    event: { count: h.eventCount, findFirst: h.eventFindFirst, update: h.eventUpdate },
    ticketType: { count: h.ticketCount },
    organization: { findUnique: h.orgFindUnique },
  },
}));

vi.mock("@/lib/razorpay-connect", () => ({
  saveConnection: h.saveConnection,
  disconnect: h.disconnect,
  getConnectionStatus: h.getConnectionStatus,
}));

vi.mock("@/lib/razorpay-oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/razorpay-oauth")>();
  return { ...actual, exchangeCode: h.exchangeCode };
});

import { OAUTH_STATE_COOKIE, createState } from "@/lib/razorpay-oauth";
import { toOrgDto } from "@/app/api/_dto";
import { loadRazorpayConnectDto } from "@/lib/razorpay-connect-dto";

const ENV_KEYS = [
  "RAZORPAY_OAUTH_CLIENT_ID",
  "RAZORPAY_OAUTH_CLIENT_SECRET",
  "PAYMENT_KEYS_ENCRYPTION_KEY",
  "RAZORPAY_OAUTH_STATE_SECRET",
  "NEXT_PUBLIC_APP_URL",
] as const;

function configure() {
  process.env.RAZORPAY_OAUTH_CLIENT_ID = "client_id";
  process.env.RAZORPAY_OAUTH_CLIENT_SECRET = "client_secret";
  process.env.PAYMENT_KEYS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.RAZORPAY_OAUTH_STATE_SECRET = "state-secret-for-tests";
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.test";
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  configure();
  h.session.role = "OWNER";
  h.session.orgId = "org_A";
  // The plan is stated, never inherited: an org row with no `plan` reads as FREE, which refuses
  // Razorpay Connect (src/lib/plan-limits.ts) one step before every rail check this file exists
  // to test. PRO is unlimited, so the plan check passes without touching anything else.
  h.orgFindUnique.mockResolvedValue({ plan: "PRO" });
});

const SETTINGS = "https://app.example.test/dashboard/settings?razorpay=";
const location = (res: Response) => res.headers.get("location");
const cookieCleared = (res: Response) => {
  const set = res.headers.get("set-cookie") ?? "";
  return set.includes(`${OAUTH_STATE_COOKIE}=;`) && /max-age=0/i.test(set);
};

async function connectGet() {
  const route = await import("@/app/api/org/razorpay/connect/route");
  return route.GET(
    new NextRequest("http://localhost/api/org/razorpay/connect", {
      headers: { "x-real-ip": `10.0.0.${Math.floor(Math.random() * 250)}` },
    })
  );
}

async function callbackGet(query: string, nonce?: string) {
  const route = await import("@/app/api/org/razorpay/callback/route");
  return route.GET(
    new NextRequest(`http://localhost/api/org/razorpay/callback?${query}`, {
      headers: {
        "x-real-ip": `10.1.0.${Math.floor(Math.random() * 250)}`,
        ...(nonce ? { cookie: `${OAUTH_STATE_COOKIE}=${nonce}` } : {}),
      },
    })
  );
}

const TOKENS = { accountId: "acc_ABCDEF123456" };

describe("GET /api/org/razorpay/connect", () => {
  it("redirects a non-owner back with owner_only", async () => {
    h.session.role = "MANAGER";
    const res = await connectGet();
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`${SETTINGS}owner_only`);
  });

  it("answers not_configured when the OAuth app or encryption key is missing", async () => {
    delete process.env.RAZORPAY_OAUTH_CLIENT_ID;
    const res = await connectGet();
    expect(location(res)).toBe(`${SETTINGS}not_configured`);

    configure();
    delete process.env.PAYMENT_KEYS_ENCRYPTION_KEY;
    const res2 = await connectGet();
    expect(location(res2)).toBe(`${SETTINGS}not_configured`);
  });

  it("303s to Razorpay with an httpOnly, path-scoped nonce cookie", async () => {
    const res = await connectGet();
    expect(res.status).toBe(303);
    expect(location(res)).toMatch(/^https:\/\/auth\.razorpay\.com\/authorize\?/);
    const set = res.headers.get("set-cookie") ?? "";
    expect(set).toContain(`${OAUTH_STATE_COOKIE}=`);
    expect(set).toMatch(/httponly/i);
    expect(set).toMatch(/samesite=lax/i);
    expect(set).toContain("Path=/api/org/razorpay");
  });
});

describe("GET /api/org/razorpay/callback", () => {
  it("tampered state -> invalid_state, nothing stored, cookie cleared", async () => {
    const minted = createState("org_A")!;
    const res = await callbackGet(`code=abc&state=${minted.state}x`, minted.nonce);
    expect(location(res)).toBe(`${SETTINGS}invalid_state`);
    expect(h.exchangeCode).not.toHaveBeenCalled();
    expect(h.saveConnection).not.toHaveBeenCalled();
    expect(cookieCleared(res)).toBe(true);
  });

  it("a state without this browser's nonce -> invalid_state", async () => {
    const minted = createState("org_A")!;
    const res = await callbackGet(`code=abc&state=${minted.state}`, "some-other-nonce");
    expect(location(res)).toBe(`${SETTINGS}invalid_state`);
    expect(h.saveConnection).not.toHaveBeenCalled();
  });

  it("Razorpay's error param -> denied", async () => {
    const minted = createState("org_A")!;
    const res = await callbackGet(`error=access_denied&state=${minted.state}`, minted.nonce);
    expect(location(res)).toBe(`${SETTINGS}denied`);
    expect(h.saveConnection).not.toHaveBeenCalled();
  });

  it("another org's state -> owner_only, saveConnection not called", async () => {
    const minted = createState("org_B")!; // flow started for org B ...
    const res = await callbackGet(`code=abc&state=${minted.state}`, minted.nonce); // ... session is org A
    expect(location(res)).toBe(`${SETTINGS}owner_only`);
    expect(h.exchangeCode).not.toHaveBeenCalled();
    expect(h.saveConnection).not.toHaveBeenCalled();
  });

  it("a non-owner finishing the flow -> owner_only, nothing stored", async () => {
    h.session.role = "MANAGER";
    const minted = createState("org_A")!;
    const res = await callbackGet(`code=abc&state=${minted.state}`, minted.nonce);
    expect(location(res)).toBe(`${SETTINGS}owner_only`);
    expect(h.saveConnection).not.toHaveBeenCalled();
  });

  it("ACCOUNT_IN_USE -> account_in_use", async () => {
    h.exchangeCode.mockResolvedValue(TOKENS);
    h.saveConnection.mockResolvedValue({ ok: false, reason: "ACCOUNT_IN_USE" });
    const minted = createState("org_A")!;
    const res = await callbackGet(`code=abc&state=${minted.state}`, minted.nonce);
    expect(location(res)).toBe(`${SETTINGS}account_in_use`);
    expect(cookieCleared(res)).toBe(true);
  });

  it("success -> connected, org and admin taken from the session, cookie cleared", async () => {
    h.exchangeCode.mockResolvedValue(TOKENS);
    h.saveConnection.mockResolvedValue({ ok: true, mode: "test" });
    const minted = createState("org_A")!;
    const res = await callbackGet(`code=abc&state=${minted.state}`, minted.nonce);
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`${SETTINGS}connected`);
    expect(cookieCleared(res)).toBe(true);
    expect(h.saveConnection).toHaveBeenCalledWith({
      orgId: "org_A",
      adminId: "admin_1",
      tokens: TOKENS,
    });
  });

  it("a thrown exchange failure is a redirect with `error`, never JSON, and logs no code", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.exchangeCode.mockRejectedValue(new Error("Razorpay OAuth token failed with HTTP 400"));
    const minted = createState("org_A")!;
    const res = await callbackGet(`code=SECRETCODE&state=${minted.state}`, minted.nonce);
    expect(res.status).toBe(303);
    expect(location(res)).toBe(`${SETTINGS}error`);
    expect(cookieCleared(res)).toBe(true);
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toContain("SECRETCODE");
    expect(logged).not.toContain(minted.state);
    spy.mockRestore();
  });
});

describe("DELETE /api/org/razorpay", () => {
  it("is refused 409 CONNECTED_EVENTS_LIVE while a published, unended connected event exists", async () => {
    h.eventCount.mockResolvedValue(2);
    const route = await import("@/app/api/org/razorpay/route");
    const res = await route.DELETE();
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body).toMatchObject({ success: false, code: "CONNECTED_EVENTS_LIVE" });
    expect(body.error).toContain("2 live events");
    expect(h.disconnect).not.toHaveBeenCalled();
    const where = h.eventCount.mock.calls[0][0].where;
    expect(where).toMatchObject({
      orgId: "org_A",
      paymentMode: "RAZORPAY_CONNECT",
      status: "PUBLISHED",
    });
    expect(where.endsAt.gt).toBeInstanceOf(Date);
  });

  it("disconnects when nothing live depends on it", async () => {
    h.eventCount.mockResolvedValue(0);
    h.disconnect.mockResolvedValue({ ok: true, wasConnected: true });
    const route = await import("@/app/api/org/razorpay/route");
    const res = await route.DELETE();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { disconnected: true, wasConnected: true },
    });
    expect(h.disconnect).toHaveBeenCalledWith("org_A");
  });

  it("is 403 for a MANAGER", async () => {
    h.session.role = "MANAGER";
    const route = await import("@/app/api/org/razorpay/route");
    expect((await route.DELETE()).status).toBe(403);
  });
});

describe("PATCH /api/events/[id] — the connected rail", () => {
  const baseEvent = {
    id: "ev1",
    status: "DRAFT",
    startsAt: new Date("2030-01-01T10:00:00Z"),
    endsAt: new Date("2030-01-01T12:00:00Z"),
    publishedAt: null,
    paymentMode: "RAZORPAY_CONNECT",
    registrationClosesAt: null,
    _count: { ticketTypes: 1 },
  };

  async function patch(body: unknown) {
    const route = await import("@/app/api/events/[id]/route");
    return route.PATCH(
      new NextRequest("http://localhost/api/events/ev1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: "ev1" }) }
    );
  }

  it("refuses to publish without a live connection (GATEWAY_NOT_CONNECTED, 409)", async () => {
    h.eventFindFirst.mockResolvedValue(baseEvent);
    h.ticketCount.mockResolvedValue(1);
    h.getConnectionStatus.mockResolvedValue(null);
    const res = await patch({ status: "PUBLISHED" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ success: false, code: "GATEWAY_NOT_CONNECTED" });
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });

  it("in production, refuses to publish on a TEST-mode connection (GATEWAY_TEST_MODE, 409) unless explicitly allowed", async () => {
    // Review finding 6: a test-mode token's Checkout takes fake cards, and the webhook mints real
    // tickets against them.
    h.eventFindFirst.mockResolvedValue(baseEvent);
    h.ticketCount.mockResolvedValue(1);
    h.getConnectionStatus.mockResolvedValue({ connected: true, mode: "test" });
    vi.stubEnv("NODE_ENV", "production");
    try {
      const res = await patch({ status: "PUBLISHED" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ success: false, code: "GATEWAY_TEST_MODE" });
      expect(h.eventUpdate).not.toHaveBeenCalled();

      // A live connection in production is the normal case and reaches the update.
      h.getConnectionStatus.mockResolvedValue({ connected: true, mode: "live" });
      h.eventUpdate.mockRejectedValue(new Error("reached update"));
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      await patch({ status: "PUBLISHED" });
      expect(h.eventUpdate).toHaveBeenCalledTimes(1);

      // The override lets a staging build publish on a test connection.
      h.getConnectionStatus.mockResolvedValue({ connected: true, mode: "test" });
      vi.stubEnv("ALLOW_TEST_RAZORPAY_IN_PROD", "1");
      await patch({ status: "PUBLISHED" });
      expect(h.eventUpdate).toHaveBeenCalledTimes(2);
      spy.mockRestore();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("outside production a TEST-mode connection publishes as before", async () => {
    h.eventFindFirst.mockResolvedValue(baseEvent);
    h.ticketCount.mockResolvedValue(1);
    h.getConnectionStatus.mockResolvedValue({ connected: true, mode: "test" });
    h.eventUpdate.mockRejectedValue(new Error("reached update"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await patch({ status: "PUBLISHED" });
    expect(h.eventUpdate).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("treats a revoked connection as none", async () => {
    h.eventFindFirst.mockResolvedValue(baseEvent);
    h.ticketCount.mockResolvedValue(1);
    h.getConnectionStatus.mockResolvedValue({ connected: false });
    const res = await patch({ status: "PUBLISHED" });
    expect(res.status).toBe(409);
  });

  it("refuses moving an already-PUBLISHED event onto the rail without a connection", async () => {
    h.eventFindFirst.mockResolvedValue({ ...baseEvent, status: "PUBLISHED", paymentMode: "GATEWAY" });
    h.getConnectionStatus.mockResolvedValue(null);
    const res = await patch({ paymentMode: "RAZORPAY_CONNECT" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("GATEWAY_NOT_CONNECTED");
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });

  it("does not re-check an unrelated edit of an already-live connected event", async () => {
    h.eventFindFirst.mockResolvedValue({ ...baseEvent, status: "PUBLISHED" });
    h.eventUpdate.mockRejectedValue(new Error("reached update"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await patch({ title: "Renamed" });
    expect(h.getConnectionStatus).not.toHaveBeenCalled();
    expect(h.eventUpdate).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("lets a DRAFT name the rail before connecting", async () => {
    h.eventFindFirst.mockResolvedValue({ ...baseEvent, paymentMode: "GATEWAY" });
    h.eventUpdate.mockRejectedValue(new Error("reached update"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await patch({ paymentMode: "RAZORPAY_CONNECT" });
    expect(h.getConnectionStatus).not.toHaveBeenCalled();
    expect(h.eventUpdate).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("the org DTO", () => {
  const org = {
    id: "org_A",
    name: "Org",
    slug: "org",
    about: null,
    logoUrl: null,
    website: null,
    supportEmail: null,
    supportPhone: null,
    verified: false,
    createdAt: new Date(),
    collectionVpa: null,
    collectionVpaName: null,
    defaultPaymentMode: "GATEWAY",
    brandColor: null,
    platformFeeBps: 300,
    platformFeeFlatPaise: 300,
    feeBearer: "BUYER",
    payoutAccountName: null,
    payoutAccountLast4: null,
    payoutIfsc: null,
    payoutVpa: null,
  } as never;

  const status = {
    connected: true,
    accountId: "acc_ABCDEF123456",
    mode: "test",
    issue: null,
    refreshExpiresAt: new Date("2031-01-01T00:00:00Z"),
    connectedAt: new Date("2030-01-01T00:00:00Z"),
    connectedByAdminId: "admin_1",
  };

  function keys(o: unknown, out: string[] = []): string[] {
    if (o && typeof o === "object") {
      for (const [k, v] of Object.entries(o)) {
        out.push(k);
        keys(v, out);
      }
    }
    return out;
  }

  it("carries no token-like key anywhere, even if the status row had one", async () => {
    h.getConnectionStatus.mockResolvedValue({
      ...status,
      accessTokenEnc: "enc",
      refreshTokenEnc: "enc",
    });
    const dto = toOrgDto(org, true, await loadRazorpayConnectDto("org_A", true));
    expect(keys(dto).filter((k) => /token/i.test(k))).toEqual([]);
    expect(JSON.stringify(dto)).not.toContain("enc");
    expect(dto.razorpayConnect).toEqual({
      configured: true,
      connected: true,
      accountId: "acc_ABCDEF123456",
      mode: "test",
      issue: null,
      refreshExpiresAt: "2031-01-01T00:00:00.000Z",
      connectedAt: "2030-01-01T00:00:00.000Z",
      connectedByAdminId: "admin_1",
    });
  });

  it("hides the detail below OWNER but keeps configured/connected", async () => {
    h.getConnectionStatus.mockResolvedValue(status);
    const dto = await loadRazorpayConnectDto("org_A", false);
    expect(dto).toEqual({
      configured: true,
      connected: true,
      accountId: null,
      mode: null,
      issue: null,
      refreshExpiresAt: null,
      connectedAt: null,
      connectedByAdminId: null,
    });
  });

  it("is all nulls and configured:false when the org never connected and the platform is unset", async () => {
    delete process.env.RAZORPAY_OAUTH_CLIENT_ID;
    h.getConnectionStatus.mockResolvedValue(null);
    expect(await loadRazorpayConnectDto("org_A", true)).toEqual({
      configured: false,
      connected: false,
      accountId: null,
      mode: null,
      issue: null,
      refreshExpiresAt: null,
      connectedAt: null,
      connectedByAdminId: null,
    });
  });
});
