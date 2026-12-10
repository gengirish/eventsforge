import { queueKind, type QueuedCheckin, type QueuePatch } from "@/lib/scanner-store";

/**
 * The scanner queue's send / classify / drain logic, with every dependency passed in.
 *
 * `use-checkin-queue.ts` owns *when* things happen (timers, the `online` event, React state);
 * this module owns *what* happens: which endpoint an entry goes to, what each server answer
 * means for the entry, and how a drain walks the queue. It touches no IndexedDB, no `window`
 * and no global `fetch` — the store and the transport are arguments — so the rules that decide
 * whether a person's check-in reaches the server can be tested in plain Node
 * (`tests/unit/checkin-queue-flush.test.ts`).
 *
 * ── The classification, which is the whole contract ──────────────────────────
 *
 *   2xx              → `sent`. The server recorded it.
 *   409              → `sent`, keeping *when* and *by whom*. The latch was already closed —
 *                      very often by this same entry on an earlier, interrupted attempt. The
 *                      conditional UPDATE is the arbiter; a replay is success, never an error.
 *   403              → `failed` with the red-path reason (refunded, wrong event, forged).
 *   401 / 408 / 429  → stays `pending`. An expired scanner session or a rate limit says nothing
 *                      about the *ticket*; marking these failed would silently drop real
 *                      check-ins the moment a PIN token lapsed mid-shift.
 *   other 4xx        → `failed`. Permanent; retrying cannot change the answer.
 *   5xx              → stays `pending`, error recorded.
 *   network / abort  → stays `pending`; a drain stops at the first one (the rest would fail the
 *                      same way, each burning a full timeout).
 */

/** What the server said, when it managed to say anything in time. */
export type ServerVerdict =
  | { kind: "confirmed"; checkedInAt: string }
  | { kind: "duplicate"; alreadyCheckedInAt: string | null; by: string }
  | { kind: "rejected"; reason: RejectReason; message: string }
  /**
   * No definitive answer — the entry is still pending. `error` says why when there is a reason
   * worth showing; `transport` is set when the request never produced a response at all.
   */
  | { kind: "queued"; error?: string; transport?: boolean; stop?: boolean };

export type RejectReason = "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE";

/** The subset of the IndexedDB store the drain needs. */
export type SyncStore = {
  listQueue(eventId: string): Promise<QueuedCheckin[]>;
  markQueued(id: string, patch: QueuePatch): Promise<void>;
  purgeSent(eventId: string): Promise<number>;
};

/** The subset of `Response` the classifier reads. A real `Response` satisfies it. */
export type SyncResponse = { ok: boolean; status: number; json(): Promise<unknown> };

export type SyncFetch = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  }
) => Promise<SyncResponse>;

export type SyncDeps = {
  store: SyncStore;
  fetch: SyncFetch;
  /** Auth headers for the scanner session. */
  headers: Record<string, string>;
  /**
   * Entries `recordThenSend()` is still sending (or still deciding the fate of). A drain skips
   * them: it used to pick up a just-written entry and send it a second time — a first scan then
   * came back amber "Already in" against the drain's own commit, and a typed lookup still waiting
   * for its answer was checked in behind a card about to say "Couldn't check" (review 2026-12-09).
   */
  inFlight?: Set<string>;
};

/** How long one drain request may take before it counts as "no answer". */
export const DRAIN_REQUEST_TIMEOUT_MS = 10_000;

/** Statuses that are about the *request* (session, throttling), not about the ticket. */
const TRANSIENT_4XX = new Set([401, 408, 429]);

export function entryUrl(entry: QueuedCheckin): string {
  /*
   * Two endpoints, one drain. The subject is **the coupon** for a meal, not the ticket it hangs
   * off: posting `entry.ticketId` to the coupon route would 404 on every redemption, and the
   * drain would mark a whole service's meals as permanently refused.
   */
  return queueKind(entry) === "meal"
    ? `/api/coupons/${encodeURIComponent(entry.couponId ?? "")}/redeem`
    : `/api/tickets/${encodeURIComponent(entry.ticketId)}/checkin`;
}

export function entryBody(entry: QueuedCheckin): Record<string, string | undefined> {
  // A `code` entry never sends a rebuilt QR: the manifest holds a truncated HMAC, so a payload
  // reconstructed from it would be refused as a forgery.
  return entry.mode === "code"
    ? { eventId: entry.eventId, code: entry.code }
    : { eventId: entry.eventId, qr: entry.qr };
}

