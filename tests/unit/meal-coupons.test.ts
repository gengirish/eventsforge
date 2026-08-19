import { createHmac } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildMealCouponRows,
  manifestHmacForMeal,
  MEAL_CODE_SUFFIX,
  MEAL_SUBJECT_PREFIX,
  signMealCouponQr,
  verifyMealCouponQr,
} from "@/lib/meal-coupons";
import {
  MANIFEST_HMAC_CHARS,
  manifestHmacFor,
  signTicketQr,
  verifyTicketQr,
} from "@/lib/tickets";

/**
 * Meal coupons — the second bearer credential on a ticket.
 *
 * Two properties carry this whole feature, and everything in the signing sections is one of
 * them:
 *
 *   1. **The namespace is inside the MAC.** A coupon with `meal:` deleted must not verify as an
 *      admission, and an admission with `meal:` bolted on must not verify as a dinner. If either
 *      survives, one plate becomes one entry (or the reverse) with a five-character text edit.
 *   2. **`WRONG_TYPE` is not `BAD_SIGNATURE`, in both directions.** An operator in the wrong mode
 *      has made an operator's mistake; rendering it as a forgery accuses an attendee of fraud in
 *      front of a queue, with staff who will believe the screen.
 *
 * The signing tests are pure over `process.env` and recompute every expected digest **from the
 * secret**, never from a fixture string copied off the other side of the comparison. CLAUDE.md
 * records why: a manifest ships a 24-char truncation and a QR carries the full 43-char digest,
 * a client once compared them with `!==` and refused every genuine ticket at a real door, and
 * its unit test stayed green because the fixture used the same string on both sides. No
 * assertion below is allowed to be satisfiable by that kind of fixture.
 *
 * The redemption and minting tests need a real Postgres and skip without `DATABASE_URL`, per the
 * house convention. Never point them at `.env.local`.
 */

const SECRET_A = "a".repeat(64);
const SECRET_B = "b".repeat(64);
const COUPON_ID = "cmeal1234567890abcdef";
const TICKET_ID = "ckt_1234567890abcdef";

let originalSecret: string | undefined;

beforeEach(() => {
  originalSecret = process.env.TICKET_SIGNING_SECRET;
});

afterEach(() => {
  if (originalSecret === undefined) delete process.env.TICKET_SIGNING_SECRET;
  else process.env.TICKET_SIGNING_SECRET = originalSecret;
});

function withSecret(value: string | undefined) {
  if (value === undefined) delete process.env.TICKET_SIGNING_SECRET;
  else process.env.TICKET_SIGNING_SECRET = value;
}

/** The digest recomputed independently of the module under test. */
function expectedDigest(secret: string, version: string, subject: string): string {
  return createHmac("sha256", secret).update(`${version}.${subject}`, "utf8").digest("base64url");
}

