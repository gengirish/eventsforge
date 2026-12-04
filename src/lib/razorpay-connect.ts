import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import {
  type OauthMode,
  type OauthTokens,
  type RefreshedTokens,
  publicTokenMode,
  RazorpayOauthError,
  razorpayOauthConfig,
  refreshTokens,
  revokeToken,
} from "@/lib/razorpay-oauth";
import {
  accessTokenAad,
  decryptSecret,
  encryptSecret,
  isSecretBoxConfigured,
  refreshTokenAad,
} from "@/lib/secret-box";

/**
 * The organizer's Razorpay connection: credentials at rest, refresh, disconnect, issue flags.
 *
 * PLAN-RAZORPAY-CONNECT.md, "Server modules". One `RazorpayConnection` row per organization.
 * Every function here either returns a typed result or swallows-and-logs; none of them throws
 * into a payment path.
 *
 * ── Rules ─────────────────────────────────────────────────────────────────────
 *
 *   - Tokens are never logged, and leave this module only as `getConnectCreds().accessToken`
 *     to a server caller. `getConnectionStatus()` is the shape safe to put in a DTO.
 *   - Refresh tokens ROTATE: a refresh kills the old refresh token. Two concurrent refreshes
 *     would both present the same one and the loser locks the host out until they reconnect, so
 *     the refresh runs inside a transaction that takes `SELECT ... FOR UPDATE` on the
 *     connection row and RE-READS after the lock. The network call happens inside that
 *     transaction on purpose. This is not the payment lock window (`consumeHold()` on a
 *     `TicketType`); it locks one org's connection row and nothing a buyer needs.
 *   - A live row has both token columns; a revoked row has neither. `lastIssue` and
 *     `lastIssueAt` are always written together. All three are CHECKs in the database too.
 */

/** Renew the access token once it has less than this left. */
const ACCESS_REFRESH_WINDOW_MS = 5 * 60 * 1000;

/** The refresh makes a network call under a row lock: leave room past its own 8 s cap. */
const REFRESH_TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;

/**
 * After a transient refresh failure, do not try again for this long.
 *
 * During a Razorpay auth outage every checkout, confirm, capture and refund for an org whose token
 * is due would otherwise take the row lock AND spend up to 8 s on a network call that is going to
 * fail, one caller after another, each holding a pooled connection for the whole wait: the pool
 * starves and unrelated pages fail with it. Inside the window `refreshUnderLock()` answers
 * `REFRESH_FAILED` at once, which `getConnectCreds()` already turns into "use the old access token
 * while it is still valid".
 *
 * Per instance and in memory, deliberately: no schema change, and a cold instance simply tries
 * once more, which is the correct behaviour anyway. Not a lock and not a correctness guard: the
 * row lock is still what serializes the refreshes that do happen.
 */
export const REFRESH_BACKOFF_MS = 60_000;
const refreshBackoffUntil = new Map<string, number>();

/** Tests only: forget every backoff window. */
export function resetRefreshBackoffForTests(): void {
  refreshBackoffUntil.clear();
}

export type ConnectIssue = "AUTH" | "ACCOUNT";

export type ConnectCredsFailure = "NOT_CONNECTED" | "NOT_CONFIGURED" | "REFRESH_EXPIRED" | "REFRESH_FAILED";

export type ConnectCreds =
  | {
      ok: true;
      accountId: string;
      /** `rzp_(test|live)_oauth_...`, the Checkout `key`. Public by design. */
      publicToken: string;
      /** Server-only. Never log, never put in a DTO. */
      accessToken: string;
      mode: OauthMode;
    }
  | { ok: false; reason: ConnectCredsFailure };

function needsRefresh(accessExpiresAt: Date, now: Date): boolean {
  return accessExpiresAt.getTime() - now.getTime() < ACCESS_REFRESH_WINDOW_MS;
}

