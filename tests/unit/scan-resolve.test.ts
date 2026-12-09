import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ADMIT_RESUME_MS,
  refusedOnPhone,
  SCAN_DEBOUNCE_MS,
  createScanDebouncer,
  isOneEditAway,
  normalizeScanInput,
  resolveLookupAnswer,
  resolveScan,
  resolveServerAnswer,
  scanKey,
  scanVerdictSchema,
  verdictPersistence,
  type AdmitVerdict,
  type NotFoundVerdict,
  type ScanInput,
  type ScanStore,
  type ScanVerdict,
} from "@/lib/scan-resolve";
import type { CachedManifest, QueuedCheckin } from "@/lib/scanner-store";
import type { ManifestMealDto, ManifestTicketDto } from "@/app/api/_dto";
import type { ScanMode } from "@/components/scan/scan-mode";

/**
 * The door's verdict module — every branch of `resolveScan`, the server folds, the persistence
 * policy and the debouncer.
 *
 * Fixtures follow `scanner-meal.test.ts`'s rule: **never a self-consistent fixture.** The
 * manifest ships a truncated 24-char digest and a QR carries the full 43, computed here exactly
 * as the server computes them, so a QR that "verifies" in these tests verifies for the reason it
 * would at a real door.
 */

const SECRET = "scan-resolve-fixture-secret";
const fullDigest = (subject: string, version = "v1") =>
  createHmac("sha256", SECRET).update(`${version}.${subject}`, "utf8").digest("base64url");
const shipped = (subject: string, version = "v1") => fullDigest(subject, version).slice(0, 24);

const ticketQr = (id: string, version = "v1") => `${version}.${id}.${fullDigest(id, version)}`;
const mealQr = (couponId: string, version = "v1") =>
  `${version}.meal:${couponId}.${fullDigest(`meal:${couponId}`, version)}`;

function ticket(id: string, code: string, name: string, tierName = "General"): ManifestTicketDto {
  return { id, code, name, tierName, hmac: shipped(id), checkedInAt: null, checkedInBy: null };
}
function meal(couponId: string, t: ManifestTicketDto): ManifestMealDto {
  return {
    couponId,
    code: `${t.code}-M`,
    ticketId: t.id,
    name: t.name,
    hmac: shipped(`meal:${couponId}`),
    redeemedAt: null,
  };
}

// One order of three (EF-7QFYQQ), one single-ticket order (EF-8KQ2M4), one odd-shaped legacy code.
const T1 = ticket("tkt_1", "EF-7QFYQQ-01", "Asha Rao");
const T2 = ticket("tkt_2", "EF-7QFYQQ-02", "Vikram Rao");
const T3 = ticket("tkt_3", "EF-7QFYQQ-03", "Meera Rao", "Child");
const SOLO = ticket("tkt_solo", "EF-8KQ2M4-01", "Priya Sharma", "VIP");
const LEGACY = ticket("tkt_legacy", "GUEST-42", "Speaker Guest", "Speaker");
const M1 = meal("cm_1", T1);
const M_SOLO = meal("cm_solo", SOLO);

function manifest(over: Partial<CachedManifest> = {}): CachedManifest {
  return {
    eventId: "evt_1",
    keyVersion: "v1",
    issuedAt: "2026-12-09T10:00:00.000Z",
    ttlSeconds: 43_200,
    tickets: [T1, T2, T3, SOLO, LEGACY],
    meals: [M1, M_SOLO],
    revoked: [],
    redeemedMeals: [],
    cachedAt: "2026-12-09T10:00:00.000Z",
    ...over,
  };
}

let seq = 0;
function queued(over: Partial<QueuedCheckin>): QueuedCheckin {
  seq += 1;
  return {
    id: `q_${seq}`,
    eventId: "evt_1",
    ticketId: "tkt_1",
    kind: "checkin",
    mode: "qr",
    scannedAt: "2026-12-09T11:00:00.000Z",
    status: "sent",
    attempts: 1,
    ...over,
  };
}

function store(over: Partial<ScanStore> = {}): ScanStore {
  return { manifest: manifest(), queue: [], operator: "Door A · Ravi", ...over };
}

/** Every verdict this suite produces must satisfy the published Zod schema. */
function resolve(input: ScanInput, s: ScanStore, mode: ScanMode): ScanVerdict {
  const v = resolveScan(input, s, mode);
  expect(scanVerdictSchema.safeParse(v).success, JSON.stringify(v)).toBe(true);
  return v;
}
const qr = (payload: string): ScanInput => ({ source: "qr", payload });
const typed = (text: string): ScanInput => ({ source: "typed", text });

// ─────────────────────────────────────────────────────────────────────────────

