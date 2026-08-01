import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { computeDiscountPaise } from "@/lib/promo";

/**
 * Promo code tests. Phase 5.
 *
 * The cap test runs against a **real Postgres** with a real `Promise.all`, for the same reason
 * the inventory suite does: the thing under test is Postgres serializing concurrent writers on
 * a row, and a mock reproduces none of it. A mocked version of this test passes instantly
 * against a read-then-write implementation that would hand out fifty redemptions on a cap of
 * five — which is precisely the bug it exists to catch.
 *
 * No `DATABASE_URL` → the database section skips (CLAUDE.md). The pure arithmetic section
 * always runs. For real:
 *
 *   npx dotenv -e .env.local -- vitest run tests/unit/promo.test.ts
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `promo-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** 50 concurrent statements need 50 connections, or the test measures `pool_timeout`. */
function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "25");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

let prisma: PrismaClient;
let promoLib: typeof import("@/lib/promo");
let orgId: string;
let eventId: string;

type PromoSpec = {
  code?: string;
  type?: "PERCENT" | "FLAT";
  valueBps?: number | null;
  valuePaise?: number | null;
  maxRedemptions?: number | null;
  redemptions?: number;
  active?: boolean;
  startsAt?: Date | null;
  endsAt?: Date | null;
  eventScoped?: boolean;
};