function logName(event: string, orgId: string, err?: unknown, extra: Record<string, unknown> = {}): void {
  // Names and statuses only. Never an error message: a library message can echo a token.
  console.warn(
    JSON.stringify({
      event,
      orgId,
      error: err === undefined ? undefined : err instanceof Error ? err.name : "unknown",
      status: (err as { status?: unknown } | null)?.status ?? undefined,
      ...extra,
    }),
  );
}

type LiveRow = {
  accountId: string;
  mode: string;
  publicToken: string;
  accessTokenEnc: string | null;
  refreshTokenEnc: string | null;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  revokedAt: Date | null;
  lastIssue: string | null;
};

function isLive(row: LiveRow | null): row is LiveRow & { accessTokenEnc: string; refreshTokenEnc: string } {
  return Boolean(row && !row.revokedAt && row.accessTokenEnc && row.refreshTokenEnc);
}

function asMode(mode: string): OauthMode {
  return mode === "live" ? "live" : "test";
}

function credsFrom(row: LiveRow, accessToken: string): ConnectCreds {
  return {
    ok: true,
    accountId: row.accountId,
    publicToken: row.publicToken,
    accessToken,
    mode: asMode(row.mode),
  };
}

/**
 * The organizer's usable Razorpay credentials, refreshed on demand.
 *
 * Failure reasons, and what a caller should do:
 *   - `NOT_CONNECTED`    no row, or revoked. Refuse the cart (`GATEWAY_NOT_CONNECTED`).
 *   - `NOT_CONFIGURED`   this deploy cannot decrypt or refresh (key unset, or rotated).
 *   - `REFRESH_EXPIRED`  the refresh token ran out (or Razorpay refused it as such); the host
 *                        must reconnect. `lastIssue = 'AUTH'` is recorded.
 *   - `REFRESH_FAILED`   Razorpay or the network failed; transient, retry later.
 *
 * A token that needs renewing but whose renewal failed is still returned while it has not
 * actually expired: the old access token works until it does.
 */
export async function getConnectCreds(orgId: string, now: Date = new Date()): Promise<ConnectCreds> {
  const row = await prisma.razorpayConnection.findUnique({ where: { orgId } });
  if (!isLive(row)) return { ok: false, reason: "NOT_CONNECTED" };
  if (!isSecretBoxConfigured()) return { ok: false, reason: "NOT_CONFIGURED" };

  let accessToken: string | null = null;
  try {
    accessToken = decryptSecret(row.accessTokenEnc, accessTokenAad(orgId));
  } catch (err) {
    logName("razorpay_connect_creds_unreadable", orgId, err);
    return { ok: false, reason: "NOT_CONFIGURED" };
  }
  if (!needsRefresh(row.accessExpiresAt, now)) return credsFrom(row, accessToken);

  const refreshed = await refreshUnderLock(orgId, now);
  if (refreshed.ok) return refreshed;
  // Renewal failed. The old token still works until it actually expires.
  if (row.accessExpiresAt.getTime() > now.getTime() && refreshed.reason !== "NOT_CONNECTED") {
    return credsFrom(row, accessToken);
  }
  return refreshed;
}

/**
 * True when a refresh is due: the access token is about to lapse, or (only when the caller asks,
 * via `renewWithinMs`) the REFRESH token is inside that window. Both halves become false once a
 * refresh has happened, because a refresh moves both expiries forward — which is what keeps the
 * re-read-after-lock below from refreshing twice when two callers race.
 */
function refreshDue(
  row: { accessExpiresAt: Date; refreshExpiresAt: Date },
  now: Date,
  renewWithinMs?: number
): boolean {
  if (needsRefresh(row.accessExpiresAt, now)) return true;
  return (
    renewWithinMs !== undefined && row.refreshExpiresAt.getTime() - now.getTime() < renewWithinMs
  );
}

/**
 * Renew a connection whose refresh token expires within `withinMs`, so a host with a quiet season
 * does not silently lose online payments at the 180-day mark (PLAN-RAZORPAY-CONNECT.md, the
 * optional sweep). Same lock, same re-read, same rotation safety as an on-demand refresh; a
 * connection a concurrent caller already renewed is returned as-is, not refreshed again.
 *
 * Unlike `getConnectCreds()` it never falls back to the old access token on failure: the caller is
 * the reconcile sweep, which wants to know that the renewal did not happen.
 */
