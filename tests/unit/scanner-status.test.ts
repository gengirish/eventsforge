import { describe, expect, it } from "vitest";
import {
  atTime,
  lastScanSummary,
  progressSummary,
  relativeAgo,
  syncChip,
  type ProgressManifest,
} from "@/components/scan/scanner-status";
import type { ScanVerdict } from "@/lib/scan-resolve";
import type { QueuedCheckin } from "@/lib/scanner-store";

/**
 * The scanner's top bar, progress strip and last-scan row — every wording rule, because each one
 * is a sentence a volunteer acts on at speed.
 */

describe("syncChip", () => {
  it("online, nothing waiting → Synced", () => {
    expect(syncChip({ online: true, pending: 0, hasList: true })).toMatchObject({ tone: "ok", label: "Synced" });
  });

  it("online with a queue → N waiting, never Synced", () => {
    expect(syncChip({ online: true, pending: 3, hasList: true })).toMatchObject({
      tone: "waiting",
      label: "3 waiting",
    });
  });

  it("offline outranks waiting but keeps the count", () => {
    expect(syncChip({ online: false, pending: 2, hasList: true })).toMatchObject({
      tone: "offline",
      label: "Offline · 2 waiting",
    });
    expect(syncChip({ online: false, pending: 0, hasList: true }).label).toBe("Offline");
  });

  it("on a network the server cannot be reached from → No connection, never Synced", () => {
    expect(syncChip({ online: true, pending: 0, hasList: true, unreachable: true })).toMatchObject({
      tone: "offline",
      label: "No connection",
    });
    expect(syncChip({ online: true, pending: 2, hasList: true, unreachable: true }).label).toBe(
      "No connection · 2 waiting"
    );
    // Browser-offline still reads "Offline": that one the volunteer can fix from the phone.
    expect(syncChip({ online: false, pending: 0, hasList: true, unreachable: true }).label).toBe("Offline");
  });

  it("no list is never Synced", () => {
    expect(syncChip({ online: true, pending: 0, hasList: false })).toMatchObject({ tone: "none", label: "No list" });
  });

  it("every state has a full-sentence description for the accessible name", () => {
    for (const online of [true, false]) {
      for (const pending of [0, 1]) {
        for (const hasList of [true, false]) {
          expect(syncChip({ online, pending, hasList }).description).toMatch(/\.$/);
        }
      }
    }
  });
});

describe("progressSummary", () => {
  const T = (n: number) => ({
    id: `tkt_${n}`,
    code: `EF-AAAAAA-${String(n).padStart(2, "0")}`,
    name: `Person ${n}`,
    tierName: "GA",
    hmac: "x",
    checkedInAt: null,
    checkedInBy: null,
  });
  const tickets = [1, 2, 3, 4, 5].map(T);
  const meals = [1, 2].map((n) => ({
    couponId: `cm_${n}`,
    code: `${T(n).code}-M`,
    ticketId: `tkt_${n}`,
    name: `Person ${n}`,
    hmac: "x",
    redeemedAt: null,
  }));
  const base: ProgressManifest = {
    tickets,
    meals,
    revoked: [],
    checkedIn: [],
    redeemedMeals: [],
    serverCheckIns: true,
    syncedAt: "2026-12-09T14:12:00.000Z", // 19:42 IST
    cachedAt: "2026-12-09T10:00:00.000Z",
  };
  let n = 0;
  const q = (over: Partial<QueuedCheckin>): QueuedCheckin => ({
    id: `q_${++n}`,
    eventId: "evt",
    ticketId: "tkt_1",
    kind: "checkin",
    mode: "qr",
    scannedAt: "2026-12-09T14:00:00.000Z",
    status: "sent",
    attempts: 1,
    ...over,
  });
  const gate3 = (id: string) => ({ ticketId: id, at: "2026-12-09T13:00:00.000Z", by: "Gate 3" });

  it("entry: the union of the server's check-ins and this phone's, counted once each", () => {
    const s = progressSummary({
      mode: "entry",
      manifest: { ...base, checkedIn: [gate3("tkt_1"), gate3("tkt_2")] },
      // tkt_1 also recorded here (same person, counted once); tkt_3 only here, not yet synced.
      queue: [q({ ticketId: "tkt_1" }), q({ ticketId: "tkt_3", status: "pending" })],
    });
    expect(s).toEqual({
      done: 3,
      total: 5,
      fraction: 0.6,
      ofTotal: "of 5 checked in",
      scope: "at this event · as of 19:42",
    });
  });

  it("a scan refused by the server (failed) is not a check-in", () => {
    const s = progressSummary({ mode: "entry", manifest: base, queue: [q({ ticketId: "tkt_1", status: "failed" })] });
    expect(s.done).toBe(0);
  });

  it("a code typed before the list knew the ticket (stored under the code) still counts once", () => {
    const s = progressSummary({
      mode: "entry",
      manifest: { ...base, checkedIn: [gate3("tkt_2")] },
      queue: [q({ ticketId: "ef-aaaaaa-02" })],
    });
    expect(s.done).toBe(1);
  });

  it("revoked tickets leave both the count and the total", () => {
    const s = progressSummary({
      mode: "entry",
      manifest: { ...base, revoked: ["tkt_1"], checkedIn: [gate3("tkt_1"), gate3("tkt_2")] },
      queue: [],
    });
    expect(s).toMatchObject({ done: 1, total: 4, ofTotal: "of 4 checked in" });
  });

  it("an older server (no check-in state): this phone only, and the copy says so", () => {
    const s = progressSummary({
      mode: "entry",
      // Records that somehow exist are ignored too — the scope must match what was counted.
      manifest: { ...base, serverCheckIns: false, checkedIn: [gate3("tkt_2")] },
      queue: [q({ ticketId: "tkt_1" })],
    });
    expect(s).toMatchObject({ done: 1, scope: "on this phone" });
    const legacy = progressSummary({ mode: "entry", manifest: { ...base, serverCheckIns: undefined }, queue: [] });
    expect(legacy.scope).toBe("on this phone");
  });

  it("food: coupons collected anywhere ∪ here, against coupons on the list", () => {
    const s = progressSummary({
      mode: "food",
      manifest: { ...base, redeemedMeals: [{ couponId: "cm_1", at: null, by: "another counter" }] },
      queue: [q({ kind: "meal", couponId: "cm_2", ticketId: "tkt_2" }), q({ kind: "meal", couponId: "cm_1" })],
    });
    expect(s).toMatchObject({ done: 2, total: 2, ofTotal: "of 2 meals served" });
    expect(progressSummary({ mode: "food", manifest: { ...base, meals: meals.slice(0, 1) }, queue: [] }).ofTotal).toBe(
      "of 1 meal served"
    );
  });

  it("the as-of time falls back to the download time", () => {
    const s = progressSummary({ mode: "entry", manifest: { ...base, syncedAt: undefined }, queue: [] });
    expect(s.scope).toBe("at this event · as of 15:30");
  });

  it("never claims a 'to go' figure", () => {
    expect(JSON.stringify(progressSummary({ mode: "entry", manifest: base, queue: [] }))).not.toMatch(/to go/);
  });

  it("an empty list does not divide by zero", () => {
    expect(progressSummary({ mode: "entry", manifest: { ...base, tickets: [] }, queue: [] }).fraction).toBe(0);
  });
});