type Payload = Record<string, unknown> & { data?: Record<string, unknown> };

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

/**
 * Read *when* and *by whom* off a 409, tolerating every spelling the two routes use.
 *
 * The check-in route answers `alreadyCheckedInAt`/`by` at the top level and may add
 * `code: "ALREADY_CHECKED_IN"` (and possibly nest the detail under `data`); the redeem route
 * answers `alreadyRedeemedAt`/`redeemedAt`/`redeemedBy`. A missing time degrades the amber card
 * from "at 19:42 by Priya" to "already … by Priya", which is a worse card but not a wrong one —
 * and it must never degrade to a crash.
 */
export function readConflict(payload: Payload | null): {
  alreadyCheckedInAt: string | null;
  by: string;
} {
  const p = payload ?? {};
  const d = (p.data ?? {}) as Record<string, unknown>;
  const alreadyCheckedInAt =
    str(p.alreadyCheckedInAt) ??
    str(d.alreadyCheckedInAt) ??
    str(p.checkedInAt) ??
    str(d.checkedInAt) ??
    str(p.alreadyRedeemedAt) ??
    str(p.redeemedAt) ??
    str(d.alreadyRedeemedAt) ??
    str(d.redeemedAt) ??
    null;
  const by =
    str(p.by) ??
    str(d.by) ??
    str(p.checkedInBy) ??
    str(d.checkedInBy) ??
    str(p.redeemedBy) ??
    str(d.redeemedBy) ??
    "a scanner";
  return { alreadyCheckedInAt, by };
}

function transientReason(status: number, payload: Payload | null): string {
  if (status === 401) return "the scanner sign-in has expired — tap Exit and enter the PIN again";
  if (status === 429) return "the server asked us to slow down";
  if (status === 408) return "the server timed out";
  const message = str(payload?.error);
  return message && status < 500 ? message : `server error (${status})`;
}

/** The sentence fragment shown when a request produced no response at all. */
export function describeTransportError(timedOut: boolean, timeoutMs: number): string {
  return timedOut
    ? `the server did not answer within ${Math.round(timeoutMs / 1000)} s`
    : "no connection";
}

/**
 * Send one queue entry and record what came back.
 *
 * The only place a queue entry's status transitions on a server answer. Never throws for a
 * transport failure — that comes back as `queued` with `transport: true` — so a caller cannot
 * accidentally treat "the wifi dropped" as a store error. A *store* failure does throw.
 */
export async function sendEntry(
  deps: SyncDeps,
  entry: QueuedCheckin,
  signal?: AbortSignal
): Promise<ServerVerdict> {
  let res: SyncResponse;
  try {
    res = await deps.fetch(entryUrl(entry), {
      method: "POST",
      headers: { "content-type": "application/json", ...deps.headers },
      body: JSON.stringify(entryBody(entry)),
      signal,
    });
  } catch (err) {
    return {
      kind: "queued",
      transport: true,
      error: err instanceof Error ? err.message : "no connection",
    };
  }

  const payload = (await res.json().catch(() => null)) as Payload | null;
  const attempts = entry.attempts + 1;

  if (res.ok) {
    await deps.store.markQueued(entry.id, { status: "sent", attempts });
    // `checkedInAt` from the door route, `redeemedAt` from the redeem route — the server's clock
    // beats this phone's, which may be minutes out.
    return {
      kind: "confirmed",
      checkedInAt: str(payload?.data?.checkedInAt) ?? str(payload?.data?.redeemedAt) ?? entry.scannedAt,
    };
  }

  if (res.status === 409) {
    // `code: "ALREADY_CHECKED_IN"` is the server's explicit name for this; its absence is
    // tolerated, because a 409 from either latch route means the same thing to the queue.
    const { alreadyCheckedInAt, by } = readConflict(payload);
    await deps.store.markQueued(entry.id, {
      status: "sent",
      attempts,
      ...(alreadyCheckedInAt ? { alreadyCheckedInAt } : {}),
      by,
    });
    return { kind: "duplicate", alreadyCheckedInAt, by };
  }

  if (res.status === 403) {
    const raw = str(payload?.reason);
    const reason: RejectReason =
      raw === "REFUNDED" || raw === "WRONG_EVENT" || raw === "BAD_SIGNATURE" ? raw : "BAD_SIGNATURE";
    const message = str(payload?.error) ?? "This ticket was refused.";
    await deps.store.markQueued(entry.id, {
      status: "failed",
      attempts,
      rejectedReason: reason,
      error: message,
    });
    return { kind: "rejected", reason, message };
  }

  if (TRANSIENT_4XX.has(res.status) || res.status >= 500) {
    const error = transientReason(res.status, payload);
    await deps.store.markQueued(entry.id, { attempts, error });
    // A lapsed session or a throttle applies to every entry behind this one, so a drain stops.
    return { kind: "queued", error, stop: TRANSIENT_4XX.has(res.status) };
  }

  const message = str(payload?.error) ?? `Refused (${res.status})`;
  await deps.store.markQueued(entry.id, { status: "failed", attempts, error: message });
  return { kind: "rejected", reason: "BAD_SIGNATURE", message };
}