export async function renewIfRefreshExpiring(
  orgId: string,
  withinMs: number,
  now: Date = new Date()
): Promise<ConnectCreds> {
  const row = await prisma.razorpayConnection.findUnique({ where: { orgId } });
  if (!isLive(row)) return { ok: false, reason: "NOT_CONNECTED" };
  if (!isSecretBoxConfigured()) return { ok: false, reason: "NOT_CONFIGURED" };
  return refreshUnderLock(orgId, now, withinMs);
}

async function refreshUnderLock(orgId: string, now: Date, renewWithinMs?: number): Promise<ConnectCreds> {
  const cfg = razorpayOauthConfig();
  if (!cfg) return { ok: false, reason: "NOT_CONFIGURED" };
  // Fail fast inside the backoff window: no row lock, no network. See `REFRESH_BACKOFF_MS`.
  if ((refreshBackoffUntil.get(orgId) ?? 0) > Date.now()) return { ok: false, reason: "REFRESH_FAILED" };
  const result = await refreshUnderLockOnce(cfg, orgId, now, renewWithinMs);
  if (!result.ok && result.reason === "REFRESH_FAILED") {
    refreshBackoffUntil.set(orgId, Date.now() + REFRESH_BACKOFF_MS);
  } else {
    refreshBackoffUntil.delete(orgId);
  }
  return result;
}

async function refreshUnderLockOnce(
  cfg: NonNullable<ReturnType<typeof razorpayOauthConfig>>,
  orgId: string,
  now: Date,
  renewWithinMs?: number
): Promise<ConnectCreds> {
  try {
    return await prisma.$transaction(async (tx): Promise<ConnectCreds> => {
      await tx.$queryRaw`SELECT 1 FROM "RazorpayConnection" WHERE "orgId" = ${orgId} FOR UPDATE`;
      // Re-read AFTER the lock: another caller may have refreshed while we waited.
      const row = await tx.razorpayConnection.findUnique({ where: { orgId } });
      if (!isLive(row)) return { ok: false, reason: "NOT_CONNECTED" };
      if (!refreshDue(row, now, renewWithinMs)) {
        return credsFrom(row, decryptSecret(row.accessTokenEnc, accessTokenAad(orgId)));
      }
      if (row.refreshExpiresAt.getTime() <= now.getTime()) {
        await tx.razorpayConnection.update({
          where: { orgId },
          data: { lastIssue: "AUTH", lastIssueAt: now },
        });
        return { ok: false, reason: "REFRESH_EXPIRED" };
      }

      let refreshed: RefreshedTokens;
      try {
        refreshed = await refreshTokens(cfg, decryptSecret(row.refreshTokenEnc, refreshTokenAad(orgId)));
      } catch (err) {
        const status = err instanceof RazorpayOauthError ? err.status : null;
        if (err instanceof RazorpayOauthError && err.outcomeUnknown) {
          // Distinct from an ordinary failure: Razorpay may have rotated the refresh token we
          // hold and we never saw the new one, so there is nothing to store. If it did rotate,
          // the next refresh is refused (400) and records AUTH, the truthful "reconnect".
          logName("razorpay_connect_refresh_outcome_unknown", orgId, err);
          return { ok: false, reason: "REFRESH_FAILED" };
        }
        logName("razorpay_connect_refresh_failed", orgId, err);
        if (status === 400 || status === 401) {
          // Razorpay refused the refresh token itself: revoked, expired or already rotated.
          await tx.razorpayConnection.update({
            where: { orgId },
            data: { lastIssue: "AUTH", lastIssueAt: now },
          });
          return { ok: false, reason: "REFRESH_EXPIRED" };
        }
        return { ok: false, reason: "REFRESH_FAILED" };
      }
      // From here the refresh token we sent is DEAD (refresh tokens rotate), so the answer must be
      // stored whatever else it says. Absent fields come from the row: a refresh renews a grant
      // that is scoped to one account and cannot move it.
      const publicToken = refreshed.publicToken ?? row.publicToken;
      const mismatch = refreshed.accountId !== null && refreshed.accountId !== row.accountId;
      if (mismatch) {
        // Stored anyway, under the account the grant was made for, and flagged for a human:
        // discarding these tokens locks the host out for certain, while keeping them costs at
        // worst a reconnect the AUTH flag asks for. Never the account ids themselves in logs.
        logName("razorpay_connect_refresh_account_mismatch", orgId);
      }

      await tx.razorpayConnection.update({
        where: { orgId },
        data: {
          publicToken,
          mode: publicTokenMode(publicToken),
          accessTokenEnc: encryptSecret(refreshed.accessToken, accessTokenAad(orgId)),
          refreshTokenEnc: encryptSecret(refreshed.refreshToken, refreshTokenAad(orgId)),
          accessExpiresAt: refreshed.accessExpiresAt,
          refreshExpiresAt: refreshed.refreshExpiresAt,
          ...(mismatch
            ? // Same statement as the tokens, so the flag cannot be lost to a crash in between.
              { lastIssue: "AUTH", lastIssueAt: now }
            : // A token that works again clears an AUTH flag. ACCOUNT is not ours to clear here.
              row.lastIssue === "AUTH"
              ? { lastIssue: null, lastIssueAt: null }
              : {}),
        },
      });
      return {
        ok: true,
        accountId: row.accountId,
        publicToken,
        accessToken: refreshed.accessToken,
        mode: publicTokenMode(publicToken),
      };
    }, REFRESH_TX_OPTIONS);
  } catch (err) {
    logName("razorpay_connect_refresh_tx_failed", orgId, err);
    return { ok: false, reason: "REFRESH_FAILED" };
  }
}

