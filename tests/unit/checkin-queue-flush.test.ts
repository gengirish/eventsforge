import { describe, expect, it } from "vitest";
import {
  drainQueue,
  localDuplicateEvidence,
  nextSyncStatus,
  readConflict,
  recordThenSend,
  retryDelayMs,
  RETRY_SOON_MS,
  sendEntry,
  type SyncFetch,
  type SyncResponse,
  type SyncStore,
} from "@/components/scan/checkin-sync";
import type { QueuedCheckin, QueuePatch } from "@/lib/scanner-store";

/**
 * The door scanner's queue flush, with no IndexedDB and no browser.
 *
 * QA on 06/12/2026 found a scanner whose header read "Online · 1 waiting to sync" indefinitely
 * while online, and a code that read "Let them in" twice. The drain is where the first of those
 * lives, and it used to be inline in a React hook that no test could reach. It is now
 * `src/components/scan/checkin-sync.ts`, with the store and the transport injected, and this
 * file is the contract for it:
 *
 *   - offline, nothing is sent and every entry stays pending;
 *   - on reconnect the queue drains oldest-first;
 *   - 2xx and 409 are both `sent` — a replay is the conditional UPDATE working, not an error —
 *     and 409 keeps *when* and *by whom*;
 *   - 403 is `failed` with its reason;
 *   - 5xx, network errors and timeouts leave entries pending and say why; a network error stops
 *     the drain;
 *   - a later clean drain clears the error;
 *   - an entry already `sent` is never sent again.
 */

const EVENT = "evt_1";

/** An in-memory stand-in for the IndexedDB queue, with the same three operations. */
function fakeStore(initial: QueuedCheckin[] = []) {
  const rows = new Map(initial.map((e) => [e.id, { ...e }]));
  const store: SyncStore & {
    rows: Map<string, QueuedCheckin>;
    put(e: QueuedCheckin): void;
    get(id: string): QueuedCheckin | undefined;
  } = {
    rows,
    put(e) {
      rows.set(e.id, { ...e });
    },
    get(id) {
      return rows.get(id);
    },
    async listQueue(eventId) {
      return [...rows.values()].filter((q) => q.eventId === eventId).map((q) => ({ ...q }));
    },
    async markQueued(id: string, patch: QueuePatch) {
      const existing = rows.get(id);
      if (existing) rows.set(id, { ...existing, ...patch });
    },
    async purgeSent() {
      // Retention is 12 h in the real store; nothing in these tests is that old, so the real
      // policy would delete nothing either.
      return 0;
    },
  };
  return store;
}

type Call = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

function res(status: number, body: unknown): SyncResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

/**
 * A fetch that answers from a script, one response per call, and records what it was asked.
 * A script entry may be a status/body pair, an Error to throw (a network failure), or `"hang"`
 * — a request that never resolves until its signal aborts it.
 */