describe("normalizeScanInput", () => {
  it.each([
    ["ef-7qfyqq-01", "EF-7QFYQQ-01"],
    ["7QFYQQ-01", "EF-7QFYQQ-01"],
    ["  7qfyqq-01  ", "EF-7QFYQQ-01"],
    ["EF 7QF YQQ - 01", "EF-7QFYQQ-01"],
    ["7QFYQQ01", "EF-7QFYQQ-01"],
    ["EF7QFYQQ01", "EF-7QFYQQ-01"],
    ["EF7QFYQQ-01", "EF-7QFYQQ-01"],
    ["7QFYQQ–01", "EF-7QFYQQ-01"], // en dash from a phone keyboard
    ["7QFYQQ-1", "EF-7QFYQQ-01"],
  ])("ticket: %j → %s", (raw, code) => {
    expect(normalizeScanInput(raw)).toMatchObject({ kind: "ticket", code });
  });

  it.each([
    ["ef-7qfyqq", "EF-7QFYQQ"],
    ["7qfyqq", "EF-7QFYQQ"],
    ["EF-7QFYQQ", "EF-7QFYQQ"],
    ["EF7QFYQQ", "EF-7QFYQQ"],
  ])("order: %j → %s", (raw, code) => {
    expect(normalizeScanInput(raw)).toMatchObject({ kind: "order", code });
  });

  it("keeps a reference that itself starts with E and F", () => {
    // `EFAB23` is a legal six-character reference. Stripping "EF" from it would leave four.
    expect(normalizeScanInput("EFAB23")).toMatchObject({ kind: "order", code: "EF-EFAB23" });
  });

  it("maps O→0 and I/L→1 in the digit suffix only", () => {
    expect(normalizeScanInput("7QFYQQ-O1").code).toBe("EF-7QFYQQ-01");
    expect(normalizeScanInput("7QFYQQ-0I").code).toBe("EF-7QFYQQ-01");
    expect(normalizeScanInput("7QFYQQ-l2").code).toBe("EF-7QFYQQ-12");
  });

  it("never rewrites the reference part — the alphabet has no 0/O/1/I to map to", () => {
    expect(normalizeScanInput("7QFYQO-01").code).toBe("EF-7QFYQO-01");
    expect(normalizeScanInput("7QFYQ0-01").code).toBe("EF-7QFYQ0-01");
  });

  it("recognises a meal coupon code", () => {
    expect(normalizeScanInput("ef-7qfyqq-01-m")).toMatchObject({ kind: "meal", code: "EF-7QFYQQ-01-M" });
  });

  it.each(["Priya", "EF-7QF", "7QFYQQ-ABC", "7QFYQQ-01-X", ""])("unrecognised: %j", (raw) => {
    expect(normalizeScanInput(raw).kind).toBe("unrecognised");
  });

  it("keeps the verbatim cleaned form for exact matching", () => {
    expect(normalizeScanInput(" guest - 42 ").cleaned).toBe("GUEST-42");
  });
});