async function makePromo(spec: PromoSpec = {}) {
  return prisma.promoCode.create({
    data: {
      orgId,
      eventId: spec.eventScoped === false ? null : eventId,
      code: spec.code ?? `${TAG}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase(),
      type: spec.type ?? "PERCENT",
      valueBps: spec.valueBps === undefined ? 1000 : spec.valueBps,
      valuePaise: spec.valuePaise ?? null,
      maxRedemptions: spec.maxRedemptions === undefined ? null : spec.maxRedemptions,
      redemptions: spec.redemptions ?? 0,
      active: spec.active ?? true,
      startsAt: spec.startsAt ?? null,
      endsAt: spec.endsAt ?? null,
    },
    select: { id: true, code: true },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure arithmetic — no database, always runs
// ─────────────────────────────────────────────────────────────────────────────

describe("computeDiscountPaise", () => {
  it("percent rounds half up, in integer paise", () => {
    // 10% of 9999 paise = 999.9 → 1000.
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 9_999)).toBe(1_000);
    // 10% of 9994 = 999.4 → 999.
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 9_994)).toBe(999);
    // Exactly .5 rounds up: 5% of 30 paise is 1.5.
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 500, valuePaise: null }, 30)).toBe(2);
    // …and .49999 does not: 5% of 1001 paise is 50.05.
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 500, valuePaise: null }, 1_001)).toBe(50);
  });

  it("a discount can never exceed the subtotal", () => {
    // An organizer typo: 150%.
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 15_000, valuePaise: null }, 10_000)).toBe(10_000);
    // A flat code worth more than the cart.
    expect(computeDiscountPaise({ type: "FLAT", valueBps: null, valuePaise: 999_999 }, 10_000)).toBe(10_000);
    // Exactly 100%.
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 10_000, valuePaise: null }, 10_000)).toBe(10_000);
  });

  it("a discount can never be negative", () => {
    expect(computeDiscountPaise({ type: "FLAT", valueBps: null, valuePaise: -5_000 }, 10_000)).toBe(0);
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: -1_000, valuePaise: null }, 10_000)).toBe(0);
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: null, valuePaise: null }, 10_000)).toBe(0);
  });

  it("is zero against an empty or non-integer subtotal", () => {
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 0)).toBe(0);
    expect(computeDiscountPaise({ type: "FLAT", valueBps: null, valuePaise: 500 }, 0)).toBe(0);
    expect(computeDiscountPaise({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 10.5)).toBe(0);
  });

  it("never returns a float", () => {
    for (const subtotal of [1, 7, 99, 333, 1_234_567]) {
      for (const bps of [1, 33, 333, 1_000, 9_999]) {
        const d = computeDiscountPaise({ type: "PERCENT", valueBps: bps, valuePaise: null }, subtotal);
        expect(Number.isInteger(d), `${subtotal} × ${bps}bps produced ${d}`).toBe(true);
        expect(d).toBeLessThanOrEqual(subtotal);
        expect(d).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Real Postgres
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RAW_DATABASE_URL)("promo codes (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    promoLib = await import("@/lib/promo");

    // Neon suspends idle compute; the first statement of a run can take ~25s.
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;

    const event = await prisma.event.create({
      data: {
        orgId,
        slug: `${TAG}-event`,
        title: `Promo fixture ${TAG}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
      },
      select: { id: true },
    });
    eventId = event.id;
  }, 120_000);

  afterAll(async () => {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // The headline test
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "50 concurrent redemptions against a cap of 5: exactly 5 are applied",
    async () => {
      const promo = await makePromo({ maxRedemptions: 5 });

      const results = await Promise.all(
        Array.from({ length: 50 }, () => promoLib.redeemPromoCode(promo.id))
      );

      const ok = results.filter((r) => r.ok);
      const refused = results.filter((r) => !r.ok);

      expect(ok).toHaveLength(5);
      expect(refused).toHaveLength(45);
      for (const r of refused) {
        if (r.ok) continue;
        expect(r.reason).toBe("EXHAUSTED");
      }

      // Every winner saw a distinct counter value — proof the increments serialized rather
      // than five writers all reading 0 and all writing 1.
      const seen = ok.map((r) => (r.ok ? r.redemptions : -1)).sort((a, b) => a - b);
      expect(seen).toEqual([1, 2, 3, 4, 5]);

      const row = await prisma.promoCode.findUniqueOrThrow({
        where: { id: promo.id },
        select: { redemptions: true, maxRedemptions: true },
      });
      expect(row.redemptions).toBe(5);
      expect(row.redemptions).toBeLessThanOrEqual(row.maxRedemptions!);
    },
    180_000
  );

  it(
    "an uncapped code takes every concurrent redemption",
    async () => {
      const promo = await makePromo({ maxRedemptions: null });
      const results = await Promise.all(
        Array.from({ length: 30 }, () => promoLib.redeemPromoCode(promo.id))
      );
      expect(results.filter((r) => r.ok)).toHaveLength(30);
      const row = await prisma.promoCode.findUniqueOrThrow({
        where: { id: promo.id },
        select: { redemptions: true },
      });
      expect(row.redemptions).toBe(30);
    },
    180_000
  );

  it("a code already at its cap refuses the next redemption", async () => {
    const promo = await makePromo({ maxRedemptions: 2, redemptions: 2 });
    const result = await promoLib.redeemPromoCode(promo.id);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("EXHAUSTED");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Window, active flag and scoping are predicates on the statement, not a pre-read
  // ───────────────────────────────────────────────────────────────────────────

  it("redemption refuses an inactive code even when the cap allows it", async () => {
    const promo = await makePromo({ active: false, maxRedemptions: 100 });
    const result = await promoLib.redeemPromoCode(promo.id);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("INACTIVE");
    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
      select: { redemptions: true },
    });
    expect(row.redemptions).toBe(0);
  });

  it("redemption refuses outside the window", async () => {
    const future = await makePromo({ startsAt: new Date(Date.now() + 86_400_000) });
    const past = await makePromo({ endsAt: new Date(Date.now() - 86_400_000) });

    const a = await promoLib.redeemPromoCode(future.id);
    const b = await promoLib.redeemPromoCode(past.id);

    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.reason).toBe("NOT_STARTED");
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.reason).toBe("EXPIRED");
  });

  it("a code deactivated between the quote and the write is refused by the write", async () => {
    const promo = await makePromo({ maxRedemptions: 10 });

    const quoted = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: promo.code,
      subtotalPaise: 100_000,
    });
    expect(quoted.ok).toBe(true);

    // The organizer pulls the code in the seconds the buyer spent on the form.
    await prisma.promoCode.update({ where: { id: promo.id }, data: { active: false } });

    const redeemed = await promoLib.redeemPromoCode(promo.id);
    expect(redeemed.ok).toBe(false);
    if (!redeemed.ok) expect(redeemed.reason).toBe("INACTIVE");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Validation and lookup
  // ───────────────────────────────────────────────────────────────────────────

  it("validates a percent code against a cart", async () => {
    const promo = await makePromo({ type: "PERCENT", valueBps: 2_500 });
    const result = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: promo.code,
      subtotalPaise: 100_000,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.discountPaise).toBe(25_000);
  });

  it("validates a flat code and clamps it to the subtotal", async () => {
    const promo = await makePromo({ type: "FLAT", valueBps: null, valuePaise: 50_000 });
    const big = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: promo.code,
      subtotalPaise: 100_000,
    });
    const small = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: promo.code,
      subtotalPaise: 20_000,
    });
    expect(big.ok && big.discountPaise).toBe(50_000);
    expect(small.ok && small.discountPaise).toBe(20_000);
  });

  it("matches codes case-insensitively and rejects an unknown one", async () => {
    const promo = await makePromo({ code: `${TAG}-CASE`.toUpperCase() });
    const found = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: promo.code.toLowerCase(),
      subtotalPaise: 100_000,
    });
    expect(found.ok).toBe(true);

    const missing = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: "NOPE-NOT-A-CODE",
      subtotalPaise: 100_000,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("NOT_FOUND");
  });

  it("an org-wide code applies to any event in the org; another event's code does not", async () => {
    const orgWide = await makePromo({ eventScoped: false });

    const other = await prisma.event.create({
      data: {
        orgId,
        slug: `${TAG}-other`,
        title: "Other event",
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
      },
      select: { id: true },
    });

    const scoped = await makePromo({});

    const orgWideOnOther = await promoLib.validatePromoCode({
      orgId,
      eventId: other.id,
      code: orgWide.code,
      subtotalPaise: 100_000,
    });
    expect(orgWideOnOther.ok).toBe(true);

    const scopedOnOther = await promoLib.validatePromoCode({
      orgId,
      eventId: other.id,
      code: scoped.code,
      subtotalPaise: 100_000,
    });
    expect(scopedOnOther.ok).toBe(false);
    if (!scopedOnOther.ok) expect(scopedOnOther.reason).toBe("NOT_FOUND");
  });

  it("a code belonging to another org is invisible", async () => {
    const otherOrg = await prisma.organization.create({
      data: { name: `${TAG}-other-org`, slug: `${TAG}-other-org` },
      select: { id: true },
    });
    try {
      const foreign = await prisma.promoCode.create({
        data: { orgId: otherOrg.id, code: `${TAG}-FOREIGN`.toUpperCase(), type: "PERCENT", valueBps: 5_000 },
        select: { code: true },
      });
      const result = await promoLib.validatePromoCode({
        orgId,
        eventId,
        code: foreign.code,
        subtotalPaise: 100_000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("NOT_FOUND");
    } finally {
      await prisma.organization.deleteMany({ where: { id: otherOrg.id } });
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Release — the compensation, guarded in the other direction
  // ───────────────────────────────────────────────────────────────────────────

  it("release gives a redemption back and cannot drive the counter below zero", async () => {
    const promo = await makePromo({ maxRedemptions: 3 });

    await promoLib.redeemPromoCode(promo.id);
    const first = await promoLib.releasePromoRedemption(promo.id);
    expect(first.released).toBe(true);
    expect(first.redemptions).toBe(0);

    const second = await promoLib.releasePromoRedemption(promo.id);
    expect(second.released).toBe(false);

    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
      select: { redemptions: true },
    });
    expect(row.redemptions).toBe(0);
  });

  it(
    "20 concurrent releases against 5 redemptions return exactly 5",
    async () => {
      const promo = await makePromo({ maxRedemptions: 100, redemptions: 5 });

      const results = await Promise.all(
        Array.from({ length: 20 }, () => promoLib.releasePromoRedemption(promo.id))
      );
      expect(results.filter((r) => r.released)).toHaveLength(5);

      const row = await prisma.promoCode.findUniqueOrThrow({
        where: { id: promo.id },
        select: { redemptions: true },
      });
      expect(row.redemptions).toBe(0);
    },
    180_000
  );

  it(
    "redeem and release racing on a capped code leave the counter consistent",
    async () => {
      const promo = await makePromo({ maxRedemptions: 10, redemptions: 5 });

      const ops = [
        ...Array.from({ length: 10 }, () => promoLib.redeemPromoCode(promo.id)),
        ...Array.from({ length: 10 }, () => promoLib.releasePromoRedemption(promo.id)),
      ];
      await Promise.all(ops);

      const row = await prisma.promoCode.findUniqueOrThrow({
        where: { id: promo.id },
        select: { redemptions: true, maxRedemptions: true },
      });
      expect(row.redemptions).toBeGreaterThanOrEqual(0);
      expect(row.redemptions).toBeLessThanOrEqual(row.maxRedemptions!);
    },
    180_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // Transaction participation
  // ───────────────────────────────────────────────────────────────────────────

  it("a redemption inside a rolled-back transaction is not kept", async () => {
    const promo = await makePromo({ maxRedemptions: 5 });

    await expect(
      prisma.$transaction(async (tx) => {
        const redeemed = await promoLib.redeemPromoCode(promo.id, tx);
        expect(redeemed.ok).toBe(true);
        throw new Error("rollback");
      })
    ).rejects.toThrow("rollback");

    const row = await prisma.promoCode.findUniqueOrThrow({
      where: { id: promo.id },
      select: { redemptions: true },
    });
    expect(row.redemptions).toBe(0);
  });
});
