import crypto from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import { renewIfRefreshExpiring, saveConnection } from "@/lib/razorpay-connect";
import { type OauthTokens } from "@/lib/razorpay-oauth";
import { CONNECTION_RENEW_WINDOW_MS, reconcileOrders } from "@/lib/reconcile";
import { decryptSecret, refreshTokenAad } from "@/lib/secret-box";

/**
 * The refresh-token renewal sweep (PLAN-RAZORPAY-CONNECT.md, optional fifth sweep), against a
 * real Postgres and the real secret box. Only Razorpay's token endpoint is stubbed.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:55987/eventsforge DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/razorpay-connect-renewal.test.ts --hookTimeout=120000 --testTimeout=30000
 *
 * The property that matters: refresh tokens ROTATE, so two renewals racing each other must make
 * ONE call to Razorpay. A second would present the refresh token the first just killed, and the
 * host would be locked out — the opposite of what a renewal is for.
 */

const TAG = `rzprenew-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const DAY = 86_400_000;

let seq = 0;
function acct(): string {
  return `acc_R${(++seq).toString().padStart(4, "0")}${TAG.replace(/[^A-Za-z0-9]/g, "").slice(-8)}`;
}

function tokens(over: Partial<OauthTokens> = {}): OauthTokens {
  const now = Date.now();
  return {
    accessToken: "access-token-orig-xxxxxxxx",
    refreshToken: "refresh-token-orig-xxxxxxx",
    publicToken: "rzp_test_oauth_RenewFixture01",
    accountId: acct(),
    // The access token is fine for weeks: only the REFRESH token's age makes this due.
    accessExpiresAt: new Date(now + 60 * DAY),
    refreshExpiresAt: new Date(now + 10 * DAY),
    ...over,
  };
}

function tokenResponse(accountId: string) {
  return {
    token_type: "Bearer",
    expires_in: 7_862_400,
    access_token: "access-token-renewed-xxxxxxx",
    refresh_token: "refresh-token-renewed-xxxxxx",
    public_token: "rzp_test_oauth_RenewFixture01",
    razorpay_account_id: accountId,
  };
}

describe.skipIf(!process.env.DATABASE_URL)("Razorpay connection renewal (DB-gated)", () => {
  const orgIds: string[] = [];

  async function makeOrg(): Promise<string> {
    const slug = `${TAG}-${orgIds.length}`;
    const org = await prisma.organization.create({ data: { name: slug, slug }, select: { id: true } });
    orgIds.push(org.id);
    return org.id;
  }

  beforeAll(() => {
    vi.stubEnv("PAYMENT_KEYS_ENCRYPTION_KEY", crypto.randomBytes(32).toString("base64"));
    vi.stubEnv("RAZORPAY_OAUTH_CLIENT_ID", "test_client_id");
    vi.stubEnv("RAZORPAY_OAUTH_CLIENT_SECRET", "test_client_secret");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
    vi.unstubAllEnvs();
  }, 60_000);

  it("four concurrent renewals of a connection near refresh expiry make ONE Razorpay call", async () => {
    const orgId = await makeOrg();
    const t = tokens();
    expect(await saveConnection({ orgId, adminId: "adm_1", tokens: t })).toMatchObject({ ok: true });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://auth.razorpay.com/token");
      expect(JSON.parse(init?.body as string)).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "refresh-token-orig-xxxxxxx",
      });
      // Hold the row lock long enough that every other caller queues behind it.
      await new Promise((r) => setTimeout(r, 400));
      return new Response(JSON.stringify(tokenResponse(t.accountId)), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const results = await Promise.all(
      Array.from({ length: 4 }, () => renewIfRefreshExpiring(orgId, CONNECTION_RENEW_WINDOW_MS))
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const r of results) expect(r).toMatchObject({ ok: true, accessToken: "access-token-renewed-xxxxxxx" });

    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(decryptSecret(row.refreshTokenEnc!, refreshTokenAad(orgId))).toBe("refresh-token-renewed-xxxxxx");
    expect(row.refreshExpiresAt.getTime()).toBeGreaterThan(Date.now() + 150 * DAY);

    // Renewed: a further call is no longer due and makes no network call.
    await renewIfRefreshExpiring(orgId, CONNECTION_RENEW_WINDOW_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not renew a connection whose refresh token is outside the window", async () => {
    const orgId = await makeOrg();
    await saveConnection({
      orgId,
      adminId: "adm_1",
      tokens: tokens({ refreshExpiresAt: new Date(Date.now() + 100 * DAY) }),
    });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await renewIfRefreshExpiring(orgId, CONNECTION_RENEW_WINDOW_MS);
    expect(result).toMatchObject({ ok: true, accessToken: "access-token-orig-xxxxxxxx" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the reconcile sweep renews a due connection and leaves a fresh one alone", async () => {
    const dueOrg = await makeOrg();
    const freshOrg = await makeOrg();
    const due = tokens();
    await saveConnection({ orgId: dueOrg, adminId: "adm_1", tokens: due });
    await saveConnection({
      orgId: freshOrg,
      adminId: "adm_1",
      tokens: tokens({ refreshExpiresAt: new Date(Date.now() + 120 * DAY) }),
    });

    // Answer only for the due org's account. Any other refresh in the shared database (another
    // test file's fixture) gets a 503 and is simply not counted as renewed.
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { refresh_token?: string };
      if (body.refresh_token !== "refresh-token-orig-xxxxxxx") return new Response("{}", { status: 503 });
      return new Response(JSON.stringify(tokenResponse(due.accountId)), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await reconcileOrders({
      skip: {
        payments: true,
        connectedPayments: true,
        deliveries: true,
        upiClaims: true,
        abandonedPromos: true,
      },
    });
    expect(result.connectionsRenewed).toBeGreaterThanOrEqual(1);

    const dueRow = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId: dueOrg } });
    expect(dueRow.refreshExpiresAt.getTime()).toBeGreaterThan(Date.now() + 150 * DAY);
    const freshRow = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId: freshOrg } });
    expect(decryptSecret(freshRow.refreshTokenEnc!, refreshTokenAad(freshOrg))).toBe("refresh-token-orig-xxxxxxx");
  });

  it("an expired refresh token is not attempted (it needs a reconnect, not a renewal)", async () => {
    const orgId = await makeOrg();
    await saveConnection({
      orgId,
      adminId: "adm_1",
      tokens: tokens({ refreshExpiresAt: new Date(Date.now() - DAY) }),
    });
    const fetchMock = vi.fn(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await reconcileOrders({
      skip: {
        payments: true,
        connectedPayments: true,
        deliveries: true,
        upiClaims: true,
        abandonedPromos: true,
      },
    });
    expect(result.alerts.some((a) => a.orgId === orgId)).toBe(false);
    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(row.lastIssue).toBeNull();
  });
});