export type DrainResult = {
  /** Set when nothing was attempted because the device reports itself offline. */
  skipped: "offline" | null;
  attempted: number;
  sent: number;
  failed: number;
  /** Entries still pending once the drain finished (re-read from the store). */
  pending: number;
  /** Why something was left pending, if anything was for a transient reason. */
  transientError: string | null;
  /** The drain gave up before the end of the queue (network error, timeout, lapsed session). */
  stoppedEarly: boolean;
};

/**
 * Walk the pending entries oldest-first and send each one.
 *
 * Oldest-first by `scannedAt`, not by store key order: the server keeps the *first* check-in's
 * time, so a queue replayed out of order would still be correct, but an operator watching the
 * counter fall expects the queue to empty in the order people walked in.
 *
 * Every request carries its own timeout. A drain request with none is how a captive portal
 * that accepts the connection and never answers leaves the queue "draining" for ever, with the
 * header claiming everything is fine.
 */
export async function drainQueue(
  deps: SyncDeps & {
    eventId: string;
    timeoutMs?: number;
    isOnline?: () => boolean;
  }
): Promise<DrainResult> {
  const timeoutMs = deps.timeoutMs ?? DRAIN_REQUEST_TIMEOUT_MS;
  const result: DrainResult = {
    skipped: null,
    attempted: 0,
    sent: 0,
    failed: 0,
    pending: 0,
    transientError: null,
    stoppedEarly: false,
  };

  const countPending = async () =>
    (await deps.store.listQueue(deps.eventId)).filter((q) => q.status === "pending").length;

  if (deps.isOnline && !deps.isOnline()) {
    result.skipped = "offline";
    result.pending = await countPending();
    return result;
  }

  const queue = (await deps.store.listQueue(deps.eventId))
    .filter((q) => q.status === "pending")
    .sort((a, b) => a.scannedAt.localeCompare(b.scannedAt) || a.id.localeCompare(b.id));

  for (const entry of queue) {
    // Asked per entry, not once at listing time: a live send can start while this loop runs.
    if (deps.inFlight?.has(entry.id)) continue;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let verdict: ServerVerdict;
    try {
      result.attempted += 1;
      verdict = await sendEntry(deps, entry, controller.signal);
    } finally {
      clearTimeout(timer);
    }

    if (verdict.kind === "confirmed" || verdict.kind === "duplicate") {
      result.sent += 1;
      continue;
    }
    if (verdict.kind === "rejected") {
      result.failed += 1;
      continue;
    }

    // Still pending.
    if (verdict.transport) {
      result.transientError = describeTransportError(timedOut, timeoutMs);
      result.stoppedEarly = true;
      break;
    }
    result.transientError = verdict.error ?? "server error";
    if (verdict.stop) {
      result.stoppedEarly = true;
      break;
    }
  }

  await deps.store.purgeSent(deps.eventId);
  result.pending = await countPending();
  return result;
}

/** How soon a drain follows a scan that could not be confirmed live. */
export const RETRY_SOON_MS = 2_500;
const RETRY_BASE_MS = 3_000;
const RETRY_CAP_MS = 30_000;

/**
 * How long to wait before the next automatic retry, after `failures` consecutive drains that
 * left something pending for a transient reason. 3 s → 6 s → 12 s → 24 s → 30 s cap.
 */
export function retryDelayMs(failures: number): number {
  if (failures <= 0) return RETRY_SOON_MS;
  return Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_CAP_MS);
}

/** What the header knows about sync health. Mirrored into `QueueState`. */
export type SyncStatus = {
  lastError: string | null;
  lastSyncAt: string | null;
  failedAttempts: number;
};