// --- Save -------------------------------------------------------------

export type SaveConnectionResult =
  | { ok: true; mode: OauthMode }
  | { ok: false; reason: "ACCOUNT_IN_USE" | "NOT_CONFIGURED" };

/** Prisma P2002, or a raw-SQL 23505 surfaced as P2010 / a driver error code. */
function isUniqueViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === "P2002") return true;
    if (err.code === "P2010") {
      const meta = err.meta as { code?: unknown } | undefined;
      return meta?.code === "23505" || /23505/.test(err.message);
    }
  }
  return false;
}

/** True when a P2002 names the per-org unique key rather than the live-account index. */
function isOrgKeyViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") return false;
  const target = (err.meta as { target?: unknown } | undefined)?.target;
  return Array.isArray(target) ? target.includes("orgId") : typeof target === "string" && target.includes("orgId");
}

/**
 * Store a fresh token set for the org: the single per-org row is upserted, so a reconnect
 * overwrites account, tokens and expiries, clears `revokedAt` / `lastIssue`, and restarts
 * `connectedAt`.
 *
 * `ACCOUNT_IN_USE` means another organization holds a LIVE connection to the same Razorpay
 * account (the partial unique index `RazorpayConnection_live_account`, decision D5). It is
 * decided by Postgres, not by a read, so two racing callbacks cannot both store.
 */
