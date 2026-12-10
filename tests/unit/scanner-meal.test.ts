import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  applyDelta,
  countLocal,
  enqueueCheckin,
  enqueueRedemption,
  findLocalCheckin,
  findLocalRedemption,
  loadManifest,
  markSynced,
  saveManifest,
  verifyAgainstManifest,
  verifyMealAgainstManifest,
  type CachedManifest,
  type RedeemedMealRecord,
} from "@/lib/scanner-store";
import type { EventManifestDto, ManifestMealDto, ManifestTicketDto } from "@/app/api/_dto";

/**
 * The food counter's half of the offline brain.
 *
 * `tests/unit/scanner-store.test.ts` is the model and this file extends it to meals. Two rules
 * carried over verbatim, because both were learned the expensive way:
 *
 *   1. **Never a self-consistent fixture.** The manifest ships a *truncated* 24-char digest and
 *      a QR carries the full 43. A client once compared them with `!==` and refused every
 *      genuine ticket at a real door, while its unit test stayed green because the fixture used
 *      the same string on both sides. So the fixtures here compute a real HMAC over the real
 *      subject (`v1.meal:{couponId}`) and truncate it, exactly as the server does.
 *   2. **A refusal is a sentence an operator reads at speed.** `WRONG_TYPE` and `BAD_SIGNATURE`
 *      must never collapse into each other in either direction, and `UNKNOWN` must not be
 *      dressed up as either — "switch to Food mode" sends an operator to a second screen that
 *      also refuses the code, which is two refusals for one problem with a queue waiting.
 */

const SECRET = "scanner-meal-fixture-secret";

/** The server's construction: HMAC over `{version}.{subject}`, base64url, 43 chars. */
function fullDigest(subject: string, version = "v1"): string {
  return createHmac("sha256", SECRET).update(`${version}.${subject}`, "utf8").digest("base64url");
}

/** What the manifest actually ships — the first 24 characters of the above. */
const TRUNC = 24;
function shipped(subject: string, version = "v1"): string {
  return fullDigest(subject, version).slice(0, TRUNC);
}

const COUPON_ID = "cmeal_alpha";
const TICKET_ID = "tkt_alpha";

/**
 * The hmac is derived from the *resulting* id rather than fixed, so an override cannot leave a
 * fixture whose stored digest belongs to a different credential — which would make a genuine
 * scan fail for a reason that has nothing to do with the code under test.
 */
const ticket = (over: Partial<ManifestTicketDto> = {}): ManifestTicketDto => {
  const merged = {
    id: TICKET_ID,
    code: "EF-AAA111-01",
    name: "Priya Sharma",
    tierName: "Dinner Pass",
    hmac: "",
    checkedInAt: null,
    checkedInBy: null,
    ...over,
  };
  return { ...merged, hmac: over.hmac ?? shipped(merged.id) };
};

const meal = (over: Partial<ManifestMealDto> = {}): ManifestMealDto => {
  const merged = {
    couponId: COUPON_ID,
    code: "EF-AAA111-01-M",
    ticketId: TICKET_ID,
    name: "Priya Sharma",
    hmac: "",
    redeemedAt: null,
    ...over,
  };
  return { ...merged, hmac: over.hmac ?? shipped(`meal:${merged.couponId}`) };
};

const manifest = (over: Partial<CachedManifest> = {}): CachedManifest => ({
  eventId: "evt_1",
  keyVersion: "v1",
  issuedAt: "2026-08-01T10:00:00.000Z",
  ttlSeconds: 86_400,
  tickets: [ticket()],
  meals: [meal()],
  revoked: [],
  redeemedMeals: [],
  cachedAt: "2026-08-01T10:00:00.000Z",
  ...over,
});

/** A genuine coupon QR: the full digest, of which the manifest holds a prefix. */
const couponQr = (id = COUPON_ID, version = "v1") =>
  `${version}.meal:${id}.${fullDigest(`meal:${id}`, version)}`;

/** A genuine ticket QR. */
const ticketQr = (id = TICKET_ID, version = "v1") =>
  `${version}.${id}.${fullDigest(id, version)}`;

