import { describe, expect, it } from "vitest";
import { normalizePromoCode } from "@/lib/promo";
import { promoCreateSchema, promoUpdateSchema } from "@/lib/validations";

/**
 * `promoCodeSchema` (validations.ts) normalises what the **organizer** types when creating a
 * code. `normalizePromoCode()` (promo.ts) normalises what the **buyer** types at checkout.
 *
 * They are two functions because `promo.ts` imports Prisma and `validations.ts` is reachable
 * from client components — the same split, and the same remedy, as `help/registry.ts` and
 * `help/links.ts`. This file is the remedy: it asserts they agree rather than trusting them to.
 *
 * The failure a drift produces is nasty and silent. `@@unique([eventId, code])` is
 * case-sensitive, so a code stored in one normalisation and looked up in another saves cleanly,
 * appears correctly in the dashboard, and is simply never found — the buyer is told the code is
 * invalid and there is nothing in the row to explain why.
 */

function createdCode(input: string): string | null {
  const parsed = promoCreateSchema.safeParse({
    code: input,
    type: "PERCENT",
    valueBps: 1000,
  });
  return parsed.success ? parsed.data.code : null;
}

describe("promo code normalisation agrees across the two modules", () => {
  /*
   * Every case that is accepted at creation must round-trip through the buyer's normaliser
   * unchanged. That is the actual invariant — not "both uppercase", which would still permit a
   * disagreement about whitespace or hyphens.
   */
  const accepted = ["TEAM25", "team25", "  Team25  ", "EARLY-BIRD", "a1b", "GUNNERS-200"];

  it.each(accepted)("stores %j in the form the buyer's lookup produces", (input) => {
    const stored = createdCode(input);
    expect(stored).not.toBeNull();
    expect(normalizePromoCode(stored!)).toBe(stored);
  });

  it("stores the same string the buyer's normaliser would produce from the same input", () => {
    for (const input of accepted) {
      expect(createdCode(input)).toBe(normalizePromoCode(input));
    }
  });
});

describe("promo code shape", () => {
  /*
   * Inner whitespace is refused rather than stripped, and that is the point of the regex: the
   * organizer's schema could strip it, but `normalizePromoCode()` only trims the ends, so a
   * stored "SPRING24" could never be matched by a buyer typing the "SPRING 24" on the poster.
   * Refusing at creation is the only version of this that cannot drift.
   */
  it("refuses a code with a space rather than silently joining it", () => {
    expect(createdCode("SPRING 24")).toBeNull();
  });

  it.each(["AB", "", "  "])("refuses %j as too short", (input) => {
    expect(createdCode(input)).toBeNull();
  });

  it("refuses punctuation that does not survive a poster", () => {
    for (const bad of ["TEAM_25", "TEAM.25", "TEAM/25", "TEAM+25", "TÉAM25"]) {
      expect(createdCode(bad), bad).toBeNull();
    }
  });

  it("refuses a code longer than the column's 32 characters", () => {
    expect(createdCode("A".repeat(33))).toBeNull();
  });
});

describe("promo value must match the declared type", () => {
  /*
   * A PERCENT row carrying only `valuePaise` discounts nothing: `computeDiscountPaise()`
   * switches on `type` and finds the value in the other column. It validates, it saves, and it
   * is a code that does not work — which is worse than one that is refused.
   */
  it("refuses a percent code with no percentage", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "TEAM25",
      type: "PERCENT",
      valuePaise: 10_000,
    });
    expect(parsed.success).toBe(false);
  });

  it("refuses a flat code with no amount", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "TEAM25",
      type: "FLAT",
      valueBps: 1000,
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts a 100% code — comping a ticket is a real thing to do", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "COMP",
      type: "PERCENT",
      valueBps: 10_000,
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses more than 100%", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "OOPS",
      type: "PERCENT",
      valueBps: 50_000,
    });
    expect(parsed.success).toBe(false);
  });
});

describe("the redemption counter is not writable", () => {
  /*
   * `redemptions` is incremented by the conditional UPDATE inside `redeemPromoCode()`, which is
   * what makes `maxRedemptions` hold under concurrency. An editable counter is a way to hand
   * out more discounts than the cap allows.
   *
   * Zod strips unknown keys, so this asserts the stripping rather than a rejection — the same
   * shape `tierBase` relies on for `quantityHeld` / `quantitySold`.
   */
  it("strips `redemptions` from a create payload", () => {
    const parsed = promoCreateSchema.parse({
      code: "TEAM25",
      type: "PERCENT",
      valueBps: 1000,
      redemptions: 9999,
    });
    expect(parsed).not.toHaveProperty("redemptions");
  });

  it("strips `redemptions` from an update payload", () => {
    const parsed = promoUpdateSchema.parse({
      id: "promo_1",
      active: false,
      redemptions: 0,
    });
    expect(parsed).not.toHaveProperty("redemptions");
  });
});