export async function saveConnection(input: {
  orgId: string;
  adminId: string;
  tokens: OauthTokens;
  now?: Date;
}): Promise<SaveConnectionResult> {
  if (!isSecretBoxConfigured()) return { ok: false, reason: "NOT_CONFIGURED" };
  const { orgId, adminId, tokens } = input;
  const now = input.now ?? new Date();
  const mode = publicTokenMode(tokens.publicToken);
  const data = {
    accountId: tokens.accountId,
    mode,
    publicToken: tokens.publicToken,
    accessTokenEnc: encryptSecret(tokens.accessToken, accessTokenAad(orgId)),
    refreshTokenEnc: encryptSecret(tokens.refreshToken, refreshTokenAad(orgId)),
    accessExpiresAt: tokens.accessExpiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt,
    connectedByAdminId: adminId,
    connectedAt: now,
    revokedAt: null,
    lastIssue: null,
    lastIssueAt: null,
  };

  // A reconnect to a DIFFERENT account overwrites the old grant's tokens. Read them first, so they
  // can be revoked at Razorpay once the new ones are stored: otherwise the platform keeps a live
  // grant on the old account that nothing in this system can ever revoke again.
  const superseded = await supersededTokens(orgId, tokens.accountId);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await prisma.razorpayConnection.upsert({
        where: { orgId },
        create: { orgId, ...data },
        update: data,
      });
      // After the store, never before: a refused store (ACCOUNT_IN_USE) must leave the old
      // connection working. Best effort and never blocking: `revokeToken()` swallows everything.
      if (superseded) await revokeSuperseded(orgId, superseded);
      return { ok: true, mode };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Two first-time connects for the SAME org raced on the orgId key: the second attempt
      // takes the update path. Anything else is the live-account index.
      if (attempt === 0 && isOrgKeyViolation(err)) continue;
      return { ok: false, reason: "ACCOUNT_IN_USE" };
    }
  }
  return { ok: false, reason: "ACCOUNT_IN_USE" };
}

type SupersededTokens = { refreshToken: string; accessToken: string };

/** The live row's tokens when it is connected to an account OTHER than `nextAccountId`, else null. */
async function supersededTokens(orgId: string, nextAccountId: string): Promise<SupersededTokens | null> {
  try {
    const row = await prisma.razorpayConnection.findUnique({ where: { orgId } });
    if (!isLive(row) || row.accountId === nextAccountId) return null;
    return {
      refreshToken: decryptSecret(row.refreshTokenEnc, refreshTokenAad(orgId)),
      accessToken: decryptSecret(row.accessTokenEnc, accessTokenAad(orgId)),
    };
  } catch (err) {
    // Undecryptable (rotated key) or unreadable: nothing to revoke with. The reconnect proceeds.
    logName("razorpay_connect_supersede_read_failed", orgId, err);
    return null;
  }
}

async function revokeSuperseded(orgId: string, old: SupersededTokens): Promise<void> {
  const cfg = razorpayOauthConfig();
  if (!cfg) return;
  const [refreshOk, accessOk] = await Promise.all([
    revokeToken(cfg, old.refreshToken, "refresh_token"),
    revokeToken(cfg, old.accessToken, "access_token"),
  ]);
  if (!refreshOk || !accessOk) {
    logName("razorpay_connect_supersede_revoke_failed", orgId, undefined, { refreshOk, accessOk });
  }
}

// --- Disconnect / revoke ----------------------------------------------

/**
 * Disconnect from our side: a best-effort revoke at Razorpay, then ONE update that sets
 * `revokedAt` and nulls both token columns together (the CHECK
 * `RazorpayConnection_live_has_tokens` requires it). The row is kept as history.
 *
 * Idempotent: a second call, or a call with no connection, is `{ ok: true, wasConnected: false }`.
 * Whether Razorpay answered the revoke is irrelevant to the outcome.
 *
 * Refusing while a published connected event exists is the ROUTE's job (T4), not this
 * function's: this one only disconnects.
 */
export async function disconnect(orgId: string, now: Date = new Date()): Promise<{ ok: true; wasConnected: boolean }> {
  const row = await prisma.razorpayConnection.findUnique({ where: { orgId } });
  if (!isLive(row)) return { ok: true, wasConnected: false };

  const cfg = razorpayOauthConfig();
  if (cfg && isSecretBoxConfigured()) {
    try {
      await revokeToken(cfg, decryptSecret(row.refreshTokenEnc, refreshTokenAad(orgId)), "refresh_token");
      await revokeToken(cfg, decryptSecret(row.accessTokenEnc, accessTokenAad(orgId)), "access_token");
    } catch (err) {
      // Undecryptable (rotated key): nothing to revoke with. We still disconnect.
      logName("razorpay_connect_revoke_skipped", orgId, err);
    }
  }

  const res = await prisma.razorpayConnection.updateMany({
    where: { orgId, revokedAt: null },
    data: { revokedAt: now, accessTokenEnc: null, refreshTokenEnc: null },
  });
  return { ok: true, wasConnected: res.count > 0 };
}

