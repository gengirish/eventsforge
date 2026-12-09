import { describe, expect, it } from "vitest";
import { foldName, searchByName, NAME_SEARCH_LIMIT } from "@/components/scan/name-search";
import { admissions, type ProgressManifest } from "@/components/scan/scanner-status";
import type { QueuedCheckin } from "@/lib/scanner-store";

/**
 * "Search by name" (Phase 4). It reads the cached list only, so it works offline, and it returns
 * codes for the resolver — never a verdict. These pin the matching rules and the badges.
 */

const t = (id: string, name: string, code = `EF-ABCDEF-${id.slice(-2)}`, tierName = "General") => ({
  id,
  code,
  name,
  tierName,
  hmac: "h",
  checkedInAt: null,
  checkedInBy: null,
});

const manifest = (over: Partial<ProgressManifest> = {}): ProgressManifest => ({
  tickets: [
    t("tkt_01", "Priya Sharma"),
    t("tkt_02", "Priyanka Rao"),
    t("tkt_03", "Arjun Sharma"),
    t("tkt_04", "Zoë O'Brien-Iyer"),
    t("tkt_05", "Riya Patel"),
  ],
  meals: [{ couponId: "cpn_1", code: "EF-ABCDEF-01-M", ticketId: "tkt_01", name: "Priya Sharma", hmac: "h", redeemedAt: null }],
  revoked: [],
  checkedIn: [],
  redeemedMeals: [],
  serverCheckIns: true,
  syncedAt: "2026-12-09T13:00:00.000Z",
  cachedAt: "2026-12-09T12:00:00.000Z",
  ...over,
});

const queued = (over: Partial<QueuedCheckin>): QueuedCheckin => ({
  id: "q1",
  eventId: "evt",
  ticketId: "tkt_03",
  mode: "code",
  code: "EF-ABCDEF-03",
  scannedAt: "2026-12-09T13:30:00.000Z",
  status: "pending",
  attempts: 0,
  ...over,
});

const names = (r: ReturnType<typeof searchByName>) => (r.kind === "results" ? r.matches.map((m) => m.name) : r.kind);

describe("foldName", () => {
  it("drops case, accents and punctuation", () => {
    expect(foldName("Zoë O'Brien-Iyer")).toBe("zoe o brien iyer");
    expect(foldName("  ÁNGEL  ")).toBe("angel");
  });
});

describe("searchByName", () => {
  const base = { mode: "entry" as const, manifest: manifest(), queue: [] };

  it("needs two letters before it searches", () => {
    expect(searchByName({ ...base, query: "p" })).toEqual({ kind: "too_short" });
    expect(searchByName({ ...base, query: " p  " })).toEqual({ kind: "too_short" });
  });

  it("every typed word must start a word in the name — 'pri sha' finds Priya Sharma only", () => {
    expect(names(searchByName({ ...base, query: "pri sha" }))).toEqual(["Priya Sharma"]);
  });

  it("a mid-word fragment does not match: 'riya' finds Riya, not Priya", () => {
    expect(names(searchByName({ ...base, query: "riya" }))).toEqual(["Riya Patel"]);
  });

  it("ranks exact, then starts-with, then the rest, alphabetically within each", () => {
    expect(names(searchByName({ ...base, query: "sharma" }))).toEqual(["Arjun Sharma", "Priya Sharma"]);
    expect(names(searchByName({ ...base, query: "priya sharma" }))).toEqual(["Priya Sharma"]);
    expect(names(searchByName({ ...base, query: "priy" }))).toEqual(["Priya Sharma", "Priyanka Rao"]);
  });

  it("ignores accents and punctuation in both the query and the name", () => {
    expect(names(searchByName({ ...base, query: "zoe obrien" }))).toEqual([]);
    expect(names(searchByName({ ...base, query: "zoe o'brien" }))).toEqual(["Zoë O'Brien-Iyer"]);
    expect(names(searchByName({ ...base, query: "ZOË IYER" }))).toEqual(["Zoë O'Brien-Iyer"]);
  });

  it("caps the list and reports the true total", () => {
    const many = Array.from({ length: 30 }, (_, i) => t(`tkt_${i + 10}`, `Asha ${String(i).padStart(2, "0")}`));
    const r = searchByName({ ...base, manifest: manifest({ tickets: many }), query: "asha" });
    expect(r.kind === "results" && r.matches.length).toBe(NAME_SEARCH_LIMIT);
    expect(r.kind === "results" && r.total).toBe(30);
  });

  it("returns codes, and badges who is in (server or this phone) and who was refunded", () => {
    const r = searchByName({
      mode: "entry",
      manifest: manifest({
        checkedIn: [{ ticketId: "tkt_01", at: "2026-12-09T13:42:00.000Z", by: "Gate 3" }],
        revoked: ["tkt_02"],
      }),
      queue: [queued({})],
      query: "pri",
    });
    expect(r.kind === "results" && r.matches).toEqual([
      { code: "EF-ABCDEF-01", name: "Priya Sharma", tierName: "General", status: "in", at: "2026-12-09T13:42:00.000Z" },
      { code: "EF-ABCDEF-02", name: "Priyanka Rao", tierName: "General", status: "revoked", at: null },
    ]);
    const arjun = searchByName({ mode: "entry", manifest: manifest(), queue: [queued({})], query: "arjun" });
    expect(arjun.kind === "results" && arjun.matches[0].status).toBe("in");
  });

  it("a refusal the server sent back badges Refunded before the delta arrives", () => {
    const r = searchByName({
      ...base,
      queue: [queued({ status: "failed", rejectedReason: "REFUNDED" })],
      query: "arjun",
    });
    expect(r.kind === "results" && r.matches[0].status).toBe("revoked");
  });

  it("a failed queue entry is not 'in' — nobody was admitted on it", () => {
    const r = searchByName({ ...base, queue: [queued({ status: "failed" })], query: "arjun" });
    expect(r.kind === "results" && r.matches[0].status).toBe("ready");
  });

  it("in food mode it searches coupons and returns coupon codes", () => {
    const r = searchByName({ ...base, mode: "food", query: "priya" });
    expect(r.kind === "results" && r.matches).toEqual([
      { code: "EF-ABCDEF-01-M", name: "Priya Sharma", tierName: "General", status: "ready", at: null },
    ]);
  });
});

describe("admissions — shared by the progress bar and the search badges", () => {
  it("keeps the earliest time when the server and this phone both know", () => {
    const { done } = admissions({
      mode: "entry",
      manifest: manifest({ checkedIn: [{ ticketId: "tkt_03", at: "2026-12-09T13:40:00.000Z", by: "Gate 1" }] }),
      queue: [queued({ scannedAt: "2026-12-09T13:30:00.000Z" })],
    });
    expect(done.get("tkt_03")).toBe("2026-12-09T13:30:00.000Z");
  });

  it("ignores the server's records when it sends no check-in state", () => {
    const { done } = admissions({
      mode: "entry",
      manifest: manifest({
        serverCheckIns: false,
        checkedIn: [{ ticketId: "tkt_01", at: "2026-12-09T13:40:00.000Z", by: "x" }],
      }),
      queue: [],
    });
    expect(done.size).toBe(0);
  });

  it("excludes revoked tickets from what the door is waiting for", () => {
    const { subjects } = admissions({ mode: "entry", manifest: manifest({ revoked: ["tkt_01"] }), queue: [] });
    expect(subjects.has("tkt_01")).toBe(false);
    expect(subjects.size).toBe(4);
  });
});