describe("promo validity window", () => {
  it("refuses an end before its start", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "TEAM25",
      type: "PERCENT",
      valueBps: 1000,
      startsAt: "2026-09-10T00:00:00.000Z",
      endsAt: "2026-09-01T00:00:00.000Z",
    });
    expect(parsed.success).toBe(false);
  });

  /** A cap of zero is a code that can never work; `active: false` says that far more clearly. */
  it("refuses a redemption cap of zero", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "TEAM25",
      type: "PERCENT",
      valueBps: 1000,
      maxRedemptions: 0,
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts a null cap as unlimited", () => {
    const parsed = promoCreateSchema.safeParse({
      code: "TEAM25",
      type: "PERCENT",
      valueBps: 1000,
      maxRedemptions: null,
    });
    expect(parsed.success).toBe(true);
  });
});

describe("FLAT_PER_TICKET and minQuantity", () => {
  const perTicket = { code: "GROUP5", type: "FLAT_PER_TICKET" as const };

  /*
   * A per-ticket code multiplies `valuePaise` by the cart, so a missing amount is a code that
   * saves and then discounts nothing. `PromoCode_flat_per_ticket_value` refuses it in Postgres
   * too; this is the refusal an organizer actually reads.
   */
  it("refuses a per-ticket code with no amount", () => {
    expect(promoCreateSchema.safeParse(perTicket).success).toBe(false);
    expect(promoCreateSchema.safeParse({ ...perTicket, valueBps: 1000 }).success).toBe(false);
  });

  it("accepts a per-ticket code with an amount", () => {
    const parsed = promoCreateSchema.safeParse({ ...perTicket, valuePaise: 10_000, minQuantity: 5 });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.type).toBe("FLAT_PER_TICKET");
      expect(parsed.data.valuePaise).toBe(10_000);
      expect(parsed.data.minQuantity).toBe(5);
    }
  });

  it.each([0, -1, 1.5, 101])("refuses a minimum of %s", (minQuantity) => {
    const parsed = promoCreateSchema.safeParse({ ...perTicket, valuePaise: 10_000, minQuantity });
    expect(parsed.success).toBe(false);
  });

  it.each([1, 5, 100, null])("accepts a minimum of %s", (minQuantity) => {
    const parsed = promoCreateSchema.safeParse({ ...perTicket, valuePaise: 10_000, minQuantity });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.minQuantity).toBe(minQuantity);
  });

  it("applies the same minimum bounds on an update", () => {
    expect(promoUpdateSchema.safeParse({ id: "promo_1", minQuantity: 0 }).success).toBe(false);
    expect(promoUpdateSchema.safeParse({ id: "promo_1", minQuantity: 101 }).success).toBe(false);
    expect(promoUpdateSchema.safeParse({ id: "promo_1", minQuantity: null }).success).toBe(true);
  });

  /*
   * PATCH switching a PERCENT code to per-ticket without saying how much. The route re-checks
   * the merged row too; this is the payload-level refusal.
   */
  it("refuses a PATCH that switches to FLAT_PER_TICKET without an amount", () => {
    expect(promoUpdateSchema.safeParse({ id: "promo_1", type: "FLAT_PER_TICKET" }).success).toBe(false);
    expect(
      promoUpdateSchema.safeParse({ id: "promo_1", type: "FLAT_PER_TICKET", valueBps: 1000 }).success
    ).toBe(false);
    expect(
      promoUpdateSchema.safeParse({ id: "promo_1", type: "FLAT_PER_TICKET", valuePaise: 10_000 }).success
    ).toBe(true);
  });
});

describe("a per-ticket amount of zero", () => {
  /*
   * `PromoCode_flat_per_ticket_value` requires valuePaise > 0 for FLAT_PER_TICKET, so a zero that
   * got past the schema would surface as a 500 from the constraint. FLAT 0 is deliberately left
   * alone: that CHECK does not cover it, and it was accepted before.
   */
  it("refuses FLAT_PER_TICKET valuePaise 0, naming the rule", () => {
    const parsed = promoCreateSchema.safeParse({ code: "GROUP5", type: "FLAT_PER_TICKET", valuePaise: 0 });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((i) => i.message)).toContain(
        "A per-ticket discount must be at least 1 paise"
      );
    }
  });

  it("refuses FLAT_PER_TICKET valuePaise 0 on an update too", () => {
    const parsed = promoUpdateSchema.safeParse({ id: "promo_1", type: "FLAT_PER_TICKET", valuePaise: 0 });
    expect(parsed.success).toBe(false);
  });

  it("accepts 1 paise per ticket", () => {
    expect(
      promoCreateSchema.safeParse({ code: "GROUP5", type: "FLAT_PER_TICKET", valuePaise: 1 }).success
    ).toBe(true);
  });

  it("still accepts FLAT valuePaise 0", () => {
    expect(promoCreateSchema.safeParse({ code: "ZERO", type: "FLAT", valuePaise: 0 }).success).toBe(true);
  });
});