describe("isOneEditAway", () => {
  it.each([
    ["EF-7QFYQQ-01", "EF-7QFYQB-01", true], // substitution
    ["EF-7QFYQQ-01", "EF-7QFQYQ-01", true], // adjacent swap
    ["EF-7QFYQQ-01", "EF-7QFYQ-01", true], // deletion
    ["EF-7QFYQ-01", "EF-7QFYQQ-01", true], // insertion
    ["EF-7QFYQQ-01", "EF-7QFYQQ-01", false], // identical is not a suggestion
    ["EF-7QFYQQ-01", "EF-8KQ2M4-01", false],
    ["EF-7QFYQQ-01", "EF-7QFZZQ-01", false], // two substitutions
    ["ABCD", "BADC", false], // two swaps
  ])("%s vs %s → %s", (a, b, expected) => {
    expect(isOneEditAway(a, b)).toBe(expected);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("resolveScan — no list", () => {
  it.each(["entry", "food"] as const)("%s: no_list for QR and typed alike", (mode) => {
    const s = store({ manifest: null });
    expect(resolve(qr(ticketQr("tkt_1")), s, mode)).toEqual({ kind: "no_list", mode });
    expect(resolve(typed("EF-7QFYQQ-01"), s, mode)).toEqual({ kind: "no_list", mode });
  });
});

describe("resolveScan — camera, entry mode", () => {
  it("admits a genuine ticket, sends the QR, and is pending until the server answers", () => {
    const payload = ticketQr("tkt_1");
    const v = resolve(qr(payload), store(), "entry");
    expect(v).toMatchObject({
      kind: "admit",
      mode: "entry",
      ticketId: "tkt_1",
      couponId: null,
      code: "EF-7QFYQQ-01",
      name: "Asha Rao",
      send: { mode: "qr", qr: payload },
      pending: true,
    });
  });

  it("answers a rescan from this phone's own queue — already_in, offline-safe", () => {
    const q = [queued({ ticketId: "tkt_1", status: "pending", scannedAt: "2026-12-09T11:05:00.000Z" })];
    const v = resolve(qr(ticketQr("tkt_1")), store({ queue: q }), "entry");
    expect(v).toEqual({
      kind: "already_in",
      mode: "entry",
      code: "EF-7QFYQQ-01",
      name: "Asha Rao",
      evidence: {
        source: "this_phone",
        at: "2026-12-09T11:05:00.000Z",
        by: "Door A · Ravi",
        unsynced: true,
      },
    });
  });

  it("names the original admission when the queue learned it from a 409", () => {
    const q = [
      queued({ ticketId: "tkt_1", alreadyCheckedInAt: "2026-12-09T10:30:00.000Z", by: "Door B · Sana" }),
    ];
    const v = resolve(qr(ticketQr("tkt_1")), store({ queue: q }), "entry");
    expect(v).toMatchObject({
      kind: "already_in",
      evidence: { at: "2026-12-09T10:30:00.000Z", by: "Door B · Sana", unsynced: false },
    });
  });

  it("uses the earliest live record when there are several", () => {
    const q = [
      queued({ ticketId: "tkt_1", scannedAt: "2026-12-09T11:30:00.000Z" }),
      queued({ ticketId: "tkt_1", scannedAt: "2026-12-09T11:10:00.000Z" }),
    ];
    const v = resolve(qr(ticketQr("tkt_1")), store({ queue: q }), "entry");
    expect(v).toMatchObject({ evidence: { at: "2026-12-09T11:10:00.000Z" } });
  });

  it("does not count a failed queue entry as evidence — nobody was admitted on it", () => {
    const q = [queued({ ticketId: "tkt_1", status: "failed" })];
    expect(resolve(qr(ticketQr("tkt_1")), store({ queue: q }), "entry").kind).toBe("admit");
  });

  it("finds a record stored under the code (typed while the list lacked the ticket)", () => {
    const q = [queued({ ticketId: "EF-7QFYQQ-01", mode: "code", code: "EF-7QFYQQ-01" })];
    expect(resolve(qr(ticketQr("tkt_1")), store({ queue: q }), "entry").kind).toBe("already_in");
  });

  it("does not let a meal redemption answer for the door", () => {
    const q = [queued({ kind: "meal", couponId: "cm_1", ticketId: "tkt_1" })];
    expect(resolve(qr(ticketQr("tkt_1")), store({ queue: q }), "entry").kind).toBe("admit");
  });

  it("revoked ticket → revoked, not 'not found'", () => {
    const v = resolve(qr(ticketQr("tkt_1")), store({ manifest: manifest({ revoked: ["tkt_1"] }) }), "entry");
    expect(v).toEqual({ kind: "revoked", mode: "entry", code: null, name: null });
  });

  it("a meal coupon at the door → wrong_mode, never a forgery", () => {
    expect(resolve(qr(mealQr("cm_1")), store(), "entry")).toEqual({
      kind: "wrong_mode",
      mode: "entry",
      scanned: "food",
    });
  });

  it.each([
    ["WRONG_KEY", () => ticketQr("tkt_1", "v2")],
    ["BAD_SIGNATURE", () => `v1.tkt_1.${"A".repeat(43)}`],
    ["UNKNOWN", () => ticketQr("tkt_other_event")],
    ["MALFORMED", () => "https://example.com/not-a-ticket"],
  ])("refusal %s stays distinct, with no server lookup for a camera scan", (reason, payload) => {
    const v = resolve(qr(payload()), store(), "entry");
    expect(v).toEqual({
      kind: "not_found",
      mode: "entry",
      reason,
      input: null,
      inputKind: "qr",
      suggestions: [],
      serverLookup: false,
    });
  });
});

describe("resolveScan — camera, food mode", () => {
  it("serves a genuine coupon", () => {
    const payload = mealQr("cm_1");
    expect(resolve(qr(payload), store(), "food")).toMatchObject({
      kind: "admit",
      mode: "food",
      ticketId: "tkt_1",
      couponId: "cm_1",
      code: "EF-7QFYQQ-01-M",
      tierName: "Meal",
      send: { mode: "qr", qr: payload },
    });
  });

  it("this phone already served it → food_coupon_used from this_phone", () => {
    const q = [queued({ kind: "meal", couponId: "cm_1", ticketId: "tkt_1" })];
    expect(resolve(qr(mealQr("cm_1")), store({ queue: q }), "food")).toMatchObject({
      kind: "food_coupon_used",
      evidence: { source: "this_phone" },
    });
  });

  it("another counter served it (from the delta) → food_coupon_used from manifest", () => {
    const m = manifest({ redeemedMeals: [{ couponId: "cm_1", at: "2026-12-09T13:00:00.000Z", by: "Counter 2" }] });
    expect(resolve(qr(mealQr("cm_1")), store({ manifest: m }), "food")).toEqual({
      kind: "food_coupon_used",
      mode: "food",
      code: "EF-7QFYQQ-01-M",
      name: "Asha Rao",
      evidence: { source: "manifest", at: "2026-12-09T13:00:00.000Z", by: "Counter 2", unsynced: false },
    });
  });

  it("a check-in does not count as a meal", () => {
    const q = [queued({ ticketId: "tkt_1" })];
    expect(resolve(qr(mealQr("cm_1")), store({ queue: q }), "food").kind).toBe("admit");
  });

  it("an entry ticket at the counter → wrong_mode", () => {
    expect(resolve(qr(ticketQr("tkt_1")), store(), "food")).toEqual({
      kind: "wrong_mode",
      mode: "food",
      scanned: "entry",
    });
  });

  it("a refunded ticket's meal → revoked", () => {
    expect(resolve(qr(mealQr("cm_1")), store({ manifest: manifest({ revoked: ["tkt_1"] }) }), "food").kind).toBe(
      "revoked"
    );
  });

  it("forged coupon → not_found BAD_SIGNATURE", () => {
    expect(resolve(qr(`v1.meal:cm_1.${"B".repeat(43)}`), store(), "food")).toMatchObject({
      kind: "not_found",
      reason: "BAD_SIGNATURE",
    });
  });
});

describe("resolveScan — typed, entry mode", () => {
  it.each(["EF-7QFYQQ-01", "ef-7qfyqq-01", "7QFYQQ-01", "7qfyqq01", "EF 7QFYQQ 01"])(
    "%j admits and sends the canonical code",
    (text) => {
      expect(resolve(typed(text), store(), "entry")).toMatchObject({
        kind: "admit",
        ticketId: "tkt_1",
        send: { mode: "code", code: "EF-7QFYQQ-01" },
      });
    }
  );

  it("matches an odd-shaped legacy code verbatim", () => {
    expect(resolve(typed(" guest-42 "), store(), "entry")).toMatchObject({
      kind: "admit",
      ticketId: "tkt_legacy",
      send: { mode: "code", code: "GUEST-42" },
    });
  });

  it("refuses a revoked ticket typed by hand (it used to read green offline)", () => {
    expect(resolve(typed("EF-7QFYQQ-02"), store({ manifest: manifest({ revoked: ["tkt_2"] }) }), "entry")).toEqual({
      kind: "revoked",
      mode: "entry",
      code: "EF-7QFYQQ-02",
      name: "Vikram Rao",
    });
  });

  it("a typed rescan → already_in", () => {
    const q = [queued({ ticketId: "tkt_1", mode: "code", code: "EF-7QFYQQ-01" })];
    expect(resolve(typed("7qfyqq-01"), store({ queue: q }), "entry").kind).toBe("already_in");
  });

  describe("order codes (F2)", () => {
    it("EF-7QFYQQ → order_match listing every ticket in the order, in code order", () => {
      const v = resolve(typed("EF-7QFYQQ"), store(), "entry");
      expect(v.kind).toBe("order_match");
      if (v.kind !== "order_match") return;
      expect(v.reference).toBe("EF-7QFYQQ");
      expect(v.tickets.map((t) => t.code)).toEqual(["EF-7QFYQQ-01", "EF-7QFYQQ-02", "EF-7QFYQQ-03"]);
      expect(v.tickets.every((t) => t.status === "ready")).toBe(true);
    });

    it("works lowercased and without the prefix", () => {
      expect(resolve(typed("7qfyqq"), store(), "entry").kind).toBe("order_match");
    });

    it("marks siblings this phone already admitted, and revoked ones", () => {
      const q = [queued({ ticketId: "tkt_1", scannedAt: "2026-12-09T09:12:00.000Z" })];
      const v = resolve(typed("EF-7QFYQQ"), store({ queue: q, manifest: manifest({ revoked: ["tkt_3"] }) }), "entry");
      if (v.kind !== "order_match") throw new Error(v.kind);
      expect(v.tickets.map((t) => t.status)).toEqual(["in", "ready", "revoked"]);
      expect(v.tickets[0].evidence).toMatchObject({ source: "this_phone", at: "2026-12-09T09:12:00.000Z" });
      expect(v.tickets[1].evidence).toBeNull();
    });

    it("never auto-admits — even an order holding exactly one ticket", () => {
      const v = resolve(typed("EF-8KQ2M4"), store(), "entry");
      expect(v.kind).toBe("order_match");
      if (v.kind !== "order_match") return;
      expect(v.tickets).toHaveLength(1);
    });

    it("an order with nothing on this list → not_found, no server lookup, nearby references suggested", () => {
      const v = resolve(typed("EF-7QFYQB"), store(), "entry");
      expect(v).toMatchObject({
        kind: "not_found",
        reason: "UNKNOWN",
        input: "EF-7QFYQB",
        inputKind: "order",
        serverLookup: false,
        suggestions: [{ code: "EF-7QFYQQ", name: "Asha Rao" }],
      });
    });
  });

  it("a meal coupon code typed at the door → wrong_mode", () => {
    expect(resolve(typed("ef-7qfyqq-01-m"), store(), "entry")).toEqual({
      kind: "wrong_mode",
      mode: "entry",
      scanned: "food",
    });
  });

  it("a ticket code not on this list → not_found with a server lookup and 'did you mean'", () => {
    const v = resolve(typed("EF-7QFYQB-01"), store(), "entry");
    expect(v).toEqual({
      kind: "not_found",
      mode: "entry",
      reason: "UNKNOWN",
      input: "EF-7QFYQB-01",
      inputKind: "ticket",
      suggestions: [{ code: "EF-7QFYQQ-01", name: "Asha Rao" }],
      serverLookup: true,
    });
  });

  it("caps suggestions at three", () => {
    const many = Array.from({ length: 6 }, (_, i) => ticket(`t_${i}`, `EF-AAAAA${"23456789"[i]}-01`, `P${i}`));
    const v = resolve(typed("EF-AAAAAZ-01"), store({ manifest: manifest({ tickets: many }) }), "entry");
    expect(v.kind === "not_found" && v.suggestions.length).toBe(3);
  });

  it("an unknown code typed earlier on this phone → already_in from its own record", () => {
    const q = [queued({ ticketId: "EF-9ZZZZZ-01", mode: "code", code: "EF-9ZZZZZ-01", status: "pending" })];
    expect(resolve(typed("9zzzzz-01"), store({ queue: q }), "entry")).toMatchObject({
      kind: "already_in",
      code: "EF-9ZZZZZ-01",
      evidence: { source: "this_phone", unsynced: true },
    });
  });

  it("unrecognised text keeps the server lookup it had before", () => {
    expect(resolve(typed("Priya"), store(), "entry")).toMatchObject({
      kind: "not_found",
      inputKind: "unrecognised",
      serverLookup: true,
    });
  });
});

describe("resolveScan — typed, food mode", () => {
  it("serves a coupon typed in lower case without the prefix", () => {
    expect(resolve(typed("7qfyqq-01-m"), store(), "food")).toMatchObject({
      kind: "admit",
      couponId: "cm_1",
      send: { mode: "code", code: "EF-7QFYQQ-01-M" },
    });
  });

  it("an already-redeemed coupon (delta) → food_coupon_used", () => {
    const m = manifest({ redeemedMeals: [{ couponId: "cm_1", at: null, by: "another scanner" }] });
    expect(resolve(typed("EF-7QFYQQ-01-M"), store({ manifest: m }), "food").kind).toBe("food_coupon_used");
  });

  it("served on this phone → food_coupon_used", () => {
    const q = [queued({ kind: "meal", couponId: "cm_1" })];
    expect(resolve(typed("EF-7QFYQQ-01-M"), store({ queue: q }), "food").kind).toBe("food_coupon_used");
  });

  it("a refunded ticket's coupon → revoked", () => {
    expect(resolve(typed("EF-7QFYQQ-01-M"), store({ manifest: manifest({ revoked: ["tkt_1"] }) }), "food").kind).toBe(
      "revoked"
    );
  });

  it("an entry ticket code typed at the counter → wrong_mode", () => {
    expect(resolve(typed("EF-7QFYQQ-01"), store(), "food")).toEqual({
      kind: "wrong_mode",
      mode: "food",
      scanned: "entry",
    });
  });

  it("an unknown coupon → not_found, never a server lookup", () => {
    expect(resolve(typed("EF-7QFYQB-01-M"), store(), "food")).toMatchObject({
      kind: "not_found",
      mode: "food",
      serverLookup: false,
      suggestions: [{ code: "EF-7QFYQQ-01-M" }],
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("resolveScan — check-ins from other phones (manifest evidence, PROPOSAL-progress §A)", () => {
  const elsewhere = { ticketId: "tkt_1", at: "2026-12-09T10:30:00.000Z", by: "Gate 3" };

  it("a ticket another gate let in is amber offline, naming that gate — camera", () => {
    const v = resolve(qr(ticketQr("tkt_1")), store({ manifest: manifest({ checkedIn: [elsewhere] }) }), "entry");
    expect(v).toMatchObject({
      kind: "already_in",
      evidence: { source: "manifest", at: elsewhere.at, by: "Gate 3", unsynced: false },
    });
  });

  it("the same for a typed code — no path to green around the server's record", () => {
    const v = resolve(typed("7qfyqq 01"), store({ manifest: manifest({ checkedIn: [elsewhere] }) }), "entry");
    expect(v).toMatchObject({ kind: "already_in", evidence: { source: "manifest", by: "Gate 3" } });
  });

  it("an order picker marks the ticket in, with the server's evidence", () => {
    const v = resolve(typed("EF-7QFYQQ"), store({ manifest: manifest({ checkedIn: [elsewhere] }) }), "entry");
    if (v.kind !== "order_match") throw new Error(v.kind);
    expect(v.tickets.map((t) => t.status)).toEqual(["in", "ready", "ready"]);
    expect(v.tickets[0].evidence).toMatchObject({ source: "manifest", by: "Gate 3" });
  });

  it("the earlier record wins: another gate first, then this phone's unsent scan", () => {
    const mine = queued({ ticketId: "tkt_1", scannedAt: "2026-12-09T11:00:00.000Z", status: "pending" });
    const v = resolve(
      qr(ticketQr("tkt_1")),
      store({ manifest: manifest({ checkedIn: [elsewhere] }), queue: [mine] }),
      "entry"
    );
    expect(v).toMatchObject({ kind: "already_in", evidence: { source: "manifest", by: "Gate 3" } });
  });

  it("this phone first, then the server echoes the same latch: the phone's record is kept", () => {
    const mine = queued({ ticketId: "tkt_1", scannedAt: "2026-12-09T10:29:58.000Z", status: "sent" });
    const echo = { ticketId: "tkt_1", at: "2026-12-09T10:30:00.000Z", by: "Door A · Ravi" };
    const v = resolve(qr(ticketQr("tkt_1")), store({ manifest: manifest({ checkedIn: [echo] }), queue: [mine] }), "entry");
    expect(v).toMatchObject({ kind: "already_in", evidence: { source: "this_phone" } });
  });

  it("a record with no readable time still refuses — and loses to a timed one", () => {
    const v = resolve(
      qr(ticketQr("tkt_1")),
      store({ manifest: manifest({ checkedIn: [{ ticketId: "tkt_1", at: null, by: "another scanner" }] }) }),
      "entry"
    );
    expect(v).toMatchObject({ kind: "already_in", evidence: { source: "manifest", at: null } });
  });

  it("a record for one ticket says nothing about its siblings", () => {
    const v = resolve(qr(ticketQr("tkt_2")), store({ manifest: manifest({ checkedIn: [elsewhere] }) }), "entry");
    expect(v.kind).toBe("admit");
  });

  it("a cached list from before the field existed (no checkedIn) still admits", () => {
    const m = manifest();
    delete (m as Partial<CachedManifest>).checkedIn;
    expect(resolve(qr(ticketQr("tkt_1")), store({ manifest: m }), "entry").kind).toBe("admit");
  });

  it("revoked outranks a check-in record", () => {
    const v = resolve(
      typed("EF-7QFYQQ-01"),
      store({ manifest: manifest({ checkedIn: [elsewhere], revoked: ["tkt_1"] }) }),
      "entry"
    );
    expect(v.kind).toBe("revoked");
  });
});

describe("resolveServerAnswer — the server can only downgrade an admit", () => {
  const entryAdmit = resolveScan(qr(ticketQr("tkt_1")), store(), "entry") as AdmitVerdict;
  const foodAdmit = resolveScan(qr(mealQr("cm_1")), store(), "food") as AdmitVerdict;
  const typedAdmit = resolveScan(typed("EF-7QFYQQ-01"), store(), "entry") as AdmitVerdict;

  const check = (v: ScanVerdict) => {
    expect(scanVerdictSchema.safeParse(v).success).toBe(true);
    return v;
  };

  it("confirmed → admit, no longer pending", () => {
    expect(check(resolveServerAnswer(entryAdmit, { kind: "confirmed", checkedInAt: "x" }))).toMatchObject({
      kind: "admit",
      pending: false,
    });
  });

  it("queued (offline / slow) → still admit, pending", () => {
    expect(check(resolveServerAnswer(entryAdmit, { kind: "queued", transport: true }))).toMatchObject({
      kind: "admit",
      pending: true,
    });
  });

  it("409 at the door → already_in from the server, with time and who", () => {
    expect(
      check(resolveServerAnswer(entryAdmit, { kind: "duplicate", alreadyCheckedInAt: "2026-12-09T10:00:00.000Z", by: "Sana" }))
    ).toEqual({
      kind: "already_in",
      mode: "entry",
      code: "EF-7QFYQQ-01",
      name: "Asha Rao",
      evidence: { source: "server", at: "2026-12-09T10:00:00.000Z", by: "Sana", unsynced: false },
    });
  });

  it("409 at the counter → food_coupon_used", () => {
    expect(check(resolveServerAnswer(foodAdmit, { kind: "duplicate", alreadyCheckedInAt: null, by: "Counter 2" })).kind).toBe(
      "food_coupon_used"
    );
  });

  it("403 WRONG_EVENT → wrong_event (only the server can know this)", () => {
    expect(
      check(resolveServerAnswer(entryAdmit, { kind: "rejected", reason: "WRONG_EVENT", message: "" }))
    ).toEqual({ kind: "wrong_event", mode: "entry", code: "EF-7QFYQQ-01", name: "Asha Rao" });
  });

  it("403 REFUNDED → revoked", () => {
    expect(check(resolveServerAnswer(foodAdmit, { kind: "rejected", reason: "REFUNDED", message: "" })).kind).toBe("revoked");
  });

  it("403 BAD_SIGNATURE → not_found BAD_SIGNATURE, keyed to how it was presented", () => {
    expect(check(resolveServerAnswer(entryAdmit, { kind: "rejected", reason: "BAD_SIGNATURE", message: "" }))).toMatchObject({
      kind: "not_found",
      reason: "BAD_SIGNATURE",
      inputKind: "qr",
      input: null,
    });
    expect(check(resolveServerAnswer(typedAdmit, { kind: "rejected", reason: "BAD_SIGNATURE", message: "" }))).toMatchObject({
      inputKind: "ticket",
      input: "EF-7QFYQQ-01",
    });
  });
});

describe("resolveLookupAnswer — a typed code this list does not have", () => {
  const local = resolveScan(typed("EF-9ZZZZZ-01"), store(), "entry") as NotFoundVerdict;

  it("precondition: it asked for a lookup", () => {
    expect(local).toMatchObject({ kind: "not_found", serverLookup: true });
  });

  it("unanswered → LOOKUP_FAILED, nobody admitted", () => {
    expect(resolveLookupAnswer(local, { answer: { kind: "queued", transport: true }, answered: false })).toMatchObject({
      kind: "not_found",
      reason: "LOOKUP_FAILED",
      serverLookup: false,
    });
  });

  it("confirmed by the server → admit, not pending", () => {
    expect(resolveLookupAnswer(local, { answer: { kind: "confirmed", checkedInAt: "x" }, answered: true })).toMatchObject({
      kind: "admit",
      code: "EF-9ZZZZZ-01",
      pending: false,
    });
  });

  it("409 → already_in from the server", () => {
    expect(
      resolveLookupAnswer(local, { answer: { kind: "duplicate", alreadyCheckedInAt: null, by: "Door B" }, answered: true })
    ).toMatchObject({ kind: "already_in", evidence: { source: "server", by: "Door B" } });
  });

  it("server has no such code → NOT_ON_SERVER", () => {
    expect(
      resolveLookupAnswer(local, { answer: { kind: "rejected", reason: "BAD_SIGNATURE", message: "" }, answered: true })
    ).toMatchObject({ kind: "not_found", reason: "NOT_ON_SERVER" });
  });

  it("refunded / wrong event map to their own kinds", () => {
    expect(
      resolveLookupAnswer(local, { answer: { kind: "rejected", reason: "REFUNDED", message: "" }, answered: true }).kind
    ).toBe("revoked");
    expect(
      resolveLookupAnswer(local, { answer: { kind: "rejected", reason: "WRONG_EVENT", message: "" }, answered: true }).kind
    ).toBe("wrong_event");
  });

  it("answered but still queued → LOOKUP_FAILED, never green", () => {
    expect(resolveLookupAnswer(local, { answer: { kind: "queued" }, answered: true })).toMatchObject({
      reason: "LOOKUP_FAILED",
    });
  });
});

describe("a refusal the server already gave this phone is not forgotten (review 2026-12-09)", () => {
  // A drain that gets a 403 marks the entry failed WITH a reason. The revocation reaches the
  // manifest only on the next delta; a rescan in between used to read green again.
  const refused = (over: Partial<QueuedCheckin> = {}) =>
    queued({ ticketId: "tkt_1", status: "failed", rejectedReason: "REFUNDED", ...over });

  it("camera, typed, order picker and both meal paths all refuse", () => {
    const s = store({ queue: [refused()] });
    expect(resolve(qr(ticketQr("tkt_1")), s, "entry")).toMatchObject({ kind: "revoked", code: "EF-7QFYQQ-01" });
    expect(resolve(typed("7qfyqq 01"), s, "entry").kind).toBe("revoked");
    const order = resolve(typed("EF-7QFYQQ"), s, "entry");
    expect(order.kind === "order_match" && order.tickets.find((t) => t.id === "tkt_1")?.status).toBe("revoked");
    expect(resolve(qr(mealQr("cm_1")), s, "food").kind).toBe("revoked");
    expect(resolve(typed("EF-7QFYQQ-01-M"), s, "food").kind).toBe("revoked");
  });

  it("a refusal for a meal entry refuses the door too — the refund is the ticket's", () => {
    const s = store({ queue: [refused({ kind: "meal", couponId: "cm_1" })] });
    expect(resolve(qr(ticketQr("tkt_1")), s, "entry").kind).toBe("revoked");
  });

  it("wrong event maps to its own card", () => {
    const s = store({ queue: [refused({ rejectedReason: "WRONG_EVENT" })] });
    expect(resolve(qr(ticketQr("tkt_1")), s, "entry").kind).toBe("wrong_event");
  });

  it("an abandoned lookup (failed, no reason) says nothing about the ticket", () => {
    expect(refusedOnPhone(manifest(), [queued({ ticketId: "tkt_1", status: "failed" })], "tkt_1")).toBeNull();
    expect(resolve(qr(ticketQr("tkt_1")), store({ queue: [queued({ ticketId: "tkt_1", status: "failed" })] }), "entry").kind).toBe(
      "admit"
    );
  });

  it("a refusal for one ticket says nothing about its siblings", () => {
    expect(resolve(qr(ticketQr("tkt_2")), store({ queue: [refused()] }), "entry").kind).toBe("admit");
  });
});

describe("resolveLookupAnswer — this phone's own abandoned lookup echoed back (review 2026-12-09)", () => {
  const local = resolveScan(typed("EF-9ZZZZZ-01"), store(), "entry") as NotFoundVerdict;
  // The first try gave up on the phone at 11:00:00 and committed on the server at 11:00:09.
  const abandoned = queued({
    ticketId: "EF-9ZZZZZ-01",
    mode: "code",
    code: "EF-9ZZZZZ-01",
    status: "failed",
    scannedAt: "2026-12-09T11:00:00.000Z",
  });
  const dup = (by: string, at = "2026-12-09T11:00:09.000Z") => ({
    answer: { kind: "duplicate" as const, alreadyCheckedInAt: at, by },
    answered: true,
  });

  it("the 409 names this phone and follows its abandoned try → admit, flagged recovered", () => {
    const v = resolveLookupAnswer(local, dup("Door A · Ravi"), { queue: [abandoned], operator: "Door A · Ravi" });
    expect(scanVerdictSchema.safeParse(v).success).toBe(true);
    expect(v).toMatchObject({ kind: "admit", code: "EF-9ZZZZZ-01", pending: false, recovered: true });
  });

  it("another scanner's 409 stays amber", () => {
    expect(resolveLookupAnswer(local, dup("Gate 3"), { queue: [abandoned], operator: "Door A · Ravi" }).kind).toBe(
      "already_in"
    );
  });

  it("no abandoned try on this phone → amber, even under the same label", () => {
    expect(resolveLookupAnswer(local, dup("Door A · Ravi"), { queue: [], operator: "Door A · Ravi" }).kind).toBe("already_in");
  });

  it("a refused entry is not an abandoned one", () => {
    const refusedEntry = { ...abandoned, rejectedReason: "REFUNDED" as const };
    expect(
      resolveLookupAnswer(local, dup("Door A · Ravi"), { queue: [refusedEntry], operator: "Door A · Ravi" }).kind
    ).toBe("already_in");
  });

  it("no operator label → amber: the label is the evidence", () => {
    expect(resolveLookupAnswer(local, dup("Door A · Ravi"), { queue: [abandoned], operator: null }).kind).toBe("already_in");
  });

  it("a check-in long before or after the abandoned try → amber", () => {
    expect(
      resolveLookupAnswer(local, dup("Door A · Ravi", "2026-12-09T09:00:00.000Z"), {
        queue: [abandoned],
        operator: "Door A · Ravi",
      }).kind
    ).toBe("already_in");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("verdictPersistence (F1)", () => {
  const samples: ScanVerdict[] = [
    resolveScan(qr(ticketQr("tkt_1")), store(), "entry"),
    resolveScan(qr(ticketQr("tkt_1")), store({ queue: [queued({ ticketId: "tkt_1" })] }), "entry"),
    resolveScan(qr(mealQr("cm_1")), store({ queue: [queued({ kind: "meal", couponId: "cm_1" })] }), "food"),
    resolveScan(typed("EF-7QFYQQ"), store(), "entry"),
    resolveScan(typed("EF-9ZZZZZ-01"), store(), "entry"),
    { kind: "wrong_event", mode: "entry", code: null, name: null },
    resolveScan(qr(mealQr("cm_1")), store(), "entry"),
    resolveScan(qr(ticketQr("tkt_1")), store({ manifest: manifest({ revoked: ["tkt_1"] }) }), "entry"),
    resolveScan(qr(ticketQr("tkt_1")), store({ manifest: null }), "entry"),
  ];

  it("the samples cover every kind in the union", () => {
    const kinds = new Set(samples.map((s) => s.kind));
    expect([...kinds].sort()).toEqual(
      scanVerdictSchema.options.map((o) => o.shape.kind.value).sort()
    );
  });

  it("only admit clears itself, after 2 s by default", () => {
    for (const v of samples) {
      expect(verdictPersistence(v)).toEqual({ autoDismissMs: v.kind === "admit" ? ADMIT_RESUME_MS : null });
    }
    expect(ADMIT_RESUME_MS).toBe(2000);
  });

  it("the admit delay is configurable; nothing else becomes timed", () => {
    for (const v of samples) {
      expect(verdictPersistence(v, { admitResumeMs: 3500 }).autoDismissMs).toBe(v.kind === "admit" ? 3500 : null);
    }
  });
});

describe("createScanDebouncer", () => {
  it("swallows the identical code within 1.5 s", () => {
    const d = createScanDebouncer();
    expect(SCAN_DEBOUNCE_MS).toBe(1500);
    expect(d.accept("qr:A", 0)).toBe(true);
    expect(d.accept("qr:A", 1499)).toBe(false);
  });

  it("does NOT swallow a different code inside the window", () => {
    const d = createScanDebouncer();
    expect(d.accept("qr:A", 0)).toBe(true);
    expect(d.accept("qr:B", 100)).toBe(true);
    // …and A after B is a new presentation too.
    expect(d.accept("qr:A", 200)).toBe(true);
  });

  it("accepts the same code once it has been away for the whole window", () => {
    const d = createScanDebouncer();
    expect(d.accept("qr:A", 0)).toBe(true);
    expect(d.accept("qr:A", 1500)).toBe(true);
  });

  it("slides: a code held in frame is one scan, however long it is held", () => {
    const d = createScanDebouncer();
    const results = [0, 160, 1000, 2000, 3000, 4400].map((t) => d.accept("qr:A", t));
    expect(results).toEqual([true, false, false, false, false, false]);
    expect(d.accept("qr:A", 4400 + 1500)).toBe(true);
  });

  it("touch() keeps a held code suppressed while a verdict is on screen", () => {
    const d = createScanDebouncer();
    expect(d.accept("qr:A", 0)).toBe(true);
    // Verdict showing for 2 s; the admitted QR is still in frame and only touched.
    for (const t of [500, 1000, 1500, 2000]) d.touch("qr:A", t);
    expect(d.accept("qr:A", 2100), "the held ticket must not re-fire as amber").toBe(false);
  });

  it("touch() never records a different code — the next person is not swallowed", () => {
    const d = createScanDebouncer();
    expect(d.accept("qr:A", 0)).toBe(true);
    d.touch("qr:B", 1000); // B seen while A's verdict was showing, and ignored
    expect(d.accept("qr:B", 1100), "B is a new scan once the card clears").toBe(true);
  });

  it("reset() lets an intentional repeat through (mode change, 'Scan again')", () => {
    const d = createScanDebouncer();
    d.accept("qr:A", 0);
    d.reset();
    expect(d.accept("qr:A", 10)).toBe(true);
  });

  it("window is configurable", () => {
    const d = createScanDebouncer(500);
    d.accept("qr:A", 0);
    expect(d.accept("qr:A", 600)).toBe(true);
  });

  it("typed codes are keyed on what they normalise to", () => {
    expect(scanKey(typed("ef-7qfyqq-01"))).toBe(scanKey(typed("EF 7QFYQQ 01")));
    expect(scanKey(typed("EF-7QFYQQ-01"))).not.toBe(scanKey(typed("EF-7QFYQQ-02")));
    expect(scanKey(qr(" v1.x.y "))).toBe("qr:v1.x.y");
  });
});