function parts(payload: string) {
  const [version, subject, hmac] = payload.split(".");
  return { version, subject, hmac };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Signing — the namespace is inside the MAC
// ═════════════════════════════════════════════════════════════════════════════

describe("meal coupon QR signing", () => {
  it("signs meal:{couponId}, and the MAC covers the namespace", () => {
    withSecret(SECRET_A);
    const payload = signMealCouponQr(COUPON_ID)!;
    expect(payload).not.toBeNull();

    const p = parts(payload);
    expect(p.version).toBe("v1");
    expect(p.subject).toBe(`${MEAL_SUBJECT_PREFIX}${COUPON_ID}`);
    // Recomputed from the secret, not copied from the payload: this is what pins *which bytes*
    // the MAC covers. Signing the bare id instead would still produce a well-formed payload.
    expect(p.hmac).toBe(expectedDigest(SECRET_A, "v1", `meal:${COUPON_ID}`));
    expect(p.hmac).not.toBe(expectedDigest(SECRET_A, "v1", COUPON_ID));
  });

  it("round-trips through its own verifier", () => {
    withSecret(SECRET_A);
    const result = verifyMealCouponQr(signMealCouponQr(COUPON_ID)!);
    expect(result).toEqual({ ok: true, couponId: COUPON_ID, keyVersion: "v1" });
  });

  /** THE assertion. Delete five characters from a dinner and you must not have an admission. */
  it("a coupon with meal: STRIPPED does not verify as a ticket", () => {
    withSecret(SECRET_A);
    const payload = signMealCouponQr(COUPON_ID)!;
    const stripped = payload.replace(`${MEAL_SUBJECT_PREFIX}`, "");

    // Sanity: the edit produced a well-formed ticket-shaped payload carrying the coupon's digest.
    expect(stripped).toBe(`v1.${COUPON_ID}.${parts(payload).hmac}`);
    expect(stripped.split(".")).toHaveLength(3);

    expect(verifyTicketQr(stripped)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  /** The mirror. Add five characters to an admission and you must not have a dinner. */
  it("a ticket with meal: BOLTED ON does not verify as a coupon", () => {
    withSecret(SECRET_A);
    const payload = signTicketQr(TICKET_ID)!;
    const p = parts(payload);
    const bolted = `${p.version}.${MEAL_SUBJECT_PREFIX}${p.subject}.${p.hmac}`;

    expect(bolted).toBe(`v1.meal:${TICKET_ID}.${p.hmac}`);
    expect(verifyMealCouponQr(bolted)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("the two credentials for the same id are different bytes", () => {
    withSecret(SECRET_A);
    // The id space is shared in principle — nothing stops a coupon id and a ticket id colliding
    // across tables. Their digests must still differ, which they do only because the namespace
    // is signed.
    const asTicket = signTicketQr("shared_id_0001")!;
    const asMeal = signMealCouponQr("shared_id_0001")!;
    expect(parts(asTicket).hmac).not.toBe(parts(asMeal).hmac);
  });

  it("refuses to sign a ticket id that could impersonate a namespace", () => {
    withSecret(SECRET_A);
    // Otherwise a ticket whose id happened to be `meal:abc` would emit bytes indistinguishable
    // from a genuine coupon for `abc` — confusion created rather than merely detected.
    expect(signTicketQr("meal:abc")).toBeNull();
    expect(signTicketQr("has.a.dot")).toBeNull();
  });

  it("degrades to null rather than throwing when no key is configured", () => {
    withSecret(undefined);
    expect(signMealCouponQr(COUPON_ID)).toBeNull();
    expect(signMealCouponQr("")).toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 1b. WRONG_TYPE, in both directions
// ═════════════════════════════════════════════════════════════════════════════

describe("cross-mode scans read as WRONG_TYPE, never as a forgery", () => {
  it("a genuine coupon presented at the door is WRONG_TYPE", () => {
    withSecret(SECRET_A);
    expect(verifyTicketQr(signMealCouponQr(COUPON_ID)!)).toEqual({
      ok: false,
      reason: "WRONG_TYPE",
    });
  });

  it("a genuine ticket presented at the food counter is WRONG_TYPE", () => {
    withSecret(SECRET_A);
    expect(verifyMealCouponQr(signTicketQr(TICKET_ID)!)).toEqual({
      ok: false,
      reason: "WRONG_TYPE",
    });
  });

  it("never reports a real credential of the other kind as ticketId/couponId", () => {
    withSecret(SECRET_A);
    // The failure this replaces: answering ok:true with ticketId "meal:…", an id no Ticket row
    // has, which the check-in route then refuses as "this code is not valid".
    const atDoor = verifyTicketQr(signMealCouponQr(COUPON_ID)!);
    expect(atDoor.ok).toBe(false);
    expect(JSON.stringify(atDoor)).not.toContain(COUPON_ID);

    const atCounter = verifyMealCouponQr(signTicketQr(TICKET_ID)!);
    expect(atCounter.ok).toBe(false);
    expect(JSON.stringify(atCounter)).not.toContain(TICKET_ID);
  });

  it("keeps WRONG_TYPE distinguishable from BAD_SIGNATURE on both sides", () => {
    withSecret(SECRET_A);
    const forgedTicket = `v1.${TICKET_ID}.${"x".repeat(43)}`;
    const forgedMeal = `v1.meal:${COUPON_ID}.${"x".repeat(43)}`;

    // Four scans, four verdicts, and the two refusals must not collapse into one word.
    expect(verifyTicketQr(forgedTicket)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
    expect(verifyTicketQr(signMealCouponQr(COUPON_ID)!)).toEqual({
      ok: false,
      reason: "WRONG_TYPE",
    });
    expect(verifyMealCouponQr(forgedMeal)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
    expect(verifyMealCouponQr(signTicketQr(TICKET_ID)!)).toEqual({
      ok: false,
      reason: "WRONG_TYPE",
    });
  });

  it("a coupon signed under a retired key is WRONG_KEY, not a forgery", () => {
    withSecret(`v2:${SECRET_B},v1:${SECRET_A}`);
    const underV2 = signMealCouponQr(COUPON_ID)!;
    expect(underV2.startsWith("v2.")).toBe(true);

    // v2 dropped from the rotation. The coupon is genuine; our configuration changed.
    withSecret(`v1:${SECRET_A}`);
    expect(verifyMealCouponQr(underV2)).toEqual({ ok: false, reason: "WRONG_KEY" });
  });

  it("collapses an unconfigured server into WRONG_KEY too — both are our problem, not theirs", () => {
    withSecret(SECRET_A);
    const payload = signMealCouponQr(COUPON_ID)!;
    withSecret(undefined);
    expect(verifyMealCouponQr(payload)).toEqual({ ok: false, reason: "WRONG_KEY" });
  });

  it.each([
    ["not a qr at all"],
    ["v1.meal:abc"],
    ["v1.meal:abc.sig.extra"],
    [""],
    ["v1..sig"],
    [".meal:abc.sig"],
  ])("rejects %j as MALFORMED rather than as a type error", (payload) => {
    withSecret(SECRET_A);
    expect(verifyMealCouponQr(payload)).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("verifies a coupon signed under an older key still in the rotation", () => {
    withSecret(`v1:${SECRET_A}`);
    const old = signMealCouponQr(COUPON_ID)!;
    withSecret(`v2:${SECRET_B},v1:${SECRET_A}`);
    expect(verifyMealCouponQr(old)).toEqual({ ok: true, couponId: COUPON_ID, keyVersion: "v1" });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 1c. The manifest match key — a PREFIX, never an equality
// ═════════════════════════════════════════════════════════════════════════════

describe("manifestHmacForMeal", () => {
  it("ships a 24-char PREFIX of the 43 the QR carries", () => {
    withSecret(SECRET_A);
    const full = parts(signMealCouponQr(COUPON_ID)!).hmac;
    const shipped = manifestHmacForMeal(COUPON_ID, "v1");

    // The relationship, not the equality of one fixture. Asserting `shipped === full` is exactly
    // the fixture that let a `!==` comparison refuse every genuine credential at a real door.
    expect(full).toHaveLength(43);
    expect(shipped).toHaveLength(MANIFEST_HMAC_CHARS);
    expect(MANIFEST_HMAC_CHARS).toBeLessThan(full.length);
    expect(full.startsWith(shipped)).toBe(true);
    expect(shipped).not.toBe(full);
  });

  it("shares its truncation with the ticket manifest rather than copying it", () => {
    withSecret(SECRET_A);
    // Same length on both sides, so a client comparing "manifest prefix vs scanned digest" can
    // use one comparison for a door and a counter. A drift here is a food counter that refuses
    // everything while the door works.
    expect(manifestHmacForMeal(COUPON_ID, "v1")).toHaveLength(
      manifestHmacFor(TICKET_ID, "v1").length
    );
  });

  it("gives a coupon and a ticket of the same id different match keys", () => {
    withSecret(SECRET_A);
    expect(manifestHmacForMeal("shared_id_0001", "v1")).not.toBe(
      manifestHmacFor("shared_id_0001", "v1")
    );
  });

  it("throws rather than emitting a blank key", () => {
    withSecret(undefined);
    expect(() => manifestHmacForMeal(COUPON_ID, "v1")).toThrow();

    withSecret(`v2:${SECRET_B},v1:${SECRET_A}`);
    // Asked for a version the signer is not using: a silent mismatch here would put a v1-shaped
    // key next to v2 payloads and refuse the venue.
    expect(() => manifestHmacForMeal(COUPON_ID, "v1")).toThrow();
  });

  /**
   * `signTicketQr()` refuses an id containing `.` (it would produce a four-part payload), so
   * `manifestHmacFor()` throws on one. `signMealCouponQr()` applies no such guard, and the
   * truncation then reads `parts[2]` off the WRONG segment — emitting a match key of one or two
   * characters. `hmacMatches()` in the scanner accepts any full 43-char digest whose prefix
   * equals the stored value, so a two-character key admits roughly 1 in 4096 arbitrary digests.
   *
   * No id this system generates contains a `.`, so this is a missing guard rather than a live
   * hole — but it is the guard the ticket side already has, and either failing closed (a throw)
   * or emitting a full-length key satisfies this.
   */
  it("never emits a match key shorter than the truncation length", () => {
    withSecret(SECRET_A);
    let shipped: string;
    try {
      shipped = manifestHmacForMeal("bad.id", "v1");
    } catch {
      return; // Failing closed is correct behaviour.
    }
    expect(shipped).toHaveLength(MANIFEST_HMAC_CHARS);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 1d. The existing ticket QR is byte-identical after the signer refactor
// ═════════════════════════════════════════════════════════════════════════════

describe("ticket QRs already in the world", () => {
  it("still emit exactly {version}.{ticketId}.{HMAC(version.ticketId)}", () => {
    withSecret(SECRET_A);
    // Recomputed from the secret rather than compared against a recorded string, so this pins
    // the construction and not a snapshot. Every QR printed, screenshotted or sitting in an
    // inbox before meal coupons existed is this exact string.
    expect(signTicketQr(TICKET_ID)).toBe(
      `v1.${TICKET_ID}.${expectedDigest(SECRET_A, "v1", TICKET_ID)}`
    );
  });

  it("still verify unchanged, with no namespace anywhere in the subject", () => {
    withSecret(SECRET_A);
    const legacy = `v1.${TICKET_ID}.${expectedDigest(SECRET_A, "v1", TICKET_ID)}`;
    expect(verifyTicketQr(legacy)).toEqual({ ok: true, ticketId: TICKET_ID, keyVersion: "v1" });
  });

  it("keeps the same manifest match key it always had", () => {
    withSecret(SECRET_A);
    expect(manifestHmacFor(TICKET_ID, "v1")).toBe(
      expectedDigest(SECRET_A, "v1", TICKET_ID).slice(0, MANIFEST_HMAC_CHARS)
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// buildMealCouponRows — pure
// ═════════════════════════════════════════════════════════════════════════════

describe("buildMealCouponRows", () => {
  const seed = (n: number, tierId = "tier_meal") => ({
    ticketId: `tkt_${n}`,
    ticketTypeId: tierId,
    ticketCode: `EF-ABC123-0${n}`,
  });

  it("is synchronous and touches no database", () => {
    // The payment transaction holds the tier row locks; anything async in here would be a round
    // trip inside that window. A returned array (not a promise) is the property.
    const rows = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1)],
      mealTierIds: ["tier_meal"],
    });
    expect(Array.isArray(rows)).toBe(true);
  });

  it("mints exactly one row per ticket on a meal tier", () => {
    const rows = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1), seed(2), seed(3)],
      mealTierIds: new Set(["tier_meal"]),
    });
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.ticketId)).toEqual(["tkt_1", "tkt_2", "tkt_3"]);
    expect(rows.map((r) => r.code)).toEqual([
      `EF-ABC123-01${MEAL_CODE_SUFFIX}`,
      `EF-ABC123-02${MEAL_CODE_SUFFIX}`,
      `EF-ABC123-03${MEAL_CODE_SUFFIX}`,
    ]);
    for (const row of rows) {
      expect(row.orgId).toBe("org_1");
      expect(row.eventId).toBe("evt_1");
    }
  });

  it("mints nothing for a tier that does not include a meal", () => {
    expect(
      buildMealCouponRows({
        orgId: "org_1",
        eventId: "evt_1",
        tickets: [seed(1, "tier_plain"), seed(2, "tier_plain")],
        mealTierIds: ["tier_meal"],
      })
    ).toEqual([]);

    expect(
      buildMealCouponRows({
        orgId: "org_1",
        eventId: "evt_1",
        tickets: [seed(1)],
        mealTierIds: [],
      })
    ).toEqual([]);
  });

  it("mints per tier on a mixed order", () => {
    const rows = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1, "tier_meal"), seed(2, "tier_plain"), seed(3, "tier_meal")],
      mealTierIds: ["tier_meal"],
    });
    expect(rows.map((r) => r.ticketId)).toEqual(["tkt_1", "tkt_3"]);
  });

  it("is deterministic in every field a database cares about", () => {
    const input = {
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1), seed(2)],
      mealTierIds: ["tier_meal"],
    };
    const a = buildMealCouponRows(input);
    const b = buildMealCouponRows(input);

    const withoutId = (rows: ReturnType<typeof buildMealCouponRows>) =>
      rows.map((r) => ({
        orgId: r.orgId,
        eventId: r.eventId,
        ticketId: r.ticketId,
        code: r.code,
      }));
    expect(withoutId(a)).toEqual(withoutId(b));

    // Ids are fresh per call by design (application-side, so rows exist before the transaction
    // opens), and must never collide.
    const ids = [...a, ...b].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("never emits an id that would break the QR payload or impersonate a namespace", () => {
    const rows = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1), seed(2), seed(3)],
      mealTierIds: ["tier_meal"],
    });
    for (const row of rows) {
      expect(row.id).not.toContain(".");
      expect(row.id).not.toContain(":");
      expect(row.id.length).toBeGreaterThan(0);
    }
  });

  it("deduplicates a repeated ticket rather than aborting the payment transaction", () => {
    // A repeated ticketId would violate MealCoupon_ticketId_key inside the mint transaction,
    // rolling back a payment already taken. The index stays the guarantee; this keeps a
    // caller's mistake from costing an order.
    const rows = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1), seed(1), seed(1)],
      mealTierIds: ["tier_meal"],
    });
    expect(rows).toHaveLength(1);
  });

  it("skips a malformed seed instead of emitting a coupon with no code", () => {
    const rows = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [
        { ticketId: "", ticketTypeId: "tier_meal", ticketCode: "EF-X-01" },
        { ticketId: "tkt_9", ticketTypeId: "tier_meal", ticketCode: "" },
        seed(1),
      ],
      mealTierIds: ["tier_meal"],
    });
    expect(rows.map((r) => r.ticketId)).toEqual(["tkt_1"]);
  });

  it("emits ids the signer round-trips", () => {
    withSecret(SECRET_A);
    const [row] = buildMealCouponRows({
      orgId: "org_1",
      eventId: "evt_1",
      tickets: [seed(1)],
      mealTierIds: ["tier_meal"],
    });
    expect(verifyMealCouponQr(signMealCouponQr(row.id)!)).toEqual({
      ok: true,
      couponId: row.id,
      keyVersion: "v1",
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Redemption and minting — real Postgres
// ═════════════════════════════════════════════════════════════════════════════

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `meal-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Concurrent redemptions each need their own pooled connection; the default pool serialises. */
function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "60");
  u.searchParams.set("pool_timeout", "60");
  return u.toString();
}

let prisma: PrismaClient;
let meals: typeof import("@/lib/meal-coupons");
let checkout: typeof import("@/lib/checkout");
let inv: typeof import("@/lib/inventory");

const createdOrgIds: string[] = [];

describe.skipIf(!RAW_DATABASE_URL)("meal coupons (real Postgres)", () => {
  let orgId: string;
  let adminId: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    meals = await import("@/lib/meal-coupons");
    checkout = await import("@/lib/checkout");
    inv = await import("@/lib/inventory");

    await prisma.$queryRaw`SELECT 1`;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
    createdOrgIds.push(orgId);

    const admin = await prisma.admin.create({
      data: {
        orgId,
        clerkUserId: `clerk_${TAG}`,
        email: `counter@${TAG}.test`,
        name: "Priya Sharma",
        role: "SCANNER",
      },
      select: { id: true },
    });
    adminId = admin.id;
  }, 120_000);

  afterAll(async () => {
    if (createdOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  // -------------------------------------------------------------------------
  // Fixtures
  // -------------------------------------------------------------------------

  /** An event with one tier, one PAID order, one ticket and one un-redeemed coupon. */
  async function makeCoupon(
    opts: { orgIdOverride?: string; ticketStatus?: "ISSUED" | "REFUNDED" | "VOIDED" } = {}
  ) {
    const owner = opts.orgIdOverride ?? orgId;
    const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;

    const event = await prisma.event.create({
      data: {
        orgId: owner,
        slug,
        title: `Meal fixture ${slug}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
      },
      select: { id: true },
    });

    const tier = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: "Dinner Pass",
        pricePaise: 150_000,
        quantityTotal: 50,
        maxPerOrder: 10,
        includesMeal: true,
      },
      select: { id: true },
    });

    const order = await prisma.order.create({
      data: {
        orgId: owner,
        eventId: event.id,
        reference: `EF-${slug.slice(-6).toUpperCase()}`,
        status: "PAID",
        buyerName: "Meal Buyer",
        buyerEmail: "meal@example.test",
        subtotalPaise: 150_000,
        totalPaise: 150_000,
        paidAt: new Date(),
      },
      select: { id: true },
    });

    const ticket = await prisma.ticket.create({
      data: {
        orgId: owner,
        eventId: event.id,
        orderId: order.id,
        ticketTypeId: tier.id,
        token: `${slug}-tok`,
        code: `${slug.slice(-10).toUpperCase()}-01`,
        attendeeName: "Asha Menon",
        status: opts.ticketStatus ?? "ISSUED",
      },
      select: { id: true, code: true },
    });

    const coupon = await prisma.mealCoupon.create({
      data: {
        orgId: owner,
        eventId: event.id,
        ticketId: ticket.id,
        code: `${ticket.code}${MEAL_CODE_SUFFIX}`,
      },
      select: { id: true, code: true },
    });

    return {
      eventId: event.id,
      tierId: tier.id,
      orderId: order.id,
      ticketId: ticket.id,
      ticketCode: ticket.code,
      couponId: coupon.id,
      couponCode: coupon.code,
    };
  }

  /** Prisma opens pool connections lazily; an unwarmed burst quietly serialises. */
  async function warmPool(n: number) {
    await Promise.all(Array.from({ length: n }, () => prisma.$queryRaw`SELECT 1`));
  }

  // -------------------------------------------------------------------------
  // Redemption — the one-shot latch
  // -------------------------------------------------------------------------

  it("hands out one meal, and records who and when", async () => {
    const fx = await makeCoupon();
    const result = await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId,
      source: "scanner",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.coupon).toMatchObject({
      couponId: fx.couponId,
      code: fx.couponCode,
      ticketId: fx.ticketId,
      attendeeName: "Asha Menon",
      tierName: "Dinner Pass",
      ticketCode: fx.ticketCode,
    });

    const row = await prisma.mealCoupon.findUniqueOrThrow({
      where: { id: fx.couponId },
      select: { redeemedAt: true, redeemedById: true, redeemSource: true },
    });
    expect(row.redeemedAt).not.toBeNull();
    expect(row.redeemedById).toBe(adminId);
    expect(row.redeemSource).toBe("scanner");
  }, 60_000);

  it("refuses a second redemption with WHEN and BY WHOM, not a generic error", async () => {
    const fx = await makeCoupon();
    const first = await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId,
      source: "scanner",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId,
      source: "scanner",
    });

    expect(second.ok).toBe(false);
    if (second.ok || second.reason !== "ALREADY_REDEEMED") {
      expect.unreachable("a second redemption must be ALREADY_REDEEMED");
      return;
    }

    // "Collected at 20:14 by Priya" is a conversation; a red screen is an argument that ends
    // with a second dinner leaving the counter.
    expect(second.redeemedAt).toBeInstanceOf(Date);
    expect(second.redeemedAt.getTime()).toBe(first.redeemedAt.getTime());
    expect(second.by).toBe("Priya Sharma");
    expect(second.source).toBe("scanner");
    expect(second.coupon.attendeeName).toBe("Asha Menon");

    // And the stored row still names the FIRST redemption — a duplicate scan must not restamp it.
    const row = await prisma.mealCoupon.findUniqueOrThrow({
      where: { id: fx.couponId },
      select: { redeemedAt: true },
    });
    expect(row.redeemedAt!.getTime()).toBe(first.redeemedAt.getTime());
  }, 60_000);

  it("names a PIN counter that has no Admin row", async () => {
    const fx = await makeCoupon();
    await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId: null,
      source: "pin:North Marquee",
    });

    const again = await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId: null,
      source: "pin:North Marquee",
    });
    expect(again.ok).toBe(false);
    if (again.ok || again.reason !== "ALREADY_REDEEMED") return;
    expect(again.by).toBe("North Marquee");
  }, 60_000);

  it("normalises an empty source rather than writing a row the CHECK rejects", async () => {
    const fx = await makeCoupon();
    const result = await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId,
      source: "   ",
    });
    expect(result.ok).toBe(true);
    const row = await prisma.mealCoupon.findUniqueOrThrow({
      where: { id: fx.couponId },
      select: { redeemSource: true },
    });
    expect(row.redeemSource).toBe("manual");
  }, 60_000);

  it("refuses a coupon from another organization as NOT_FOUND", async () => {
    const other = await prisma.organization.create({
      data: { name: `${TAG}-other`, slug: `${TAG}-other` },
      select: { id: true },
    });
    createdOrgIds.push(other.id);

    const fx = await makeCoupon();
    const result = await meals.redeemMealCoupon({
      orgId: other.id,
      couponId: fx.couponId,
      source: "scanner",
    });

    expect(result).toEqual({ ok: false, reason: "NOT_FOUND" });
    // Not merely refused — nothing was written on the real row either.
    const row = await prisma.mealCoupon.findUniqueOrThrow({
      where: { id: fx.couponId },
      select: { redeemedAt: true },
    });
    expect(row.redeemedAt).toBeNull();
  }, 60_000);

  it("refuses a coupon from another event at this event's counter", async () => {
    // Two events on one weekend share staff and share phones. Without this they share a dinner.
    const mine = await makeCoupon();
    const theirs = await makeCoupon();

    const result = await meals.redeemMealCoupon({
      orgId,
      couponId: theirs.couponId,
      eventId: mine.eventId,
      adminId,
      source: "scanner",
    });

    expect(result.ok).toBe(false);
    if (result.ok || result.reason !== "WRONG_EVENT") {
      expect.unreachable("another event's coupon must be WRONG_EVENT");
      return;
    }
    // It still says whose coupon it is, so an operator can point at the right counter.
    expect(result.coupon.couponId).toBe(theirs.couponId);

    const row = await prisma.mealCoupon.findUniqueOrThrow({
      where: { id: theirs.couponId },
      select: { redeemedAt: true },
    });
    expect(row.redeemedAt).toBeNull();
  }, 60_000);

  it("refuses a refunded ticket's coupon with its own reason", async () => {
    const fx = await makeCoupon({ ticketStatus: "REFUNDED" });
    const result = await meals.redeemMealCoupon({
      orgId,
      couponId: fx.couponId,
      eventId: fx.eventId,
      adminId,
      source: "scanner",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Not ALREADY_REDEEMED: "this ticket was refunded" is a different sentence at a counter.
    expect(result.reason).toBe("TICKET_NOT_VALID");
  }, 60_000);

  it("reports an unknown coupon as NOT_FOUND without throwing", async () => {
    expect(
      await meals.redeemMealCoupon({ orgId, couponId: "does-not-exist", source: "scanner" })
    ).toEqual({ ok: false, reason: "NOT_FOUND" });
    expect(await meals.redeemMealCoupon({ orgId, couponId: "", source: "scanner" })).toEqual({
      ok: false,
      reason: "NOT_FOUND",
    });
  }, 60_000);

  /**
   * The property the latch exists for. Twenty counters scanning the same wristband in the same
   * second: exactly one plate leaves, and every loser is told when and by whom.
   */
  it("serves exactly one meal under 20 concurrent redemptions", async () => {
    const fx = await makeCoupon();
    await warmPool(20);

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        meals.redeemMealCoupon({
          orgId,
          couponId: fx.couponId,
          eventId: fx.eventId,
          adminId,
          source: `pin:Counter ${i}`,
        })
      )
    );

    expect(
      results.filter((r) => r.ok),
      "exactly one plate leaves the counter"
    ).toHaveLength(1);

    const losers = results.filter((r) => !r.ok);
    expect(losers).toHaveLength(19);
    for (const loser of losers) {
      if (loser.ok) continue;
      expect(loser.reason).toBe("ALREADY_REDEEMED");
      if (loser.reason !== "ALREADY_REDEEMED") continue;
      // Every refusal carries attribution — a loser that returned a bare error would be the
      // generic red screen this result type exists to prevent.
      expect(loser.redeemedAt).toBeInstanceOf(Date);
      expect(loser.by).toBeTruthy();
    }

    const row = await prisma.mealCoupon.findUniqueOrThrow({
      where: { id: fx.couponId },
      select: { redeemedAt: true, redeemSource: true },
    });
    expect(row.redeemedAt).not.toBeNull();
    expect(row.redeemSource).not.toBeNull();
  }, 120_000);

  it("serves one meal each across 20 concurrent scans of 20 different coupons", async () => {
    // The mirror of the burst above: the latch must not serialise unrelated coupons into a
    // single winner. A guard that is too broad is as wrong as one that is too narrow.
    const fixtures = await Promise.all(Array.from({ length: 20 }, () => makeCoupon()));
    await warmPool(20);

    const results = await Promise.all(
      fixtures.map((fx) =>
        meals.redeemMealCoupon({
          orgId,
          couponId: fx.couponId,
          eventId: fx.eventId,
          adminId,
          source: "scanner",
        })
      )
    );
    expect(results.filter((r) => r.ok)).toHaveLength(20);
  }, 120_000);

  // -------------------------------------------------------------------------
  // The indexes and CHECKs are armed in the database
  // -------------------------------------------------------------------------

  it("has MealCoupon_ticketId_key armed — a second coupon is a second dinner", async () => {
    const fx = await makeCoupon();
    await expect(
      prisma.mealCoupon.create({
        data: {
          orgId,
          eventId: fx.eventId,
          ticketId: fx.ticketId,
          code: `${fx.ticketCode}-M2`,
        },
      })
    ).rejects.toThrow();

    expect(await prisma.mealCoupon.count({ where: { ticketId: fx.ticketId } })).toBe(1);
  }, 60_000);

  it("has MealCoupon_code_key armed", async () => {
    const fx = await makeCoupon();
    const other = await makeCoupon();
    await expect(
      prisma.$executeRaw`UPDATE "MealCoupon" SET "code" = ${fx.couponCode} WHERE "id" = ${other.couponId}`
    ).rejects.toThrow();
  }, 60_000);

  it("has MealCoupon_redeem_complete armed — a redeemed row can never say nothing about who", async () => {
    const fx = await makeCoupon();
    await expect(
      prisma.$executeRaw`UPDATE "MealCoupon" SET "redeemedAt" = now() WHERE "id" = ${fx.couponId}`
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`UPDATE "MealCoupon" SET "redeemSource" = 'scanner' WHERE "id" = ${fx.couponId}`
    ).rejects.toThrow();
  }, 60_000);

  it("cascades away with its organization, so a purge leaves no orphan", async () => {
    const doomed = await prisma.organization.create({
      data: { name: `${TAG}-doomed`, slug: `${TAG}-doomed` },
      select: { id: true },
    });
    const fx = await makeCoupon({ orgIdOverride: doomed.id });
    await prisma.organization.delete({ where: { id: doomed.id } });
    expect(await prisma.mealCoupon.count({ where: { id: fx.couponId } })).toBe(0);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Minting in the payment path
  // -------------------------------------------------------------------------

  /** An event whose tiers can each be marked as including a meal. */
  async function makeMealEvent(tiers: { includesMeal: boolean; quantityTotal?: number }[]) {
    const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
    const org = await prisma.organization.create({
      data: { name: slug, slug, platformFeeBps: 0, platformFeeFlatPaise: 0 },
      select: { id: true },
    });
    createdOrgIds.push(org.id);

    const event = await prisma.event.create({
      data: {
        orgId: org.id,
        slug,
        title: `Mint fixture ${slug}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
        paymentMode: "GATEWAY",
      },
      select: { id: true },
    });

    const tierIds: string[] = [];
    for (const [i, spec] of tiers.entries()) {
      const tier = await prisma.ticketType.create({
        data: {
          eventId: event.id,
          name: spec.includesMeal ? `Tier ${i + 1} (dinner)` : `Tier ${i + 1}`,
          pricePaise: 100_000,
          sortOrder: i,
          quantityTotal: spec.quantityTotal ?? 20,
          maxPerOrder: 10,
          includesMeal: spec.includesMeal,
        },
        select: { id: true },
      });
      tierIds.push(tier.id);
    }
    return { orgId: org.id, eventId: event.id, tierIds };
  }

  const BUYER = { name: "Asha Menon", email: "asha@example.test", phone: "9876543210" };

  it("mints exactly one coupon per ticket on a tier that includes a meal", async () => {
    const { eventId, tierIds } = await makeMealEvent([{ includesMeal: true }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 3 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_MEAL_1", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });
    expect(paid.ok).toBe(true);

    const tickets = await prisma.ticket.findMany({
      where: { orderId: created.order.id },
      select: { id: true, code: true },
      orderBy: { code: "asc" },
    });
    const coupons = await prisma.mealCoupon.findMany({
      where: { ticketId: { in: tickets.map((t) => t.id) } },
      select: { ticketId: true, code: true, eventId: true, redeemedAt: true },
    });

    expect(tickets).toHaveLength(3);
    expect(coupons).toHaveLength(3);
    expect(new Set(coupons.map((c) => c.ticketId)).size).toBe(3);
    for (const ticket of tickets) {
      const coupon = coupons.find((c) => c.ticketId === ticket.id)!;
      expect(coupon.code).toBe(`${ticket.code}${MEAL_CODE_SUFFIX}`);
      expect(coupon.eventId).toBe(eventId);
      expect(coupon.redeemedAt).toBeNull();
    }
  }, 120_000);

  it("mints no coupon at all for a tier without a meal", async () => {
    const { eventId, tierIds } = await makeMealEvent([{ includesMeal: false }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_MEAL_2", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });

    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(2);
    expect(await prisma.mealCoupon.count({ where: { eventId } })).toBe(0);
  }, 120_000);

  it("mints per tier on a mixed cart", async () => {
    const { eventId, tierIds } = await makeMealEvent([
      { includesMeal: true },
      { includesMeal: false },
    ]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [
        { ticketTypeId: tierIds[0], quantity: 2 },
        { ticketTypeId: tierIds[1], quantity: 3 },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_MEAL_3", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });

    const tickets = await prisma.ticket.findMany({
      where: { orderId: created.order.id },
      select: { id: true, ticketTypeId: true },
    });
    expect(tickets).toHaveLength(5);

    const coupons = await prisma.mealCoupon.findMany({
      where: { eventId },
      select: { ticketId: true },
    });
    expect(coupons).toHaveLength(2);
    const mealTicketIds = new Set(
      tickets.filter((t) => t.ticketTypeId === tierIds[0]).map((t) => t.id)
    );
    for (const coupon of coupons) expect(mealTicketIds.has(coupon.ticketId)).toBe(true);
  }, 120_000);

  it("mints coupons for a free order too — the rail is indistinguishable downstream", async () => {
    const { eventId } = await makeMealEvent([]);
    const tier = await prisma.ticketType.create({
      data: {
        eventId,
        name: "Free dinner",
        pricePaise: 0,
        quantityTotal: 10,
        maxPerOrder: 10,
        includesMeal: true,
      },
      select: { id: true },
    });

    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tier.id, quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.requiresPayment).toBe(false);

    const paid = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    expect(await prisma.mealCoupon.count({ where: { eventId } })).toBe(2);
  }, 120_000);

  /**
   * The transactional property, proved by making the LAST statement in the body fail.
   *
   * `consumeHold()` runs after the coupon insert, so an expired hold rolls back a transaction in
   * which coupons were already written. If the insert were moved out of the body — into
   * `fulfillOrder()`, say — this order would end up with coupons and no tickets.
   */
  it("leaves no coupon behind when the mint rolls back", async () => {
    const { eventId, tierIds } = await makeMealEvent([{ includesMeal: true }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await prisma.hold.updateMany({
      where: { orderId: created.order.id, status: "ACTIVE" },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    await inv.reapExpiredHolds({ eventIds: [eventId] });

    const result = await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: {
        razorpayPaymentId: "pay_MEAL_ROLLBACK",
        amountPaise: created.order.money.totalPaise,
      },
      fulfill: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("HOLD_EXPIRED");

    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(0);
    expect(
      await prisma.mealCoupon.count({ where: { eventId } }),
      "a coupon that outlived a rolled-back mint is a free dinner with no ticket"
    ).toBe(0);
  }, 120_000);

  it("issues one coupon batch when markOrderPaid runs twice", async () => {
    const { eventId, tierIds } = await makeMealEvent([{ includesMeal: true }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const args = {
      orderId: created.order.id,
      reason: "WEBHOOK" as const,
      payment: {
        razorpayPaymentId: "pay_MEAL_TWICE",
        amountPaise: created.order.money.totalPaise,
      },
      fulfill: false,
    };
    await checkout.markOrderPaid(args);
    await checkout.markOrderPaid(args);

    expect(await prisma.mealCoupon.count({ where: { eventId } })).toBe(2);
  }, 120_000);

  it("issues one coupon batch when a webhook and the client fallback race", async () => {
    const { eventId, tierIds } = await makeMealEvent([{ includesMeal: true }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 2 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await warmPool(4);

    await Promise.all([
      checkout.markOrderPaid({
        orderId: created.order.id,
        reason: "WEBHOOK",
        payment: {
          razorpayPaymentId: "pay_MEAL_RACE",
          amountPaise: created.order.money.totalPaise,
        },
        fulfill: false,
      }),
      checkout.markOrderPaid({
        orderId: created.order.id,
        reason: "CLIENT",
        payment: {
          razorpayPaymentId: "pay_MEAL_RACE",
          amountPaise: created.order.money.totalPaise,
        },
        fulfill: false,
      }),
    ]);

    expect(await prisma.ticket.count({ where: { orderId: created.order.id } })).toBe(2);
    expect(
      await prisma.mealCoupon.count({ where: { eventId } }),
      "two coupon batches would be twice the dinners for one order"
    ).toBe(2);
  }, 120_000);

  it("does not retract a coupon when the tier is un-ticked afterwards", async () => {
    // The snapshot rule: somebody was sold dinner, so they get dinner.
    const { eventId, tierIds } = await makeMealEvent([{ includesMeal: true }]);
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: {
        razorpayPaymentId: "pay_MEAL_SNAP",
        amountPaise: created.order.money.totalPaise,
      },
      fulfill: false,
    });
    await prisma.ticketType.update({ where: { id: tierIds[0] }, data: { includesMeal: false } });

    expect(await prisma.mealCoupon.count({ where: { eventId } })).toBe(1);
  }, 120_000);

  it("a minted coupon signs, verifies and redeems end to end", async () => {
    withSecret(SECRET_A);
    const made = await makeMealEvent([{ includesMeal: true }]);
    const created = await checkout.createPendingOrder({
      eventId: made.eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: made.tierIds[0], quantity: 1 }],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    await checkout.markOrderPaid({
      orderId: created.order.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_MEAL_QR", amountPaise: created.order.money.totalPaise },
      fulfill: false,
    });

    const coupon = await prisma.mealCoupon.findFirstOrThrow({
      where: { eventId: made.eventId },
      select: { id: true },
    });

    // The whole chain against a real minted id: signed, scanned, verified, redeemed.
    const payload = signMealCouponQr(coupon.id)!;
    const verified = verifyMealCouponQr(payload);
    expect(verified).toEqual({ ok: true, couponId: coupon.id, keyVersion: "v1" });
    if (!verified.ok) return;

    // The manifest key a counter would carry is a prefix of what that QR presents.
    const shipped = manifestHmacForMeal(coupon.id, "v1");
    expect(parts(payload).hmac.startsWith(shipped)).toBe(true);
    expect(shipped.length).toBeLessThan(parts(payload).hmac.length);

    // And the same payload is refused at a door.
    expect(verifyTicketQr(payload)).toEqual({ ok: false, reason: "WRONG_TYPE" });

    const redeemed = await meals.redeemMealCoupon({
      orgId: made.orgId,
      couponId: verified.couponId,
      eventId: made.eventId,
      source: "scanner",
    });
    expect(redeemed.ok).toBe(true);
  }, 120_000);
});
