import crypto from "node:crypto";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/lib/prisma";
import {
  clearIssue,
  disconnect,
  getConnectCreds,
  getConnectionStatus,
  markRevokedByAccount,
  recordIssue,
  saveConnection,
} from "@/lib/razorpay-connect";
import { type OauthTokens } from "@/lib/razorpay-oauth";
import { accessTokenAad, decryptSecret, refreshTokenAad } from "@/lib/secret-box";

/**
 * `RazorpayConnection` against a real Postgres: the refresh lock, the live-account index,
 * disconnect. No `DATABASE_URL` -> the suite skips (CLAUDE.md "Testing"); run it against a
 * throwaway cluster, never `.env.local`:
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:55987/eventsforge DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/razorpay-connect.test.ts --hookTimeout=120000 --testTimeout=30000
 *
 * What a mock cannot show, and this file does: that two callers racing a token that needs
 * renewing produce ONE call to Razorpay (refresh tokens rotate, so a second would present a dead
 * refresh token and lock the host out), and that Postgres, not a read, refuses a second live
 * connection to one Razorpay account.
 */

const TAG = `rzpconnect-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
const NOW = new Date();

let seq = 0;
/** A fresh Razorpay account id per call: one account may be live on only one org. */
function acct(): string {
  return `acc_T${(++seq).toString().padStart(4, "0")}${TAG.replace(/[^A-Za-z0-9]/g, "").slice(-8)}`;
}

function tokens(over: Partial<OauthTokens> & { n?: string } = {}): OauthTokens {
  const n = over.n ?? "orig";
  return {
    accessToken: `access-token-${n}-xxxxxxxx`,
    refreshToken: `refresh-token-${n}-xxxxxxx`,
    publicToken: "rzp_test_oauth_AbCdEf123456",
    accountId: acct(),
    accessExpiresAt: new Date(NOW.getTime() + 60 * 24 * 3600 * 1000),
    refreshExpiresAt: new Date(NOW.getTime() + 170 * 24 * 3600 * 1000),
    ...over,
  };
}

/** Razorpay's token endpoint answering a refresh. */
function tokenResponse(n: string, accountId: string) {
  return {
    token_type: "Bearer",
    expires_in: 7_862_400,
    access_token: `access-token-${n}-xxxxxxxx`,
    refresh_token: `refresh-token-${n}-xxxxxxx`,
    public_token: "rzp_test_oauth_AbCdEf123456",
    razorpay_account_id: accountId,
  };
}

describe.skipIf(!process.env.DATABASE_URL)("razorpay-connect (DB-gated)", () => {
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
    // One delete; the connection hangs off the org by ON DELETE CASCADE.
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.$disconnect();
    vi.unstubAllEnvs();
  }, 60_000);

  it("saveConnection stores ciphertext bound to the org and column; the status DTO has no token", async () => {
    const orgId = await makeOrg();
    const t = tokens();
    const saved = await saveConnection({ orgId, adminId: "adm_1", tokens: t, now: NOW });
    expect(saved).toEqual({ ok: true, mode: "test" });

    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(row.accessTokenEnc).not.toContain("access-token-orig");
    expect(decryptSecret(row.accessTokenEnc!, accessTokenAad(orgId))).toBe("access-token-orig-xxxxxxxx");
    expect(decryptSecret(row.refreshTokenEnc!, refreshTokenAad(orgId))).toBe("refresh-token-orig-xxxxxxx");
    // a ciphertext lifted onto the other column does not decrypt there
    expect(() => decryptSecret(row.accessTokenEnc!, refreshTokenAad(orgId))).toThrow();

    const status = await getConnectionStatus(orgId);
    expect(status).toMatchObject({ connected: true, accountId: t.accountId, mode: "test", issue: null, connectedByAdminId: "adm_1" });
    expect(JSON.stringify(status)).not.toMatch(/token/i);
    expect(JSON.stringify(status)).not.toContain("access-token");

    const creds = await getConnectCreds(orgId);
    expect(creds).toEqual({
      ok: true,
      accountId: t.accountId,
      publicToken: "rzp_test_oauth_AbCdEf123456",
      accessToken: "access-token-orig-xxxxxxxx",
      mode: "test",
    });
  });

  it("an org with no connection is NOT_CONNECTED and status is null", async () => {
    const orgId = await makeOrg();
    expect(await getConnectCreds(orgId)).toEqual({ ok: false, reason: "NOT_CONNECTED" });
    expect(await getConnectionStatus(orgId)).toBeNull();
  });

  it("two concurrent getConnectCreds on an expiring token make exactly ONE refresh call and both get the new token", async () => {
    const orgId = await makeOrg();
    const t = tokens({ accessExpiresAt: new Date(NOW.getTime() + 60_000) }); // inside the 5 minute window, still valid
    expect(await saveConnection({ orgId, adminId: "adm_1", tokens: t, now: NOW })).toMatchObject({ ok: true });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://auth.razorpay.com/token");
      expect(JSON.parse(init?.body as string)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-token-orig-xxxxxxx" });
      // Hold the lock long enough that every other caller is queued behind it.
      await new Promise((r) => setTimeout(r, 400));
      return new Response(JSON.stringify(tokenResponse("rotated", t.accountId)), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const results = await Promise.all(Array.from({ length: 4 }, () => getConnectCreds(orgId)));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r).toMatchObject({ ok: true, accessToken: "access-token-rotated-xxxxxxxx" });
    }
    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(decryptSecret(row.accessTokenEnc!, accessTokenAad(orgId))).toBe("access-token-rotated-xxxxxxxx");
    expect(decryptSecret(row.refreshTokenEnc!, refreshTokenAad(orgId))).toBe("refresh-token-rotated-xxxxxxx");
    expect(row.accessExpiresAt.getTime()).toBeGreaterThan(NOW.getTime() + 30 * 24 * 3600 * 1000);

    // and a later call needs no network at all
    expect(await getConnectCreds(orgId)).toMatchObject({ ok: true, accessToken: "access-token-rotated-xxxxxxxx" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a refresh Razorpay refuses with 400/401 records AUTH; a still-valid token keeps working, an expired one is REFRESH_EXPIRED", async () => {
    const orgId = await makeOrg();
    await saveConnection({
      orgId,
      adminId: "adm_1",
      tokens: tokens({ accessExpiresAt: new Date(NOW.getTime() + 60_000) }),
      now: NOW,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));

    expect(await getConnectCreds(orgId)).toMatchObject({ ok: true, accessToken: "access-token-orig-xxxxxxxx" });
    const flagged = await getConnectionStatus(orgId);
    expect(flagged?.issue).toBe("AUTH");
    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(row.lastIssue).toBe("AUTH");
    expect(row.lastIssueAt).toBeInstanceOf(Date);

    // now actually expired
    await prisma.razorpayConnection.update({ where: { orgId }, data: { accessExpiresAt: new Date(NOW.getTime() - 1000) } });
    expect(await getConnectCreds(orgId)).toEqual({ ok: false, reason: "REFRESH_EXPIRED" });
  });

  it("a 5xx from Razorpay is REFRESH_FAILED (transient) and records no issue", async () => {
    const orgId = await makeOrg();
    await saveConnection({
      orgId,
      adminId: "adm_1",
      tokens: tokens({ accessExpiresAt: new Date(NOW.getTime() - 1000) }),
      now: NOW,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    expect(await getConnectCreds(orgId)).toEqual({ ok: false, reason: "REFRESH_FAILED" });
    expect((await getConnectionStatus(orgId))?.issue).toBeNull();
  });

  it("a refresh that comes back for a DIFFERENT account is refused and writes nothing", async () => {
    const orgId = await makeOrg();
    await saveConnection({
      orgId,
      adminId: "adm_1",
      tokens: tokens({ accountId: "acc_Mismatch0001", accessExpiresAt: new Date(NOW.getTime() - 1000) }),
      now: NOW,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(tokenResponse("evil", "acc_SomeoneElse01")), { status: 200 })));
    expect(await getConnectCreds(orgId)).toEqual({ ok: false, reason: "REFRESH_FAILED" });
    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(decryptSecret(row.accessTokenEnc!, accessTokenAad(orgId))).toBe("access-token-orig-xxxxxxxx");
  });

  it("saveConnection maps a second LIVE connection to one Razorpay account to ACCOUNT_IN_USE, and a disconnect frees it", async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();
    const shared = tokens({ accountId: "acc_SharedAcct001" });

    expect(await saveConnection({ orgId: orgA, adminId: "adm_a", tokens: shared, now: NOW })).toMatchObject({ ok: true });
    expect(await saveConnection({ orgId: orgB, adminId: "adm_b", tokens: shared, now: NOW })).toEqual({
      ok: false,
      reason: "ACCOUNT_IN_USE",
    });
    expect(await prisma.razorpayConnection.findUnique({ where: { orgId: orgB } })).toBeNull();

    // reconnecting the SAME account on the SAME org is an overwrite, not a conflict
    expect(await saveConnection({ orgId: orgA, adminId: "adm_a2", tokens: shared, now: NOW })).toMatchObject({ ok: true });
    expect((await getConnectionStatus(orgA))?.connectedByAdminId).toBe("adm_a2");

    // disconnect A: tokens nulled, revokedAt set, row kept
    const revokeFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", revokeFetch);
    expect(await disconnect(orgA)).toEqual({ ok: true, wasConnected: true });
    expect(revokeFetch).toHaveBeenCalledTimes(2); // refresh token + access token
    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId: orgA } });
    expect(row.revokedAt).toBeInstanceOf(Date);
    expect(row.accessTokenEnc).toBeNull();
    expect(row.refreshTokenEnc).toBeNull();
    expect(await getConnectCreds(orgA)).toEqual({ ok: false, reason: "NOT_CONNECTED" });
    expect((await getConnectionStatus(orgA))?.connected).toBe(false);

    // idempotent
    expect(await disconnect(orgA)).toEqual({ ok: true, wasConnected: false });
    expect(revokeFetch).toHaveBeenCalledTimes(2);

    // the account is free for another org now
    expect(await saveConnection({ orgId: orgB, adminId: "adm_b", tokens: shared, now: NOW })).toMatchObject({ ok: true });

    // and A can reconnect a different account on the same row, clearing its history
    expect(await saveConnection({ orgId: orgA, adminId: "adm_a3", tokens: tokens({ accountId: "acc_OtherAcct0002" }), now: NOW })).toMatchObject({ ok: true });
    const again = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId: orgA } });
    expect(again.revokedAt).toBeNull();
    expect(again.lastIssue).toBeNull();
    expect(again.accountId).toBe("acc_OtherAcct0002");
  });

  it("disconnect still disconnects when Razorpay's revoke call fails", async () => {
    const orgId = await makeOrg();
    await saveConnection({ orgId, adminId: "adm_1", tokens: tokens({ accountId: "acc_RevokeFails01" }), now: NOW });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    expect(await disconnect(orgId)).toEqual({ ok: true, wasConnected: true });
    expect((await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } })).accessTokenEnc).toBeNull();
  });

  it("markRevokedByAccount touches only the live row for that account; a replay changes nothing", async () => {
    const orgId = await makeOrg();
    await saveConnection({ orgId, adminId: "adm_1", tokens: tokens({ accountId: "acc_WebhookRevk01" }), now: NOW });
    expect(await markRevokedByAccount("acc_WebhookRevk01")).toBe(1);
    expect(await markRevokedByAccount("acc_WebhookRevk01")).toBe(0);
    expect(await markRevokedByAccount("acc_NobodyHasThis1")).toBe(0);
    const row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(row.revokedAt).toBeInstanceOf(Date);
    expect(row.accessTokenEnc).toBeNull();
  });

  it("recordIssue and clearIssue always write the issue and its timestamp together", async () => {
    const orgId = await makeOrg();
    await saveConnection({ orgId, adminId: "adm_1", tokens: tokens({ accountId: "acc_IssueFlags001" }), now: NOW });

    await recordIssue(orgId, "ACCOUNT");
    let row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(row.lastIssue).toBe("ACCOUNT");
    expect(row.lastIssueAt).toBeInstanceOf(Date);
    expect((await getConnectionStatus(orgId))?.issue).toBe("ACCOUNT");

    await clearIssue(orgId);
    row = await prisma.razorpayConnection.findUniqueOrThrow({ where: { orgId } });
    expect(row.lastIssue).toBeNull();
    expect(row.lastIssueAt).toBeNull();
  });
});