// ═════════════════════════════════════════════════════════════════════════════
// verifyMealAgainstManifest
// ═════════════════════════════════════════════════════════════════════════════

describe("verifyMealAgainstManifest", () => {
  it("admits a coupon whose manifest entry is a genuine truncation of the QR's digest", () => {
    const qr = couponQr();
    const m = manifest();

    // The fixture is realistic, not self-consistent: 24 shipped, 43 carried.
    expect(m.meals![0].hmac).toHaveLength(TRUNC);
    expect(qr.split(".")[2]).toHaveLength(43);
    expect(qr.split(".")[2].startsWith(m.meals![0].hmac)).toBe(true);
    expect(m.meals![0].hmac).not.toBe(qr.split(".")[2]);

    const result = verifyMealAgainstManifest(qr, m);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.coupon.couponId).toBe(COUPON_ID);
  });

  it("refuses a digest that merely shares a prefix with the real one", () => {
    const full = fullDigest(`meal:${COUPON_ID}`);
    const forged = `${full.slice(0, 12)}${"x".repeat(full.length - 12)}`;
    expect(verifyMealAgainstManifest(`v1.meal:${COUPON_ID}.${forged}`, manifest())).toEqual({
      ok: false,
      reason: "BAD_SIGNATURE",
    });
  });

  it("refuses a digest shorter than the stored prefix", () => {
    // Otherwise a one-character digest passes by being a prefix of the stored value.
    expect(
      verifyMealAgainstManifest(`v1.meal:${COUPON_ID}.${shipped(`meal:${COUPON_ID}`).slice(0, 8)}`, manifest())
    ).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("tolerates the whitespace a camera decode can carry", () => {
    expect(verifyMealAgainstManifest(`  ${couponQr()}\n`, manifest()).ok).toBe(true);
  });

  it.each([
    ["not a qr at all"],
    ["v1.meal:abc"],
    ["v1.meal:abc.sig.extra"],
    [""],
    ["v1..sig"],
    [".meal:abc.sig"],
    ["v1.meal:."],
  ])("rejects %j as malformed", (payload) => {
    expect(verifyMealAgainstManifest(payload, manifest())).toEqual({
      ok: false,
      reason: "MALFORMED",
    });
  });

  it("treats a bare `meal:` with no id as malformed, not as an unknown coupon", () => {
    expect(verifyMealAgainstManifest(`v1.meal:.${fullDigest("meal:")}`, manifest())).toEqual({
      ok: false,
      reason: "MALFORMED",
    });
  });

  it("distinguishes a rotated key from a forgery", () => {
    // A genuine coupon signed under v2, scanned against a v1 manifest. The fix is a
    // re-download, not turning someone away.
    expect(verifyMealAgainstManifest(couponQr(COUPON_ID, "v2"), manifest())).toEqual({
      ok: false,
      reason: "WRONG_KEY",
    });
  });

  it("reports a coupon the list does not contain as UNKNOWN", () => {
    expect(verifyMealAgainstManifest(couponQr("cmeal_ghost"), manifest())).toEqual({
      ok: false,
      reason: "UNKNOWN",
    });
  });

  it("refuses a coupon whose TICKET was revoked", () => {
    // The revocation list is keyed on tickets, so the hop through `coupon.ticketId` is the only
    // thing that stops a refunded admission still collecting dinner.
    expect(
      verifyMealAgainstManifest(couponQr(), manifest({ revoked: [TICKET_ID] }))
    ).toEqual({ ok: false, reason: "REVOKED" });
  });

  it("prefers REVOKED over BAD_SIGNATURE for a refunded coupon", () => {
    // The refund is the real reason and the one a counter can explain.
    expect(
      verifyMealAgainstManifest(`v1.meal:${COUPON_ID}.${"z".repeat(43)}`, manifest({ revoked: [TICKET_ID] }))
    ).toEqual({ ok: false, reason: "REVOKED" });
  });

  it("refuses a coupon another counter already collected, with when and by whom", () => {
    const redeemed: RedeemedMealRecord = {
      couponId: COUPON_ID,
      at: "2026-08-01T19:42:00.000Z",
      by: "Ravi",
    };
    const result = verifyMealAgainstManifest(couponQr(), manifest({ redeemedMeals: [redeemed] }));

    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== "ALREADY_REDEEMED") {
      expect.unreachable("a collected coupon must be ALREADY_REDEEMED");
      return;
    }
    // "Collected at 19:42 by Ravi" settles an argument; "Error" ends it with a second dinner.
    expect(result.at).toBe("2026-08-01T19:42:00.000Z");
    expect(result.by).toBe("Ravi");
    expect(result.coupon.couponId).toBe(COUPON_ID);
  });

  it("still refuses when the server said THAT but not WHEN", () => {
    const result = verifyMealAgainstManifest(
      couponQr(),
      manifest({ redeemedMeals: [{ couponId: COUPON_ID, at: null, by: "a meal counter" }] })
    );
    expect(result.ok).toBe(false);
    if (!result.ok && result.reason === "ALREADY_REDEEMED") expect(result.at).toBeNull();
  });

  it("survives a manifest cached by a build that predates meals", () => {
    // Installed PWAs run whatever shell they cached. `undefined.find` at the first scan of the
    // evening is the least-tested moment in the product's life.
    const legacy = { ...manifest(), meals: undefined, redeemedMeals: undefined };
    expect(verifyMealAgainstManifest(couponQr(), legacy)).toEqual({
      ok: false,
      reason: "UNKNOWN",
    });
  });

  it("never hands back a coupon the manifest does not contain", () => {
    // The property that makes a stolen scanner useless: it can only recognise credentials the
    // server already issued, never mint one.
    const m = manifest();
    for (const payload of ["v1.meal:x.y", couponQr("cmeal_ghost"), "junk", couponQr()]) {
      const result = verifyMealAgainstManifest(payload, m);
      if (result.ok) expect(m.meals).toContain(result.coupon);
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// WRONG_TYPE, in both directions — and UNKNOWN staying UNKNOWN
// ═════════════════════════════════════════════════════════════════════════════

describe("mode mistakes at a door and at a counter", () => {
  it("a known ticket scanned in food mode is WRONG_TYPE, not a forgery", () => {
    expect(verifyMealAgainstManifest(ticketQr(), manifest())).toEqual({
      ok: false,
      reason: "WRONG_TYPE",
    });
  });

  it("a known coupon scanned at the door is WRONG_TYPE, not a forgery", () => {
    expect(verifyAgainstManifest(couponQr(), manifest())).toEqual({
      ok: false,
      reason: "WRONG_TYPE",
    });
  });

  it("an UNKNOWN id stays UNKNOWN rather than becoming WRONG_TYPE", () => {
    // "Switch to the other mode" is only worth saying about a credential this device actually
    // holds. For anything else it sends an operator to a second screen that refuses it too.
    expect(verifyMealAgainstManifest(ticketQr("tkt_ghost"), manifest())).toEqual({
      ok: false,
      reason: "UNKNOWN",
    });
    expect(verifyAgainstManifest(couponQr("cmeal_ghost"), manifest())).toEqual({
      ok: false,
      reason: "UNKNOWN",
    });
  });

  it("decides the mode before the signature, so a cross-mode scan can never read as a forgery", () => {
    // A ticket with a mangled digest, scanned in food mode. The signature is wrong AND the mode
    // is wrong; the mode is the one the operator can act on, and the one that does not accuse
    // anybody of anything.
    expect(
      verifyMealAgainstManifest(`v1.${TICKET_ID}.${"q".repeat(43)}`, manifest())
    ).toEqual({ ok: false, reason: "WRONG_TYPE" });
    expect(
      verifyAgainstManifest(`v1.meal:${COUPON_ID}.${"q".repeat(43)}`, manifest())
    ).toEqual({ ok: false, reason: "WRONG_TYPE" });
  });

  it("keeps all four verdicts distinct in one manifest", () => {
    const m = manifest();
    expect(verifyMealAgainstManifest(couponQr(), m).ok).toBe(true);
    expect(verifyMealAgainstManifest(ticketQr(), m)).toMatchObject({ reason: "WRONG_TYPE" });
    expect(
      verifyMealAgainstManifest(`v1.meal:${COUPON_ID}.${"z".repeat(43)}`, m)
    ).toMatchObject({ reason: "BAD_SIGNATURE" });
    expect(verifyMealAgainstManifest(couponQr("cmeal_ghost"), m)).toMatchObject({
      reason: "UNKNOWN",
    });
  });

  it("uses one comparison for both kinds — a door and a counter cannot drift apart", () => {
    // Same truncation length on both sides of the same manifest, verified through the two
    // entry points. A second `hmacMatches` that "looked equivalent" is what refused a venue.
    const m = manifest();
    expect(m.tickets[0].hmac).toHaveLength(TRUNC);
    expect(m.meals![0].hmac).toHaveLength(TRUNC);
    expect(verifyAgainstManifest(ticketQr(), m).ok).toBe(true);
    expect(verifyMealAgainstManifest(couponQr(), m).ok).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// The cache — redemptions must survive a full re-sync
// ═════════════════════════════════════════════════════════════════════════════

/**
 * A storage double for IndexedDB, and nothing more.
 *
 * `saveManifest()`'s carry-forward rule is the subject here; IndexedDB is only where it happens
 * to keep the bytes. This implements the handful of calls `scanner-store.ts` makes — `open`,
 * `createObjectStore`, `transaction`, `put`, `get`, `getAll` — with real asynchrony (handlers are
 * assigned after the request is returned, so the callbacks must fire on a later microtask, which
 * is exactly the ordering a real IDBRequest has). It substitutes nothing about the module under
 * test: every decision about what is written and what is pruned is still made by `saveManifest()`
 * and `applyDelta()`.
 */
type Row = Record<string, unknown>;

const backing = new Map<string, { keyPath: string; rows: Map<string, Row> }>();

function installFakeIndexedDb() {
  backing.clear();

  class FakeRequest<T> {
    result!: T;
    error: unknown = null;
    onsuccess: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onupgradeneeded: (() => void) | null = null;
  }

  const succeed = <T>(req: FakeRequest<T>, value: T) => {
    req.result = value;
    queueMicrotask(() => req.onsuccess?.());
  };

  const objectStore = (name: string) => {
    const entry = backing.get(name)!;
    return {
      createIndex: () => undefined,
      put(row: Row) {
        const req = new FakeRequest<undefined>();
        // Structured-clone semantics: the store must not hold a live reference to the caller's
        // object, or a later mutation would silently rewrite history.
        entry.rows.set(String(row[entry.keyPath]), JSON.parse(JSON.stringify(row)));
        succeed(req, undefined);
        return req;
      },
      get(key: string) {
        const req = new FakeRequest<Row | undefined>();
        const found = entry.rows.get(key);
        succeed(req, found ? JSON.parse(JSON.stringify(found)) : undefined);
        return req;
      },
      getAll() {
        const req = new FakeRequest<Row[]>();
        succeed(req, JSON.parse(JSON.stringify([...entry.rows.values()])));
        return req;
      },
    };
  };

  const db = {
    objectStoreNames: { contains: (n: string) => backing.has(n) },
    createObjectStore(name: string, opts: { keyPath: string }) {
      backing.set(name, { keyPath: opts.keyPath, rows: new Map() });
      return objectStore(name);
    },
    // The module opens one store per transaction and reaches it by name off the transaction, so
    // the arguments are unused here — `objectStore(name)` resolves against the same backing map.
    transaction() {
      const t = { oncomplete: null as (() => void) | null, objectStore };
      queueMicrotask(() => queueMicrotask(() => t.oncomplete?.()));
      return t;
    },
    close: () => undefined,
  };

  (globalThis as unknown as { indexedDB: unknown }).indexedDB = {
    open() {
      const req = new FakeRequest<typeof db>();
      req.result = db;
      queueMicrotask(() => {
        // Upgrade only on a database that has no stores yet, like a real version bump.
        if (backing.size === 0) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

const dto = (over: Partial<EventManifestDto> = {}): EventManifestDto => ({
  eventId: "evt_1",
  keyVersion: "v1",
  issuedAt: "2026-08-01T10:00:00.000Z",
  ttlSeconds: 86_400,
  tickets: [ticket()],
  meals: [meal()],
  nextCursor: null,
  signature: "sig",
  ...over,
});

describe("saveManifest carries redemptions across a full re-sync", () => {
  beforeEach(() => {
    installFakeIndexedDb();
  });

  it("keeps what the deltas taught this phone when the whole list is re-downloaded", async () => {
    await saveManifest(dto());
    await applyDelta("evt_1", [], [], {
      redeemed: [{ couponId: COUPON_ID, at: "2026-08-01T19:42:00.000Z", by: "Ravi" }],
    });

    // Mid-service the TTL lapses and the scanner pulls the whole list again. The manifest route
    // carries no `redeemedAt`, so a plain replace would put this coupon back to green at every
    // other counter — offline, with nothing on screen to suggest anything had been forgotten.
    await saveManifest(dto({ issuedAt: "2026-08-01T20:00:00.000Z" }));

    const cached = (await loadManifest("evt_1"))!;
    expect(cached.issuedAt).toBe("2026-08-01T20:00:00.000Z");
    expect(cached.redeemedMeals).toEqual([
      { couponId: COUPON_ID, at: "2026-08-01T19:42:00.000Z", by: "Ravi" },
    ]);

    // And the verdict a counter reaches after the re-sync is still a refusal.
    const verdict = verifyMealAgainstManifest(couponQr(), cached);
    expect(verdict).toMatchObject({ ok: false, reason: "ALREADY_REDEEMED", by: "Ravi" });
  });

  it("prunes carried redemptions to coupons the new list still contains", async () => {
    await saveManifest(dto());
    await applyDelta("evt_1", [], [], {
      redeemed: [
        { couponId: COUPON_ID, at: "2026-08-01T19:42:00.000Z", by: "Ravi" },
        { couponId: "cmeal_gone", at: "2026-08-01T19:00:00.000Z", by: "Ravi" },
      ],
    });

    await saveManifest(dto());
    const cached = (await loadManifest("evt_1"))!;
    // Otherwise the carried list grows without bound across a long festival.
    expect(cached.redeemedMeals!.map((r) => r.couponId)).toEqual([COUPON_ID]);
  });

  it("replaces the ticket and coupon lists outright — only redemptions are carried", async () => {
    await saveManifest(dto());
    const replacement = meal({ couponId: "cmeal_beta", ticketId: "tkt_beta" });
    await saveManifest(dto({ meals: [replacement], tickets: [ticket({ id: "tkt_beta" })] }));

    const cached = (await loadManifest("evt_1"))!;
    expect(cached.meals!.map((m) => m.couponId)).toEqual(["cmeal_beta"]);
    expect(cached.tickets.map((t) => t.id)).toEqual(["tkt_beta"]);
  });

  it("defaults a missing meals list rather than writing undefined into the cache", async () => {
    const older = { ...dto(), meals: undefined } as unknown as EventManifestDto;
    await saveManifest(older);
    const cached = (await loadManifest("evt_1"))!;
    expect(cached.meals).toEqual([]);
    expect(cached.redeemedMeals).toEqual([]);
    expect(() => verifyMealAgainstManifest(couponQr(), cached)).not.toThrow();
  });

  it("unions revocations and redemptions across deltas instead of replacing them", async () => {
    await saveManifest(dto({ meals: [meal(), meal({ couponId: "cmeal_beta", ticketId: "tkt_beta" })] }));

    await applyDelta("evt_1", [], ["tkt_alpha"], {
      redeemed: [{ couponId: COUPON_ID, at: "2026-08-01T19:00:00.000Z", by: "Ravi" }],
    });
    await applyDelta("evt_1", [], ["tkt_beta"], {
      redeemed: [{ couponId: "cmeal_beta", at: "2026-08-01T19:30:00.000Z", by: "Sunil" }],
    });

    const cached = (await loadManifest("evt_1"))!;
    // A later delta says "since the list was cut", not "instead of". Replacing would silently
    // un-revoke a refunded ticket.
    expect([...cached.revoked].sort()).toEqual(["tkt_alpha", "tkt_beta"]);
    expect(cached.redeemedMeals!.map((r) => r.couponId).sort()).toEqual([
      COUPON_ID,
      "cmeal_beta",
    ]);
  });

  it("upserts a coupon added by a delta, so a sale after the cut can still eat", async () => {
    await saveManifest(dto());
    const late = meal({ couponId: "cmeal_late", ticketId: "tkt_late" });
    await applyDelta("evt_1", [ticket({ id: "tkt_late" })], [], { added: [late] });

    const cached = (await loadManifest("evt_1"))!;
    expect(cached.meals!.map((m) => m.couponId).sort()).toEqual([COUPON_ID, "cmeal_late"]);
    expect(verifyMealAgainstManifest(couponQr("cmeal_late"), cached).ok).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// The queue — a door check-in is not a meal collected
// ═════════════════════════════════════════════════════════════════════════════

describe("the local queue keeps admissions and meals apart", () => {
  beforeEach(() => {
    installFakeIndexedDb();
  });

  it("does not read a door check-in as a meal already collected", async () => {
    await enqueueCheckin({ eventId: "evt_1", ticketId: TICKET_ID, mode: "qr" });

    // Keyed on the coupon, not the ticket. Keying on the ticket would refuse dinner to
    // everybody who had walked through a door.
    expect(await findLocalRedemption("evt_1", COUPON_ID)).toBeNull();
    expect(await findLocalCheckin("evt_1", TICKET_ID)).not.toBeNull();
  });

  it("does not read a meal as a door check-in", async () => {
    await enqueueRedemption({
      eventId: "evt_1",
      couponId: COUPON_ID,
      ticketId: TICKET_ID,
      mode: "qr",
    });
    expect(await findLocalCheckin("evt_1", TICKET_ID)).toBeNull();
    expect(await findLocalRedemption("evt_1", COUPON_ID)).not.toBeNull();
  });

  it("records the redemption before any request, and counts it per kind", async () => {
    await enqueueCheckin({ eventId: "evt_1", ticketId: TICKET_ID, mode: "qr" });
    await enqueueRedemption({
      eventId: "evt_1",
      couponId: COUPON_ID,
      ticketId: TICKET_ID,
      mode: "qr",
    });

    expect(await countLocal("evt_1", "checkin")).toBe(1);
    expect(await countLocal("evt_1", "meal")).toBe(1);
    // A ticket's check-in and its meal must not collide on the queue's own key.
    expect(await countLocal("evt_2", "meal")).toBe(0);
  });

  it("gives a queued meal an id distinct from the same ticket's check-in", async () => {
    const checkin = await enqueueCheckin({
      eventId: "evt_1",
      ticketId: TICKET_ID,
      mode: "qr",
    });
    const redemption = await enqueueRedemption({
      eventId: "evt_1",
      couponId: COUPON_ID,
      ticketId: TICKET_ID,
      mode: "qr",
    });
    expect(redemption.id).not.toBe(checkin.id);
    expect(redemption.couponId).toBe(COUPON_ID);
    expect(redemption.ticketId).toBe(TICKET_ID);
  });
});

describe("the delta cursor is stored with what the delta taught (review 2026-12-09)", () => {
  beforeEach(() => {
    installFakeIndexedDb();
  });

  it("a full download starts the cursor at its own cut; deltas move it forward, never back", async () => {
    await saveManifest(dto({ issuedAt: "2026-08-01T10:00:00.000Z" }));
    expect((await loadManifest("evt_1"))?.deltaSince).toBe("2026-08-01T10:00:00.000Z");

    await applyDelta("evt_1", [], ["tkt_x"], {}, [], "2026-08-01T11:00:00.000Z");
    expect((await loadManifest("evt_1"))?.deltaSince).toBe("2026-08-01T11:00:00.000Z");

    await markSynced("evt_1", "2026-08-01T11:05:00.000Z");
    expect((await loadManifest("evt_1"))?.deltaSince).toBe("2026-08-01T11:05:00.000Z");

    // A slow response from an older request must not rewind it.
    await markSynced("evt_1", "2026-08-01T10:30:00.000Z");
    expect((await loadManifest("evt_1"))?.deltaSince).toBe("2026-08-01T11:05:00.000Z");

    // `cachedAt` (the TTL backstop) is untouched by all of it.
    expect((await loadManifest("evt_1"))?.issuedAt).toBe("2026-08-01T10:00:00.000Z");
  });
});