function fakeFetch(script: Array<[number, unknown] | Error | "hang">) {
  const calls: Call[] = [];
  let i = 0;
  const fetch: SyncFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    const step = script[Math.min(i, script.length - 1)];
    i += 1;
    if (step instanceof Error) throw step;
    if (step === "hang") {
      return new Promise<SyncResponse>((_, reject) => {
        init.signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted.");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    return res(step[0], step[1]);
  };
  return { fetch, calls };
}

let seq = 0;
function entry(over: Partial<QueuedCheckin> = {}): QueuedCheckin {
  seq += 1;
  return {
    id: `t${seq}-${seq}`,
    eventId: EVENT,
    ticketId: `tkt_${seq}`,
    kind: "checkin",
    mode: "qr",
    qr: `v1.tkt_${seq}.sig`,
    scannedAt: new Date(Date.UTC(2026, 11, 6, 14, 0, seq)).toISOString(),
    status: "pending",
    attempts: 0,
    ...over,
  };
}

const HEADERS = { authorization: "Bearer scanner-token" };

describe("recording while offline", () => {
  it("writes the entry, sends nothing, and leaves it pending for the drain", async () => {
    const store = fakeStore();
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);
    const e = entry();

    const { verdict, answered } = await recordThenSend(
      { store, fetch, headers: HEADERS, isOnline: () => false },
      async () => {
        store.put(e);
        return e;
      },
      { waitMs: 900, onUnanswered: "admit" }
    );

    expect(verdict.kind).toBe("queued");
    expect(answered).toBe(false);
    expect(calls).toHaveLength(0);
    expect(store.get(e.id)?.status).toBe("pending");
    // Shown green on local evidence — the only kind of entry a later refusal may be reported on.
    expect(store.get(e.id)?.admittedLocally).toBe(true);
  });

  it("a drain while offline sends nothing", async () => {
    const store = fakeStore([entry(), entry()]);
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);

    const result = await drainQueue({
      store,
      fetch,
      headers: HEADERS,
      eventId: EVENT,
      isOnline: () => false,
    });

    expect(result.skipped).toBe("offline");
    expect(result.pending).toBe(2);
    expect(calls).toHaveLength(0);
  });

  it("records before it sends, even online", async () => {
    const store = fakeStore();
    const e = entry();
    let seenByServer: QueuedCheckin | undefined;
    const fetch: SyncFetch = async () => {
      seenByServer = store.get(e.id);
      return res(200, { success: true, data: { checkedInAt: "2026-12-06T14:12:00.000Z" } });
    };

    const { verdict } = await recordThenSend(
      { store, fetch, headers: HEADERS, isOnline: () => true },
      async () => {
        store.put(e);
        return e;
      },
      { waitMs: 900, onUnanswered: "admit" }
    );

    expect(seenByServer?.id).toBe(e.id);
    expect(verdict).toEqual({ kind: "confirmed", checkedInAt: "2026-12-06T14:12:00.000Z" });
    expect(store.get(e.id)?.status).toBe("sent");
  });

  it("a slow server inside the scan window leaves the entry pending and admitted locally", async () => {
    // The production shape: a round trip over two seconds against a 900 ms window.
    const store = fakeStore();
    const { fetch } = fakeFetch(["hang"]);
    const e = entry();

    const { verdict, answered } = await recordThenSend(
      { store, fetch, headers: HEADERS, isOnline: () => true },
      async () => {
        store.put(e);
        return e;
      },
      { waitMs: 15, onUnanswered: "admit" }
    );

    expect(verdict.kind).toBe("queued");
    expect(answered).toBe(false);
    expect(store.get(e.id)).toMatchObject({ status: "pending", admittedLocally: true });
  });

  it("an unanswered lookup of an unknown code is abandoned, never left for the drain", async () => {
    // Nothing was shown green, so nothing may be checked in behind the operator's back.
    const store = fakeStore();
    const { fetch } = fakeFetch(["hang"]);
    const e = entry({ mode: "code", ticketId: "EF-25LZ7G-01", code: "EF-25LZ7G-01", qr: undefined });

    const { answered } = await recordThenSend(
      { store, fetch, headers: HEADERS, isOnline: () => true },
      async () => {
        store.put(e);
        return e;
      },
      { waitMs: 15, onUnanswered: "abandon" }
    );

    expect(answered).toBe(false);
    expect(store.get(e.id)?.status).toBe("failed");
    expect(store.get(e.id)?.admittedLocally).toBeUndefined();
  });
});

describe("draining on reconnect", () => {
  it("flushes every pending entry in scannedAt order, not store order", async () => {
    const early = entry({ scannedAt: "2026-12-06T14:00:01.000Z", ticketId: "tkt_early" });
    const mid = entry({ scannedAt: "2026-12-06T14:00:02.000Z", ticketId: "tkt_mid" });
    const late = entry({ scannedAt: "2026-12-06T14:00:03.000Z", ticketId: "tkt_late" });
    // Inserted out of order on purpose.
    const store = fakeStore([late, early, mid]);
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls.map((c) => c.url)).toEqual([
      "/api/tickets/tkt_early/checkin",
      "/api/tickets/tkt_mid/checkin",
      "/api/tickets/tkt_late/checkin",
    ]);
    expect(calls.every((c) => c.headers.authorization === "Bearer scanner-token")).toBe(true);
    expect(result).toMatchObject({ attempted: 3, sent: 3, failed: 0, pending: 0, transientError: null });
    expect([...store.rows.values()].every((r) => r.status === "sent")).toBe(true);
  });

  it("only drains this event's entries", async () => {
    const mine = entry();
    const other = entry({ eventId: "evt_other" });
    const store = fakeStore([mine, other]);
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);

    await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls).toHaveLength(1);
    expect(store.get(other.id)?.status).toBe("pending");
  });

  it("sends a typed code as a code and a meal to the coupon route", async () => {
    const typed = entry({ mode: "code", code: "EF-25LZ7G-01", qr: undefined, ticketId: "tkt_c" });
    const meal = entry({ kind: "meal", couponId: "cpn_1", ticketId: "tkt_m" });
    const store = fakeStore([typed, meal]);
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);

    await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls[0]).toMatchObject({
      url: "/api/tickets/tkt_c/checkin",
      body: { eventId: EVENT, code: "EF-25LZ7G-01" },
    });
    expect(calls[0].body).not.toHaveProperty("qr");
    expect(calls[1].url).toBe("/api/coupons/cpn_1/redeem");
  });
});

