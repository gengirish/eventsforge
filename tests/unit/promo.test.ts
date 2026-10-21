import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { computeDiscountPaise, countPaidTickets, type PromoCartLine } from "@/lib/promo";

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

/**
 * The cart the pre-`FLAT_PER_TICKET` DB cases quote with: one ticket priced at the whole
 * subtotal. PERCENT and FLAT ignore the lines, so those cases are cart-agnostic by construction —
 * and the pure section asserts that rather than assuming it.
 */
function oneTicketCart(subtotalPaise: number): PromoCartLine[] {
  return [{ unitPricePaise: subtotalPaise, quantity: 1 }];
}

/**
 * **Every pure discount call goes through here**, so the arithmetic's signature lives at one
 * call site. Every assertion below is expressed in terms of a *cart*, which is what the number
 * is a function of: FLAT_PER_TICKET is min(valuePaise, unitPrice) per paid ticket, summed over
 * the lines, then clamped to the subtotal.
 *
 * The default cart is one ticket priced at the whole subtotal, which is what the PERCENT/FLAT
 * cases were written against.
 */
function discount(
  promo: Parameters<typeof computeDiscountPaise>[0],
  subtotalPaise: number,
  lines: readonly PromoCartLine[] = oneTicketCart(subtotalPaise)
): number {
  return computeDiscountPaise(promo, subtotalPaise, lines);
}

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
  type?: "PERCENT" | "FLAT" | "FLAT_PER_TICKET";
  valueBps?: number | null;
  minQuantity?: number | null;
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
      minQuantity: spec.minQuantity ?? null,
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
    expect(discount({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 9_999)).toBe(1_000);
    // 10% of 9994 = 999.4 → 999.
    expect(discount({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 9_994)).toBe(999);
    // Exactly .5 rounds up: 5% of 30 paise is 1.5.
    expect(discount({ type: "PERCENT", valueBps: 500, valuePaise: null }, 30)).toBe(2);
    // …and .49999 does not: 5% of 1001 paise is 50.05.
    expect(discount({ type: "PERCENT", valueBps: 500, valuePaise: null }, 1_001)).toBe(50);
  });

  it("a discount can never exceed the subtotal", () => {
    // An organizer typo: 150%.
    expect(discount({ type: "PERCENT", valueBps: 15_000, valuePaise: null }, 10_000)).toBe(10_000);
    // A flat code worth more than the cart.
    expect(discount({ type: "FLAT", valueBps: null, valuePaise: 999_999 }, 10_000)).toBe(10_000);
    // Exactly 100%.
    expect(discount({ type: "PERCENT", valueBps: 10_000, valuePaise: null }, 10_000)).toBe(10_000);
  });

  it("a discount can never be negative", () => {
    expect(discount({ type: "FLAT", valueBps: null, valuePaise: -5_000 }, 10_000)).toBe(0);
    expect(discount({ type: "PERCENT", valueBps: -1_000, valuePaise: null }, 10_000)).toBe(0);
    expect(discount({ type: "PERCENT", valueBps: null, valuePaise: null }, 10_000)).toBe(0);
  });

  it("is zero against an empty or non-integer subtotal", () => {
    expect(discount({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 0)).toBe(0);
    expect(discount({ type: "FLAT", valueBps: null, valuePaise: 500 }, 0)).toBe(0);
    expect(discount({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 10.5)).toBe(0);
  });

  it("never returns a float", () => {
    for (const subtotal of [1, 7, 99, 333, 1_234_567]) {
      for (const bps of [1, 33, 333, 1_000, 9_999]) {
        const d = discount({ type: "PERCENT", valueBps: bps, valuePaise: null }, subtotal);
        expect(Number.isInteger(d), `${subtotal} × ${bps}bps produced ${d}`).toBe(true);
        expect(d).toBeLessThanOrEqual(subtotal);
        expect(d).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// FLAT_PER_TICKET and the paid-ticket count — pure, always runs
// ─────────────────────────────────────────────────────────────────────────────

const PER_TICKET = { type: "FLAT_PER_TICKET" as const, valueBps: null, valuePaise: 10_000 };

/** `quantity` tickets at `unitPricePaise` each — one cart line. */
function paidLine(unitPricePaise: number, quantity: number): PromoCartLine {
  return { unitPricePaise, quantity };
}

describe("computeDiscountPaise — FLAT_PER_TICKET", () => {
  it("is the amount once per paid ticket when every ticket costs more than the amount", () => {
    // ₹100 off per head × 5 heads on ₹1,000 tickets.
    expect(discount(PER_TICKET, 500_000, [paidLine(100_000, 5)])).toBe(50_000);
    // 5 × ₹699 at ₹100/head.
    expect(discount(PER_TICKET, 349_500, [paidLine(69_900, 5)])).toBe(50_000);
  });

  /*
   * The review case. Tiers at ₹1 and ₹699, "₹100 off per head, min 5", cart 4 × ₹1 + 1 × ₹699.
   * Per head means per head: a ₹1 ticket can be discounted by at most ₹1, so the discount is
   * ₹4 + ₹100 = ₹104. The pre-fix engine multiplied by the count and clamped only to the
   * subtotal, writing 50000 — a 71% discount on a ₹703 cart from a "₹100 off each" code.
   */
  it("caps each line at its unit price (review case: 4 × ₹1 + 1 × ₹699 → 10400, not 50000)", () => {
    const lines = [paidLine(100, 4), paidLine(69_900, 1)];
    expect(countPaidTickets(lines)).toBe(5); // the minimum of 5 is met by the ₹1 tickets
    expect(discount(PER_TICKET, 70_300, lines)).toBe(10_400);
  });

  it("caps only the lines that need it (4 × ₹100 + 1 × ₹2000 at ₹500/head → 90000)", () => {
    const fiveHundred = { type: "FLAT_PER_TICKET" as const, valueBps: null, valuePaise: 50_000 };
    const lines = [paidLine(10_000, 4), paidLine(200_000, 1)];
    // 4 × min(50000, 10000) + 1 × min(50000, 200000) = 40000 + 50000.
    const d = discount(fiveHundred, 240_000, lines);
    expect(d).toBe(90_000);
    // Leaves 150000 to pay: a paid order, not the FREE path.
    expect(240_000 - d).toBeGreaterThan(0);
  });

  it("is clamped to the subtotal after the per-line cap", () => {
    // 5 × ₹699 at ₹100/head is 50000, against a subtotal stated as 30000.
    expect(discount(PER_TICKET, 30_000, [paidLine(69_900, 5)])).toBe(30_000);
  });

  it.each([0, -2, -5, 1.5, 2.5, Number.NaN])("a line quantity of %s contributes nothing", (quantity) => {
    expect(discount(PER_TICKET, 500_000, [paidLine(100_000, quantity)])).toBe(0);
    expect(discount(PER_TICKET, 500_000, [paidLine(100_000, 2), paidLine(100_000, quantity)])).toBe(20_000);
  });

  it.each([0, -500, 99.5])("a line priced at %s contributes nothing", (price) => {
    expect(discount(PER_TICKET, 500_000, [paidLine(price, 5)])).toBe(0);
    expect(discount(PER_TICKET, 500_000, [paidLine(100_000, 2), paidLine(price, 5)])).toBe(20_000);
  });

  it("an empty cart earns nothing", () => {
    expect(discount(PER_TICKET, 500_000, [])).toBe(0);
  });

  it("is zero against an empty subtotal, whatever the cart", () => {
    expect(discount(PER_TICKET, 0, [paidLine(100_000, 5)])).toBe(0);
  });

  it("a negative per-ticket amount never becomes a surcharge", () => {
    expect(
      discount({ type: "FLAT_PER_TICKET", valueBps: null, valuePaise: -10_000 }, 500_000, [
        paidLine(100_000, 5),
      ])
    ).toBe(0);
  });
});

describe("computeDiscountPaise — PERCENT and FLAT are independent of the cart's lines", () => {
  /*
   * The cart became an input for the sake of one type. If either existing type started reading
   * it, every historical code would silently change what it discounts.
   */
  it.each([0, 1, 5, 99])("FLAT is once per order with %s paid tickets", (count) => {
    const lines = count > 0 ? [paidLine(1_000, count)] : [];
    expect(discount({ type: "FLAT", valueBps: null, valuePaise: 10_000 }, 500_000, lines)).toBe(10_000);
  });

  it.each([0, 1, 5, 99])("PERCENT rounds the same with %s paid tickets", (count) => {
    const lines = count > 0 ? [paidLine(1_000, count)] : [];
    expect(discount({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 9_999, lines)).toBe(1_000);
    expect(discount({ type: "PERCENT", valueBps: 1000, valuePaise: null }, 9_994, lines)).toBe(999);
  });
});

describe("countPaidTickets", () => {
  it("counts tickets on paid tiers only", () => {
    expect(
      countPaidTickets([
        { unitPricePaise: 100_000, quantity: 4 },
        { unitPricePaise: 0, quantity: 1 },
      ])
    ).toBe(4);
  });

  it("is zero for an all-free cart", () => {
    expect(
      countPaidTickets([
        { unitPricePaise: 0, quantity: 3 },
        { unitPricePaise: 0, quantity: 2 },
      ])
    ).toBe(0);
  });

  it("is zero for an empty cart", () => {
    expect(countPaidTickets([])).toBe(0);
  });

  it("a malformed line contributes nothing, and cannot lower a good line's count", () => {
    const good = { unitPricePaise: 100_000, quantity: 2 };
    for (const bad of [
      { unitPricePaise: 100_000, quantity: 0 },
      { unitPricePaise: 100_000, quantity: -3 },
      { unitPricePaise: 100_000, quantity: 1.5 },
      { unitPricePaise: -100_000, quantity: 3 },
      { unitPricePaise: 99.5, quantity: 3 },
    ]) {
      expect(countPaidTickets([bad]), JSON.stringify(bad)).toBe(0);
      expect(countPaidTickets([good, bad]), JSON.stringify(bad)).toBe(2);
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
      lines: oneTicketCart(100_000),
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
      lines: oneTicketCart(100_000),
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
      lines: oneTicketCart(100_000),
    });
    const small = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: promo.code,
      subtotalPaise: 20_000,
      lines: oneTicketCart(20_000),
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
      lines: oneTicketCart(100_000),
    });
    expect(found.ok).toBe(true);

    const missing = await promoLib.validatePromoCode({
      orgId,
      eventId,
      code: "NOPE-NOT-A-CODE",
      subtotalPaise: 100_000,
      lines: oneTicketCart(100_000),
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
      lines: oneTicketCart(100_000),
    });
    expect(orgWideOnOther.ok).toBe(true);

    const scopedOnOther = await promoLib.validatePromoCode({
      orgId,
      eventId: other.id,
      code: scoped.code,
      subtotalPaise: 100_000,
      lines: oneTicketCart(100_000),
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
        lines: oneTicketCart(100_000),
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
  // ───────────────────────────────────────────────────────────────────────────
  // minQuantity — a gate on the paid-ticket count, checked after every validity condition
  // ───────────────────────────────────────────────────────────────────────────

  async function quote(code: string, subtotalPaise: number, lines: readonly PromoCartLine[]) {
    return promoLib.validatePromoCode({ orgId, eventId, code, subtotalPaise, lines });
  }

  it("a per-ticket code one ticket short of its minimum is refused, naming the number", async () => {
    const promo = await makePromo({
      type: "FLAT_PER_TICKET",
      valueBps: null,
      valuePaise: 10_000,
      minQuantity: 5,
    });
    const result = await quote(promo.code, 400_000, [paidLine(100_000, 4)]);
    expect(result).toEqual({
      ok: false,
      reason: "BELOW_MIN_QUANTITY",
      minQuantity: 5,
      message: "This code needs at least 5 tickets on paid ticket types",
    });
  });

  it("a per-ticket code at exactly its minimum discounts every paid ticket", async () => {
    const promo = await makePromo({
      type: "FLAT_PER_TICKET",
      valueBps: null,
      valuePaise: 10_000,
      minQuantity: 5,
    });
    const result = await quote(promo.code, 500_000, [paidLine(100_000, 5)]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.discountPaise).toBe(50_000);
  });

  it("minQuantity gates PERCENT and FLAT codes too", async () => {
    const pct = await makePromo({ type: "PERCENT", valueBps: 1_000, minQuantity: 3 });
    const flat = await makePromo({ type: "FLAT", valueBps: null, valuePaise: 5_000, minQuantity: 3 });

    for (const promo of [pct, flat]) {
      const short = await quote(promo.code, 200_000, [paidLine(100_000, 2)]);
      expect(short.ok, promo.code).toBe(false);
      if (!short.ok) {
        expect(short.reason).toBe("BELOW_MIN_QUANTITY");
        expect(short.minQuantity).toBe(3);
      }
    }

    const pctOk = await quote(pct.code, 300_000, [paidLine(100_000, 3)]);
    const flatOk = await quote(flat.code, 300_000, [paidLine(100_000, 3)]);
    expect(pctOk.ok && pctOk.discountPaise).toBe(30_000);
    expect(flatOk.ok && flatOk.discountPaise).toBe(5_000);
  });

  it("a code with no minimum behaves as before", async () => {
    const pct = await makePromo({ type: "PERCENT", valueBps: 1_000, minQuantity: null });
    const flat = await makePromo({ type: "FLAT", valueBps: null, valuePaise: 5_000, minQuantity: null });
    // A single paid ticket — and an empty line list — both still discount.
    for (const count of [1, 0]) {
      const lines = count > 0 ? [paidLine(100_000, count)] : [];
      const a = await quote(pct.code, 100_000, lines);
      const b = await quote(flat.code, 100_000, lines);
      expect(a.ok && a.discountPaise, `percent @ ${count}`).toBe(10_000);
      expect(b.ok && b.discountPaise, `flat @ ${count}`).toBe(5_000);
    }
  });

  it("a per-ticket code on a cart with no paid tickets is NO_DISCOUNT, not misconfigured", async () => {
    const promo = await makePromo({ type: "FLAT_PER_TICKET", valueBps: null, valuePaise: 10_000 });
    // Only free tickets in the cart: nothing for a per-ticket code to discount.
    const result = await quote(promo.code, 100_000, [paidLine(0, 2)]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("NO_DISCOUNT");
  });

  it("an expired code with an unmet minimum says EXPIRED, never 'add tickets'", async () => {
    const promo = await makePromo({
      type: "FLAT_PER_TICKET",
      valueBps: null,
      valuePaise: 10_000,
      minQuantity: 5,
      endsAt: new Date(Date.now() - 86_400_000),
    });
    const result = await quote(promo.code, 100_000, [paidLine(100_000, 1)]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("EXPIRED");
      expect(result.minQuantity).toBeUndefined();
    }
  });

  it("an exhausted code with an unmet minimum says EXHAUSTED, never 'add tickets'", async () => {
    const promo = await makePromo({
      type: "FLAT_PER_TICKET",
      valueBps: null,
      valuePaise: 10_000,
      minQuantity: 5,
      maxRedemptions: 2,
      redemptions: 2,
    });
    const result = await quote(promo.code, 100_000, [paidLine(100_000, 1)]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("EXHAUSTED");
      expect(result.minQuantity).toBeUndefined();
    }
  });

  /*
   * Cheap paid tiers DO count towards a minimum — intentionally, and only safe because the
   * per-ticket discount is capped at each ticket's own price: four ₹1 tickets unlock the code
   * and earn ₹1 each, not ₹100.
   */
  it("₹1 tickets count towards the minimum and earn at most their own price (review case)", async () => {
    const promo = await makePromo({
      type: "FLAT_PER_TICKET",
      valueBps: null,
      valuePaise: 10_000,
      minQuantity: 5,
    });
    const result = await quote(promo.code, 70_300, [paidLine(100, 4), paidLine(69_900, 1)]);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (result.ok) expect(result.discountPaise).toBe(10_400);
  });
});
