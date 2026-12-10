"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  acknowledgeRejection,
  countLocal,
  enqueueCheckin,
  enqueueRedemption,
  findLocalCheckin,
  findLocalRedemption,
  listQueue,
  listRejections,
  markQueued,
  pendingCount,
  purgeSent,
  type CheckinMode,
  type QueuedCheckin,
} from "@/lib/scanner-store";
import { authHeaders, type ScannerSession } from "@/components/scan/session";
import {
  DRAIN_REQUEST_TIMEOUT_MS,
  drainQueue,
  nextSyncStatus,
  recordThenSend,
  RETRY_SOON_MS,
  type DrainResult,
  type ServerVerdict,
  type SyncFetch,
  type SyncStatus,
  type SyncStore,
} from "@/components/scan/checkin-sync";

/**
 * Owns the scanner's queue: records every scan locally, then drains to the server whenever the
 * network allows.
 *
 * **One queue, two latches.** A door check-in and a meal redemption are the same shape of fact —
 * a one-shot conditional UPDATE that answers 409 with when and by whom — so they share this
 * queue, this drain and this retention policy. A second queue would be a second place to get
 * the record-before-send ordering right, and the one that got it wrong would be discovered at a
 * food counter with no signal.
 *
 * ── The ordering that matters ────────────────────────────────────────────────
 *
 * Record first, send second — always, even when online. The obvious implementation posts and
 * falls back to the queue on failure, and loses the record whenever the tab is killed
 * mid-request, which is exactly when a struggling phone kills tabs. Here the entry is durable
 * in IndexedDB before any request is made.
 *
 * ── Draining is safe to repeat ───────────────────────────────────────────────
 *
 * Check-in is a conditional `UPDATE ... WHERE checkedInAt IS NULL`, so a redelivered entry is
 * answered with 409 and the *original* check-in time — which is a success from the queue's
 * point of view, not a failure. That is why a 409 marks an entry `sent` rather than `failed`:
 * the door already admitted this person and the server already knows. Retrying it forever
 * would be treating the system working correctly as an error.
 *
 * A 4xx that is not 409 is permanent (a forged code, a ticket refunded while we were offline)
 * and marked `failed`, which stops it consuming retries **and** puts it in front of a human —
 * see `listRejections()`. Network errors leave it `pending`. The full classification, and the
 * drain itself, live in `checkin-sync.ts` so they can be tested without a browser.
 *
 * ── Sync that cannot stall silently ──────────────────────────────────────────
 *
 * Every drain request times out; a scan that ends `queued` asks for a drain ~2.5 s later; and
 * while anything is pending and the device is online, a failed drain is retried on a backoff
 * (3 s → 6 s → 12 s … capped at 30 s). The reason is kept in `lastError` so the header can say
 * "Couldn't sync …" and offer **Sync now**, instead of "1 waiting to sync" for ever.
 */

export type { ServerVerdict };

export type QueueState = {
  pending: number;
  draining: boolean;
  online: boolean;
  rejections: QueuedCheckin[];
  /** Meals this device has recorded. Shown as "served from this phone", never as "remaining". */
  mealsServed: number;
  /**
   * Check-ins this device has recorded (not failed). Shown as "N … on this phone", never as an
   * event-wide total: another door's admissions are invisible to it.
   */
  checkedInHere: number;
  /**
   * Every entry this phone holds for the event, newest last. The progress bar unions these with
   * the server's check-ins from the manifest, so a scan made here counts the moment it is
   * recorded rather than after the next delta.
   */
  entries: QueuedCheckin[];
  /**
   * Why the last drain left entries pending, in words that fit "Couldn't sync N — <this>." Null
   * once a drain completes with nothing left behind for a transient reason.
   */
  lastError: string | null;
  /** When a drain last delivered entries with no transient failure. ISO. */
  lastSyncAt: string | null;
  /** Consecutive drains that ended on a transient failure. Drives the backoff. */
  failedAttempts: number;
};

/**
 * How long a scan waits for the server before the screen commits to a provisional answer.
 *
 * Wait too long and the door stalls on bad wifi, which is the failure this app exists to
 * prevent. This window is **not** what stops a rescan reading green — that is the device's own
 * record, consulted before anything is posted (`admit()` in `scanner-screen.tsx`). It used to
 * be, and in production a round trip measured over two seconds, so every scan timed out to
 * green and so did every rescan. Now an expired window just means the drain confirms it.
 */
const SERVER_WAIT_MS = 900;

/**
 * How long a typed code this phone's list does not contain may wait for the server.
 *
 * Longer than {@link SERVER_WAIT_MS} on purpose: with no local evidence there is no
 * provisional verdict to fall back to, so the choice is between waiting a little longer and
 * saying nothing useful at all.
 */
const LOOKUP_WAIT_MS = 8_000;

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine;
}

/** The real IndexedDB store, in the shape `checkin-sync.ts` takes. */
const STORE: SyncStore = { listQueue, markQueued, purgeSent };

/** The global `fetch`, narrowed to what the sync module needs. Resolved at call time. */
const browserFetch: SyncFetch = (url, init) => fetch(url, init);