describe("classifying the server's answer", () => {
  it("200 → sent", async () => {
    const e = entry();
    const store = fakeStore([e]);
    const { fetch } = fakeFetch([[200, { success: true, data: { checkedInAt: "x" } }]]);

    const verdict = await sendEntry({ store, fetch, headers: HEADERS }, e);

    expect(verdict.kind).toBe("confirmed");
    expect(store.get(e.id)).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("409 → sent, keeping when and by whom (current route shape)", async () => {
    const e = entry();
    const store = fakeStore([e]);
    const { fetch } = fakeFetch([
      [
        409,
        {
          success: false,
          error: "Already checked in",
          alreadyCheckedInAt: "2026-12-06T14:12:00.000Z",
          by: "Priya",
        },
      ],
    ]);

    const verdict = await sendEntry({ store, fetch, headers: HEADERS }, e);

    expect(verdict).toEqual({
      kind: "duplicate",
      alreadyCheckedInAt: "2026-12-06T14:12:00.000Z",
      by: "Priya",
    });
    expect(store.get(e.id)).toMatchObject({
      status: "sent",
      alreadyCheckedInAt: "2026-12-06T14:12:00.000Z",
      by: "Priya",
    });
  });

  it("409 with code ALREADY_CHECKED_IN is read the same, nested or not", () => {
    expect(
      readConflict({
        success: false,
        code: "ALREADY_CHECKED_IN",
        alreadyCheckedInAt: "2026-12-06T14:12:00.000Z",
        by: "Gate 2",
      })
    ).toEqual({ alreadyCheckedInAt: "2026-12-06T14:12:00.000Z", by: "Gate 2" });
    expect(
      readConflict({
        success: false,
        code: "ALREADY_CHECKED_IN",
        data: { alreadyCheckedInAt: "2026-12-06T14:12:00.000Z", by: "Gate 2" },
      })
    ).toEqual({ alreadyCheckedInAt: "2026-12-06T14:12:00.000Z", by: "Gate 2" });
  });

  it("409 with no detail degrades to a name, never a crash", async () => {
    const e = entry();
    const store = fakeStore([e]);
    const { fetch } = fakeFetch([[409, null]]);

    const verdict = await sendEntry({ store, fetch, headers: HEADERS }, e);

    expect(verdict).toEqual({ kind: "duplicate", alreadyCheckedInAt: null, by: "a scanner" });
    expect(store.get(e.id)?.status).toBe("sent");
  });

  it("403 → failed with the reason the server gave", async () => {
    const e = entry({ admittedLocally: true });
    const store = fakeStore([e]);
    const { fetch } = fakeFetch([
      [403, { success: false, error: "This ticket was refunded", reason: "REFUNDED" }],
    ]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(result).toMatchObject({ failed: 1, pending: 0, transientError: null });
    expect(store.get(e.id)).toMatchObject({
      status: "failed",
      rejectedReason: "REFUNDED",
      error: "This ticket was refunded",
    });
  });

  it("403 with an unrecognised reason is still a refusal, as BAD_SIGNATURE", async () => {
    const e = entry();
    const store = fakeStore([e]);
    const { fetch } = fakeFetch([[403, { success: false, error: "no", reason: "SOMETHING_NEW" }]]);

    const verdict = await sendEntry({ store, fetch, headers: HEADERS }, e);

    expect(verdict).toMatchObject({ kind: "rejected", reason: "BAD_SIGNATURE" });
  });

  it("another 4xx → failed", async () => {
    const e = entry();
    const store = fakeStore([e]);
    const { fetch } = fakeFetch([[404, { success: false, error: "Ticket not found" }]]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(result.failed).toBe(1);
    expect(store.get(e.id)).toMatchObject({ status: "failed", error: "Ticket not found" });
  });

  it("401 stays pending and stops the drain — an expired session is not a bad ticket", async () => {
    const a = entry();
    const b = entry();
    const store = fakeStore([a, b]);
    const { fetch, calls } = fakeFetch([[401, { success: false, error: "Unauthorized" }]]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls).toHaveLength(1);
    expect(result.pending).toBe(2);
    expect(result.stoppedEarly).toBe(true);
    expect(result.transientError).toMatch(/PIN/);
    expect(store.get(a.id)?.status).toBe("pending");
  });
});

describe("transient failures", () => {
  it("5xx leaves entries pending, records why, and carries on to the next entry", async () => {
    const a = entry();
    const b = entry();
    const store = fakeStore([a, b]);
    const { fetch, calls } = fakeFetch([
      [503, { success: false, error: "Internal server error" }],
      [200, { success: true, data: {} }],
    ]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ sent: 1, pending: 1, transientError: "server error (503)" });
    expect(store.get(a.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect(store.get(b.id)?.status).toBe("sent");
  });

  it("a network error leaves entries pending and stops the drain", async () => {
    const a = entry();
    const b = entry();
    const store = fakeStore([a, b]);
    const { fetch, calls } = fakeFetch([new TypeError("Failed to fetch")]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({
      sent: 0,
      pending: 2,
      transientError: "no connection",
      stoppedEarly: true,
    });
    expect(store.get(a.id)?.status).toBe("pending");
    expect(store.get(b.id)?.status).toBe("pending");
  });

  it("a request that never answers times out, stays pending, and stops the drain", async () => {
    const a = entry();
    const b = entry();
    const store = fakeStore([a, b]);
    const { fetch, calls } = fakeFetch(["hang"]);

    const result = await drainQueue({
      store,
      fetch,
      headers: HEADERS,
      eventId: EVENT,
      timeoutMs: 20,
    });

    expect(calls).toHaveLength(1);
    expect(result.pending).toBe(2);
    expect(result.stoppedEarly).toBe(true);
    expect(result.transientError).toMatch(/did not answer/);
  });

  it("a later successful drain clears the error", async () => {
    const a = entry();
    const store = fakeStore([a]);

    const first = await drainQueue({
      store,
      fetch: fakeFetch([new TypeError("Failed to fetch")]).fetch,
      headers: HEADERS,
      eventId: EVENT,
    });
    let status = nextSyncStatus(
      { lastError: null, lastSyncAt: null, failedAttempts: 0 },
      first,
      "2026-12-06T14:00:10.000Z"
    );
    expect(status).toMatchObject({ lastError: "no connection", failedAttempts: 1, lastSyncAt: null });
    expect(status.retryInMs).toBe(3_000);

    const second = await drainQueue({
      store,
      fetch: fakeFetch([[200, { success: true, data: {} }]]).fetch,
      headers: HEADERS,
      eventId: EVENT,
    });
    status = nextSyncStatus(status, second, "2026-12-06T14:00:20.000Z");

    expect(second.transientError).toBeNull();
    expect(status).toEqual({
      lastError: null,
      failedAttempts: 0,
      lastSyncAt: "2026-12-06T14:00:20.000Z",
      retryInMs: null,
    });
    expect(store.get(a.id)?.status).toBe("sent");
  });

  it("backs off 3 s → 6 s → 12 s and caps at 30 s", () => {
    expect([1, 2, 3, 4, 5, 9].map(retryDelayMs)).toEqual([3_000, 6_000, 12_000, 24_000, 30_000, 30_000]);
    expect(retryDelayMs(0)).toBe(RETRY_SOON_MS);
  });

  it("a clean drain that raced a new scan retries soon, not on a backoff", () => {
    const status = nextSyncStatus(
      { lastError: null, lastSyncAt: null, failedAttempts: 0 },
      { attempted: 1, pending: 1, transientError: null },
      "now"
    );
    expect(status.retryInMs).toBe(RETRY_SOON_MS);
  });
});

describe("idempotency", () => {
  it("an entry already sent is never sent again", async () => {
    const done = entry({ status: "sent" });
    const refused = entry({ status: "failed", rejectedReason: "REFUNDED" });
    const store = fakeStore([done, refused]);
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);

    const result = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls).toHaveLength(0);
    expect(result.attempted).toBe(0);
  });

  it("draining twice sends each entry once", async () => {
    const store = fakeStore([entry(), entry()]);
    const { fetch, calls } = fakeFetch([[200, { success: true, data: {} }]]);

    await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });
    await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(calls).toHaveLength(2);
  });

  it("a replay the server answers 409 for is success, and is not retried", async () => {
    // The production shape: the live request was aborted at 900 ms *after* the server committed,
    // so the drain's resend meets the conditional UPDATE's zero-row answer.
    const e = entry({ admittedLocally: true });
    const store = fakeStore([e]);
    const { fetch, calls } = fakeFetch([
      [409, { success: false, alreadyCheckedInAt: "2026-12-06T14:12:00.000Z", by: "Gate 2" }],
    ]);

    const first = await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });
    await drainQueue({ store, fetch, headers: HEADERS, eventId: EVENT });

    expect(first).toMatchObject({ sent: 1, failed: 0, pending: 0, transientError: null });
    expect(calls).toHaveLength(1);
    expect(store.get(e.id)?.status).toBe("sent");
  });
});