/**
 * The `account.app.authorization_revoked` webhook: the host revoked us from Razorpay's side.
 * Touches only the LIVE row for that account (history rows are left alone) and never calls
 * Razorpay. Returns how many rows changed; replays change 0.
 *
 * `eventCreatedAt` is the event's own `created_at`. A revocation can only revoke a grant that
 * existed when it happened, so a row connected AFTER it is left alone: Razorpay retries a webhook
 * for up to a day, and a late delivery of an old revocation must not kill the connection the host
 * has made since. Null (the event carried no timestamp) keeps the old behaviour; the caller logs.
 */
export async function markRevokedByAccount(
  accountId: string,
  now: Date = new Date(),
  eventCreatedAt: Date | null = null
): Promise<number> {
  const res = await prisma.razorpayConnection.updateMany({
    where: {
      accountId,
      revokedAt: null,
      ...(eventCreatedAt ? { connectedAt: { lte: eventCreatedAt } } : {}),
    },
    data: { revokedAt: now, accessTokenEnc: null, refreshTokenEnc: null },
  });
  return res.count;
}

// --- Issue flags -------------------------------------------------------

/**
 * Remember that Razorpay refused this org's connection. `AUTH` (HTTP 401): token revoked or
 * expired, reconnect. `ACCOUNT` (HTTP 400/403): most likely KYC not finished. Written with its
 * timestamp in one statement; never throws (called from payment paths).
 */
export async function recordIssue(orgId: string, issue: ConnectIssue, now: Date = new Date()): Promise<void> {
  try {
    await prisma.razorpayConnection.updateMany({
      where: { orgId, revokedAt: null },
      data: { lastIssue: issue, lastIssueAt: now },
    });
  } catch (err) {
    logName("razorpay_connect_record_issue_failed", orgId, err);
  }
}

/** Clear the issue flag after Razorpay accepted a call. A no-op write is skipped. Never throws. */
export async function clearIssue(orgId: string): Promise<void> {
  try {
    await prisma.razorpayConnection.updateMany({
      where: { orgId, revokedAt: null, lastIssue: { not: null } },
      data: { lastIssue: null, lastIssueAt: null },
    });
  } catch (err) {
    logName("razorpay_connect_clear_issue_failed", orgId, err);
  }
}

// --- Status (DTO-safe) --------------------------------------------------

export type ConnectionStatus = {
  /** A live row: not revoked and holding tokens. */
  connected: boolean;
  accountId: string;
  mode: OauthMode;
  issue: ConnectIssue | null;
  refreshExpiresAt: Date;
  connectedAt: Date;
  connectedByAdminId: string;
};

/**
 * What the settings card and `GET /api/org` may show. NEVER a token, encrypted or not.
 * Null when the org has never connected; a revoked row comes back with `connected: false`
 * (history), and its `issue` is whatever was last recorded.
 */
export async function getConnectionStatus(orgId: string): Promise<ConnectionStatus | null> {
  const row = await prisma.razorpayConnection.findUnique({
    where: { orgId },
    select: {
      accountId: true,
      mode: true,
      lastIssue: true,
      refreshExpiresAt: true,
      connectedAt: true,
      connectedByAdminId: true,
      revokedAt: true,
      accessTokenEnc: true,
      refreshTokenEnc: true,
    },
  });
  if (!row) return null;
  return {
    connected: !row.revokedAt && Boolean(row.accessTokenEnc && row.refreshTokenEnc),
    accountId: row.accountId,
    mode: asMode(row.mode),
    issue: row.lastIssue === "AUTH" || row.lastIssue === "ACCOUNT" ? row.lastIssue : null,
    refreshExpiresAt: row.refreshExpiresAt,
    connectedAt: row.connectedAt,
    connectedByAdminId: row.connectedByAdminId,
  };
}