export function useCheckinQueue(session: ScannerSession | null) {
  const [state, setState] = useState<QueueState>({
    pending: 0,
    draining: false,
    online: true,
    rejections: [],
    mealsServed: 0,
    checkedInHere: 0,
    entries: [],
    lastError: null,
    lastSyncAt: null,
    failedAttempts: 0,
  });
  // Guards against two drains overlapping — the online listener, the retry timer and the
  // interval can fire together, and a double drain doubles the requests for no benefit.
  const draining = useRef(false);
  /** Entries a live `recordThenSend()` owns; the drain skips them (see `SyncDeps.inFlight`). */
  const inFlight = useRef(new Set<string>());
  // Sync health, held outside state too so the drain computing the next backoff reads the
  // current value rather than a render's snapshot. State mirrors it for the header.
  const status = useRef<SyncStatus>({ lastError: null, lastSyncAt: null, failedAttempts: 0 });
  // One scheduled retry at a time; a sooner request replaces a later one, never the reverse.
  const retryTimer = useRef<number | null>(null);
  const retryDueAt = useRef(0);
  // The latest `drain`, for the retry timer. Written in an effect, never during render.
  const drainRef = useRef<() => Promise<void>>(async () => {});

  const refresh = useCallback(async () => {
    if (!session) return;
    const [pending, rejections, mealsServed, checkedInHere, entries] = await Promise.all([
      pendingCount(session.eventId),
      listRejections(session.eventId),
      countLocal(session.eventId, "meal"),
      countLocal(session.eventId, "checkin"),
      listQueue(session.eventId),
    ]);
    setState((s) => ({ ...s, pending, rejections, mealsServed, checkedInHere, entries }));
  }, [session]);

  const cancelRetry = useCallback(() => {
    if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);
    retryTimer.current = null;
    retryDueAt.current = 0;
  }, []);

  /** Ask for a drain in `ms`, unless one is already due sooner. */
  const scheduleDrain = useCallback((ms: number) => {
    const due = Date.now() + ms;
    if (retryTimer.current !== null && retryDueAt.current <= due) return;
    if (retryTimer.current !== null) window.clearTimeout(retryTimer.current);
    retryDueAt.current = due;
    retryTimer.current = window.setTimeout(() => {
      retryTimer.current = null;
      retryDueAt.current = 0;
      void drainRef.current();
    }, ms);
  }, []);

  /**
   * Send everything pending, then decide when to try again.
   *
   * The old drain could stall silently three ways: no request timeout (a captive portal held it
   * "draining" for ever), a 5xx that left entries pending with nothing on screen, and a
   * 30-second interval as the only retry. Now every request is bounded, the reason is kept in
   * `lastError` for the header, and anything left pending is retried on a backoff for as long as
   * the device reports itself online.
   */
  const drain = useCallback(async () => {
    if (!session || draining.current) return;
    if (!isOnline()) return;

    cancelRetry();
    draining.current = true;
    setState((s) => ({ ...s, draining: true }));

    let result: DrainResult | null = null;
    let storeError: string | null = null;
    try {
      result = await drainQueue({
        store: STORE,
        fetch: browserFetch,
        headers: authHeaders(session),
        eventId: session.eventId,
        timeoutMs: DRAIN_REQUEST_TIMEOUT_MS,
        isOnline,
        inFlight: inFlight.current,
      });
    } catch {
      storeError = "this phone could not read its own queue";
    } finally {
      draining.current = false;
    }

    await refresh().catch(() => undefined);

    if (result?.skipped === "offline") {
      setState((s) => ({ ...s, draining: false }));
      return;
    }

    // A store failure is reported like a transient one: nothing was lost (nothing was read), and
    // the honest thing to show is that sync is not happening.
    const outcome = result ?? { attempted: 0, pending: 1, transientError: storeError };
    const next = nextSyncStatus(status.current, outcome, new Date().toISOString());
    status.current = {
      lastError: next.lastError,
      lastSyncAt: next.lastSyncAt,
      failedAttempts: next.failedAttempts,
    };
    setState((s) => ({ ...s, ...status.current, draining: false }));

    // Anything still pending is retried while there is a network to retry on: soon if the
    // drain merely raced a new scan, on a backoff if something actually failed.
    if (next.retryInMs !== null && isOnline()) scheduleDrain(next.retryInMs);
  }, [session, refresh, cancelRetry, scheduleDrain]);

  useEffect(() => {
    drainRef.current = drain;
  }, [drain]);

  /**
   * Make the entry durable, then give the server a brief chance to overrule the local verdict.
   *
   * The ordering (record first, unconditionally) lives in `recordThenSend()`. What this adds is
   * the follow-up: a scan that ends `queued` asks for a drain a couple of seconds later, rather
   * than waiting for the 30-second backstop while the header says "1 waiting to sync".
   */
  const submit = useCallback(
    async (
      write: (eventId: string) => Promise<QueuedCheckin>,
      opts: { waitMs: number; onUnanswered: "admit" | "abandon" }
    ): Promise<{ verdict: ServerVerdict; answered: boolean }> => {
      if (!session) return { verdict: { kind: "queued" }, answered: false };

      const { verdict, answered } = await recordThenSend(
        { store: STORE, fetch: browserFetch, headers: authHeaders(session), isOnline, inFlight: inFlight.current },
        async () => {
          const entry = await write(session.eventId);
          void refresh();
          return entry;
        },
        opts
      );
      void refresh();
      if (!answered && opts.onUnanswered === "admit" && isOnline()) scheduleDrain(RETRY_SOON_MS);
      return { verdict, answered };
    },
    [session, refresh, scheduleDrain]
  );

  /**
   * Record a check-in.
   *
   * The local manifest check knows whether a ticket is *real*; only the server knows whether it
   * was used at another door. So the screen asks — with a hard deadline, because the
   * alternative is a door that stops moving whenever the wifi does.
   */
  const record = useCallback(
    async (input: {
      ticketId: string;
      mode: CheckinMode;
      qr?: string;
      code?: string;
      name?: string;
    }): Promise<ServerVerdict> => {
      const { verdict } = await submit((eventId) => enqueueCheckin({ eventId, ...input }), {
        waitMs: SERVER_WAIT_MS,
        onUnanswered: "admit",
      });
      return verdict;
    },
    [submit]
  );

  /**
   * A typed code this phone's list does not contain, checked with the server.
   *
   * Not `record()`: there is nothing to show green on, so an unanswered lookup must not become a
   * check-in the drain delivers later behind the operator's back. `answered: false` means the
   * entry was marked failed and nobody was admitted on it.
   */
  const lookupCode = useCallback(
    async (code: string): Promise<{ verdict: ServerVerdict; answered: boolean }> =>
      submit((eventId) => enqueueCheckin({ eventId, ticketId: code, mode: "code", code }), {
        waitMs: LOOKUP_WAIT_MS,
        onUnanswered: "abandon",
      }),
    [submit]
  );

  /**
   * Record a meal redemption, through exactly the same discipline.
   *
   * Not a second implementation: a food counter's phone dies mid-request for the same reasons a
   * door's does, and "it's only a coupon" is how a service ends with no record of who was fed.
   * Everything after the write — the offline short-circuit, the 900 ms server window, the
   * `admittedLocally` flag, the follow-up drain — is shared with check-in.
   */
  const recordRedemption = useCallback(
    async (input: {
      couponId: string;
      ticketId: string;
      mode: CheckinMode;
      qr?: string;
      code?: string;
      name?: string;
    }): Promise<ServerVerdict> => {
      const { verdict } = await submit((eventId) => enqueueRedemption({ eventId, ...input }), {
        waitMs: SERVER_WAIT_MS,
        onUnanswered: "admit",
      });
      return verdict;
    },
    [submit]
  );

  /**
   * Has this device already recorded this ticket? Consulted before every post, online or not —
   * it is the one duplicate signal that never depends on the network.
   */
  const localDuplicate = useCallback(
    async (ticketId: string, code?: string) => {
      if (!session) return null;
      // A code typed while this phone's list did not yet contain the ticket was recorded under
      // the code itself (`ticketId = code`), so a later scan of the same ticket asks both.
      return (
        (await findLocalCheckin(session.eventId, ticketId)) ??
        (code && code !== ticketId ? await findLocalCheckin(session.eventId, code) : null)
      );
    },
    [session]
  );

  /** The same question about a coupon, keyed on the coupon so a door scan cannot answer it. */
  const localRedemption = useCallback(
    async (couponId: string) => {
      if (!session) return null;
      return findLocalRedemption(session.eventId, couponId);
    },
    [session]
  );

  const dismissRejection = useCallback(
    async (id: string) => {
      await acknowledgeRejection(id);
      await refresh();
    },
    [refresh]
  );

  useEffect(() => {
    const setOnline = () => {
      setState((s) => ({ ...s, online: navigator.onLine }));
      if (navigator.onLine) void drain();
    };
    // Deferred rather than called inline: reading IndexedDB and the online flag during the
    // commit cascades a second render inside the first. A tick later costs nothing here — the
    // screen shows "0 waiting" until the real count lands, which is also the common case.
    const initial = window.setTimeout(() => {
      void refresh();
      setOnline();
    }, 0);

    window.addEventListener("online", setOnline);
    window.addEventListener("offline", setOnline);

    // The service worker relays Background Sync, which fires when the OS decides the radio is
    // back — often before the page notices.
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "EF_DRAIN_QUEUE") void drain();
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);

    // A slow backstop for the case where every event above is missed: captive portals and
    // flaky venue wifi routinely leave `navigator.onLine` true while nothing resolves.
    const timer = window.setInterval(() => void drain(), 30_000);

    return () => {
      window.removeEventListener("online", setOnline);
      window.removeEventListener("offline", setOnline);
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      window.clearTimeout(initial);
      window.clearInterval(timer);
      cancelRetry();
    };
  }, [refresh, drain, cancelRetry]);

  return {
    ...state,
    record,
    lookupCode,
    recordRedemption,
    drain,
    refresh,
    localDuplicate,
    localRedemption,
    dismissRejection,
  };
}