describe("the local duplicate card", () => {
  it("prefers the server's original time and name from an earlier 409", () => {
    const seen = entry({
      status: "sent",
      alreadyCheckedInAt: "2026-12-06T14:12:00.000Z",
      by: "Priya",
    });
    expect(localDuplicateEvidence(seen, "Gate 2")).toEqual({
      at: "2026-12-06T14:12:00.000Z",
      by: "Priya",
      unsynced: false,
    });
  });

  it("falls back to this phone's scan time and the session label, and says when it is unsynced", () => {
    const seen = entry({ status: "pending", scannedAt: "2026-12-06T14:10:00.000Z" });
    expect(localDuplicateEvidence(seen, "Gate 2")).toEqual({
      at: "2026-12-06T14:10:00.000Z",
      by: "Gate 2",
      unsynced: true,
    });
    expect(localDuplicateEvidence(seen, undefined).by).toBe("this scanner");
    expect(localDuplicateEvidence(seen, "").by).toBe("this scanner");
  });
});

describe("a live send owns its entry — the drain leaves it alone (review 2026-12-09)", () => {
  it("a drain skips an entry recordThenSend is still waiting on", async () => {
    // The shape that went wrong: a typed lookup waits up to 8 s with its entry `pending`. A drain
    // firing in that window sent it too — checking the person in behind a card about to say
    // "Couldn't check", and then the retry came back amber naming this very phone.
    const store = fakeStore();
    const inFlight = new Set<string>();
    const lookup = entry({ mode: "code", code: "EF-NEWNEW-01", ticketId: "EF-NEWNEW-01", qr: undefined });
    const live = fakeFetch(["hang"]);

    const sending = recordThenSend(
      { store, fetch: live.fetch, headers: HEADERS, isOnline: () => true, inFlight },
      async () => {
        store.put(lookup);
        return lookup;
      },
      { waitMs: 50, onUnanswered: "abandon" }
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(inFlight.has(lookup.id)).toBe(true);

    const drainFetch = fakeFetch([[200, { success: true, data: {} }]]);
    const drained = await drainQueue({
      store,
      fetch: drainFetch.fetch,
      headers: HEADERS,
      eventId: EVENT,
      timeoutMs: 1_000,
      isOnline: () => true,
      inFlight,
    });
    expect(drainFetch.calls).toHaveLength(0);
    expect(drained.attempted).toBe(0);

    const { answered } = await sending;
    expect(answered).toBe(false);
    // Abandoned, and only then released — a drain after this still has nothing to send.
    expect(store.get(lookup.id)?.status).toBe("failed");
    expect(inFlight.size).toBe(0);
    expect(live.calls).toHaveLength(1);
  });

  it("an admit the screen showed green is released to the drain once its wait is over", async () => {
    const store = fakeStore();
    const inFlight = new Set<string>();
    const e = entry();
    await recordThenSend(
      { store, fetch: fakeFetch(["hang"]).fetch, headers: HEADERS, isOnline: () => true, inFlight },
      async () => {
        store.put(e);
        return e;
      },
      { waitMs: 20, onUnanswered: "admit" }
    );
    expect(inFlight.size).toBe(0);
    const drainFetch = fakeFetch([[200, { success: true, data: {} }]]);
    await drainQueue({ store, fetch: drainFetch.fetch, headers: HEADERS, eventId: EVENT, timeoutMs: 1_000, inFlight });
    expect(drainFetch.calls).toHaveLength(1);
    expect(store.get(e.id)?.status).toBe("sent");
  });
});