describe("atTime / relativeAgo", () => {
  it("formats the venue's wall clock in IST, 24-hour", () => {
    expect(atTime("2026-12-09T14:12:00.000Z")).toBe("19:42");
    // IST midnight is 18:30 UTC. "24:00" is what `hour12: false` gives on some ICU builds.
    expect(atTime("2026-12-09T18:30:00.000Z")).toBe("00:00");
    expect(atTime("2026-12-09T18:35:00.000Z")).toBe("00:05");
    expect(atTime(null)).toBeNull();
    expect(atTime("not a date")).toBeNull();
  });

  it("relative time", () => {
    const now = Date.parse("2026-12-09T12:00:00.000Z");
    expect(relativeAgo("2026-12-09T11:59:40.000Z", now)).toBe("just now");
    expect(relativeAgo("2026-12-09T11:48:00.000Z", now)).toBe("12 min ago");
    expect(relativeAgo("2026-12-09T09:00:00.000Z", now)).toBe("3 h ago");
    expect(relativeAgo("2026-12-08T11:00:00.000Z", now)).toBe("1 day ago");
    expect(relativeAgo("2026-12-06T11:00:00.000Z", now)).toBe("3 days ago");
    // A clock skew into the future reads "just now", never "-3 min ago".
    expect(relativeAgo("2026-12-09T12:03:00.000Z", now)).toBe("just now");
    expect(relativeAgo(undefined, now)).toBeNull();
  });
});

describe("lastScanSummary", () => {
  const at = "2026-12-09T04:14:00.000Z"; // 09:44 IST
  const ev = { source: "this_phone" as const, at, by: "Ravi", unsynced: false };
  const cases: [ScanVerdict, string, RegExp][] = [
    [
      {
        kind: "admit",
        mode: "entry",
        ticketId: "t",
        couponId: null,
        code: "EF-7QFYQQ-01",
        name: "Girish Hiremath",
        tierName: "Early Bird",
        send: { mode: "qr", qr: "x" },
        pending: false,
      },
      "admit",
      /^Admitted 09:44 · Early Bird$/,
    ],
    [
      {
        kind: "admit",
        mode: "food",
        ticketId: "t",
        couponId: "c",
        code: "EF-7QFYQQ-01-M",
        name: "Asha",
        tierName: "Meal",
        send: { mode: "qr", qr: "x" },
        pending: true,
      },
      "admit",
      /^Meal given 09:44/,
    ],
    [{ kind: "already_in", mode: "entry", code: "c", name: "Asha", evidence: ev }, "repeat", /Already in/],
    [{ kind: "food_coupon_used", mode: "food", code: "c", name: "Asha", evidence: ev }, "repeat", /Meal already collected/],
    [
      {
        kind: "order_match",
        mode: "entry",
        reference: "EF-7QFYQQ",
        tickets: [{ id: "t", code: "EF-7QFYQQ-01", name: "A", tierName: "G", status: "ready", evidence: null }],
      },
      "info",
      /^1 ticket · 09:44$/,
    ],
    [{ kind: "wrong_mode", mode: "entry", scanned: "food" }, "info", /Nothing recorded/],
    [{ kind: "revoked", mode: "entry", code: "EF-X-01", name: null }, "refuse", /Refunded/],
    [{ kind: "wrong_event", mode: "entry", code: null, name: null }, "refuse", /Different event/],
    [{ kind: "no_list", mode: "entry" }, "refuse", /09:44/],
    [
      {
        kind: "not_found",
        mode: "entry",
        reason: "UNKNOWN",
        input: "EF-ZZZZZZ-01",
        inputKind: "ticket",
        suggestions: [],
        serverLookup: true,
      },
      "refuse",
      /Not on this list/,
    ],
  ];

  it.each(cases)("%#: %o", (verdict, tone, detail) => {
    const s = lastScanSummary(verdict, at);
    expect(s.tone).toBe(tone);
    expect(s.detail).toMatch(detail);
    expect(s.title.length).toBeGreaterThan(0);
  });
});