/**
 * Fold one finished drain into the sync status, and say when to try again.
 *
 * - A drain that left something pending for a transient reason sets `lastError`, counts a
 *   consecutive failure and backs off.
 * - A drain with no transient failure **clears** `lastError` and resets the count — the header's
 *   "Couldn't sync" must not outlive the problem it describes.
 * - `lastSyncAt` moves only when something was actually delivered.
 * - `retryInMs` is null when nothing is pending; otherwise "soon" (the drain merely raced a new
 *   scan) or the backoff. The caller still checks it is online before scheduling.
 */
export function nextSyncStatus(
  prev: SyncStatus,
  result: Pick<DrainResult, "attempted" | "pending" | "transientError">,
  now: string
): SyncStatus & { retryInMs: number | null } {
  const transient = result.transientError;
  const failedAttempts = transient ? prev.failedAttempts + 1 : 0;
  return {
    lastError: transient,
    failedAttempts,
    lastSyncAt: result.attempted > 0 && !transient ? now : prev.lastSyncAt,
    retryInMs:
      result.pending > 0 ? (transient ? retryDelayMs(failedAttempts) : RETRY_SOON_MS) : null,
  };
}

/**
 * What the amber card says when this device's own queue already holds the subject.
 *
 * `at` prefers the server's time from an earlier 409 (the original check-in, possibly at another
 * door) over this phone's own `scannedAt`. `by` falls back to the session label — the name the
 * operator typed at sign-in, which is also what the server records for a PIN scanner — and only
 * then to "this scanner". `unsynced` is true while the entry has not reached the server, so the
 * card can say so rather than imply the server agrees.
 */
export function localDuplicateEvidence(
  seen: QueuedCheckin,
  sessionLabel?: string | null
): { at: string; by: string; unsynced: boolean } {
  return {
    at: seen.alreadyCheckedInAt ?? seen.scannedAt,
    by: seen.by || sessionLabel || "this scanner",
    unsynced: seen.status === "pending",
  };
}

/**
 * Make the entry durable, then give the server a bounded chance to answer.
 *
 * `write` runs **first and unconditionally** — before the online check, before any fetch. That
 * ordering is the whole durability guarantee: a tab killed mid-request still has the record.
 *
 * `onUnanswered` decides what an entry with no answer becomes:
 *
 * - `"admit"` — the screen is about to show green on local evidence, so the entry is flagged
 *   `admittedLocally` and stays pending for the drain. Only these can later become a
 *   post-flush rejection.
 * - `"abandon"` — the screen has **no** local evidence to show (a typed code this phone's list
 *   does not contain), so it cannot admit anyone. The entry is marked `failed` so a background
 *   drain never checks in somebody the screen did not let through.
 */
export async function recordThenSend(
  deps: SyncDeps & { isOnline?: () => boolean },
  write: () => Promise<QueuedCheckin>,
  opts: { waitMs: number; onUnanswered: "admit" | "abandon" }
): Promise<{ entry: QueuedCheckin; verdict: ServerVerdict; answered: boolean }> {
  const entry = await write();
  // Claimed before the first await after the write, so no drain can list it in between.
  deps.inFlight?.add(entry.id);
  try {
    return await sendOnce(deps, entry, opts);
  } finally {
    // Released only once the entry's fate is written (queued for the drain, or abandoned).
    deps.inFlight?.delete(entry.id);
  }
}

async function sendOnce(
  deps: SyncDeps & { isOnline?: () => boolean },
  entry: QueuedCheckin,
  opts: { waitMs: number; onUnanswered: "admit" | "abandon" }
): Promise<{ entry: QueuedCheckin; verdict: ServerVerdict; answered: boolean }> {
  const unanswered = async (error?: string) => {
    if (opts.onUnanswered === "admit") {
      await deps.store.markQueued(entry.id, { admittedLocally: true });
    } else {
      await deps.store.markQueued(entry.id, {
        status: "failed",
        error: error ?? "No answer from the server — not admitted.",
      });
    }
    return { entry, verdict: { kind: "queued" } as ServerVerdict, answered: false };
  };

  if (deps.isOnline && !deps.isOnline()) return unanswered("Offline — not admitted.");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.waitMs);
  try {
    const verdict = await sendEntry(deps, entry, controller.signal);
    if (verdict.kind === "queued") return unanswered(verdict.error);
    return { entry, verdict, answered: true };
  } finally {
    clearTimeout(timer);
  }
}
