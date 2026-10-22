import { describe, expect, it } from "vitest";
import { eventCreateSchema, eventUpdateSchema, tierCreateSchema } from "@/lib/validations";
import { TIER_ORDER_BY } from "@/lib/tier-order";

/**
 * Phase 2 of PLAN-EVENT-PARITY.md — the validation half of the registration deadline and tier
 * grouping.
 *
 * `registrationClosesAt` is *enforced* inside `takeHold()`'s conditional UPDATE, which needs a
 * database and is covered by the integration suite. What is decidable here is the rule about
 * which values are accepted at all, and one of them is easy to get backwards.
 */

const BASE = {
  title: "Soldierathon",
  startsAt: "2026-09-27T00:00:00.000Z",
  endsAt: "2026-09-27T12:00:00.000Z",
};

describe("registrationClosesAt", () => {
  it("accepts a deadline before the event ends", () => {
    const parsed = eventCreateSchema.safeParse({
      ...BASE,
      registrationClosesAt: "2026-09-01T00:00:00.000Z",
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts no deadline at all", () => {
    expect(eventCreateSchema.safeParse(BASE).success).toBe(true);
    expect(
      eventCreateSchema.safeParse({ ...BASE, registrationClosesAt: null }).success
    ).toBe(true);
  });

  /*
   * The one that matters. `takeHold()` refuses every cart once `endsAt` passes, whatever this
   * column says — so a deadline past the end is a control that does nothing, and the organizer
   * is left believing registration is governed by a date with no effect.
   */
  it("refuses a deadline after the event ends", () => {
    const parsed = eventCreateSchema.safeParse({
      ...BASE,
      registrationClosesAt: "2026-10-05T00:00:00.000Z",
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts a deadline exactly at the event end", () => {
    // The boundary is inclusive: closing registration at the moment the event ends is the same
    // thing as not setting one, and refusing it would be a confusing off-by-one to hit.
    const parsed = eventCreateSchema.safeParse({
      ...BASE,
      registrationClosesAt: BASE.endsAt,
    });
    expect(parsed.success).toBe(true);
  });

  /*
   * Deliberately allowed. Setting a past deadline is how an organizer closes entries *now*;
   * refusing it would leave them setting a time a minute out and waiting for it.
   */
  it("accepts a deadline in the past", () => {
    const parsed = eventCreateSchema.safeParse({
      ...BASE,
      registrationClosesAt: "2020-01-01T00:00:00.000Z",
    });
    expect(parsed.success).toBe(true);
  });

  /*
   * On a PATCH the schema can only compare the fields it was handed. A deadline arriving without
   * an `endsAt` therefore passes here and is checked against the *stored* end in the route —
   * the same split the start/end ordering rule already lives with. This test pins that this is
   * the intended behaviour rather than an oversight somebody later "fixes" by rejecting it.
   */
  it("does not refuse a lone deadline on a PATCH — the handler checks it against the stored end", () => {
    const parsed = eventUpdateSchema.safeParse({
      registrationClosesAt: "2030-01-01T00:00:00.000Z",
    });
    expect(parsed.success).toBe(true);
  });

  it("still refuses one on a PATCH that moves both", () => {
    const parsed = eventUpdateSchema.safeParse({
      endsAt: BASE.endsAt,
      startsAt: BASE.startsAt,
      registrationClosesAt: "2030-01-01T00:00:00.000Z",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("transfersEnabled", () => {
  it("is optional, so an untouched event keeps the column default", () => {
    expect(eventCreateSchema.safeParse(BASE).success).toBe(true);
  });

  it("round-trips both values", () => {
    for (const value of [true, false]) {
      const parsed = eventUpdateSchema.safeParse({ transfersEnabled: value });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.transfersEnabled).toBe(value);
    }
  });
});

describe("tier grouping", () => {
  const TIER = { name: "Half Marathon", pricePaise: 119900, quantityTotal: 2300 };

  it("accepts a group name", () => {
    const parsed = tierCreateSchema.safeParse({ ...TIER, groupName: "Civil Citizens" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.groupName).toBe("Civil Citizens");
  });

  it("accepts no group — the state every existing tier is in", () => {
    expect(tierCreateSchema.safeParse(TIER).success).toBe(true);
    expect(tierCreateSchema.safeParse({ ...TIER, groupName: null }).success).toBe(true);
  });

  /*
   * `optionalText` trims. That matters because grouping is by **exact string**: without it,
   * `"VIP"` and `"VIP "` would render as two headings with what looks like the same name, and
   * the organizer would have no way to see the difference.
   */
  it("trims, so a stray space cannot split one group into two", () => {
    const parsed = tierCreateSchema.safeParse({ ...TIER, groupName: "  VIP  " });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.groupName).toBe("VIP");
  });

  it("refuses a group name longer than the column allows", () => {
    const parsed = tierCreateSchema.safeParse({ ...TIER, groupName: "x".repeat(81) });
    expect(parsed.success).toBe(false);
  });

  it("orders groups independently of tiers within them", () => {
    const parsed = tierCreateSchema.safeParse({
      ...TIER,
      groupName: "VIP",
      groupSortOrder: 3,
      sortOrder: 0,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      // Two separate numbers on purpose: moving a whole group must not require renumbering
      // every tier inside it.
      expect(parsed.data.groupSortOrder).toBe(3);
      expect(parsed.data.sortOrder).toBe(0);
    }
  });
});

describe("TIER_ORDER_BY", () => {
  /*
   * Found by looking at the screen, not by a test: `sortOrder` numbers a tier *within* its group,
   * so ordering by it alone interleaves a 19-tier event into a jumble — every group's first tier,
   * then every group's second. The public page read correctly because it had its own ordering;
   * the organizer's list did not.
   *
   * These assertions are shallow on purpose. The real fix is that one constant now feeds all four
   * tier reads, and the thing worth pinning is that nobody quietly puts `sortOrder` back in front.
   */
  it("orders by group before position within the group", () => {
    const keys = TIER_ORDER_BY.map((o) => Object.keys(o)[0]);
    expect(keys.indexOf("groupSortOrder")).toBeLessThan(keys.indexOf("sortOrder"));
    expect(keys[0]).toBe("groupSortOrder");
  });

  /*
   * `id`, not `createdAt`. A nineteen-row `createMany` gives every tier the same timestamp to the
   * millisecond, so `createdAt` is not a tiebreaker at all on exactly the import this was built
   * for — two loads of unchanged data could come back in different orders.
   */
  it("ends on a unique tiebreaker so the order is total", () => {
    const keys = TIER_ORDER_BY.map((o) => Object.keys(o)[0]);
    expect(keys[keys.length - 1]).toBe("id");
    expect(keys).not.toContain("createdAt");
  });
});

describe("attendeeGroupUrl", () => {
  it("is optional, so an untouched event has no group link", () => {
    expect(eventCreateSchema.safeParse(BASE).success).toBe(true);
  });

  it("accepts an https invite, and an empty string to clear it", () => {
    for (const value of ["https://chat.whatsapp.com/AbCdEfGh123", "", null]) {
      expect(eventUpdateSchema.safeParse({ attendeeGroupUrl: value }).success).toBe(true);
    }
  });

  it("refuses anything that is not https — the link is printed as a button holders trust", () => {
    for (const value of [
      "http://chat.whatsapp.com/AbCdEfGh123",
      "javascript:alert(1)",
      "chat.whatsapp.com/AbCdEfGh123",
    ]) {
      expect(eventUpdateSchema.safeParse({ attendeeGroupUrl: value }).success).toBe(false);
    }
  });
});
