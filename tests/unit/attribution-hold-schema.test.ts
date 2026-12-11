import { describe, expect, it } from "vitest";
import { EMPTY_ATTRIBUTION } from "@/lib/attribution";
import { checkoutHoldSchema } from "@/lib/validations";

/**
 * `attribution` on `POST /api/checkout/hold` — the boundary half of PLAN-ORDER-ATTRIBUTION.md.
 *
 * Three rules, each a way this field could become an incident:
 *   - D2: it **cannot refuse a checkout**. A mangled value is dropped, never a 400.
 *   - It is **top level**. A key nested inside `buyer` (or anywhere else) is not read, so the
 *     contract the browser follows is the only one the server honours.
 *   - What reaches `createPendingOrder()` is the *normalised* value, never the raw body.
 */

const BASE = {
  eventId: "evt_1",
  buyer: { name: "Asha Rao", email: "asha@example.test" },
  items: [{ ticketTypeId: "tier_1", quantity: 1 }],
};

function parse(body: unknown) {
  return checkoutHoldSchema.safeParse(body);
}

describe("checkoutHoldSchema.attribution", () => {
  it("parses a valid top-level attribution to the normalised Attribution", () => {
    const res = parse({
      ...BASE,
      attribution: {
        utmSource: "  Instagram ",
        utmMedium: "social",
        utmCampaign: "launch",
        utmContent: "IMG-07",
        referrerHost: "l.instagram.com",
        smuggled: "ignored",
      },
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.attribution).toEqual({
      utmSource: "Instagram",
      utmMedium: "social",
      utmCampaign: "launch",
      utmContent: "IMG-07",
      utmTerm: null,
      referrerHost: "l.instagram.com",
    });
  });

  it("a body without attribution still parses, and carries none", () => {
    const res = parse(BASE);
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.attribution ?? null).toBeNull();
  });

  it("a malformed attribution never fails the request (D2)", () => {
    for (const bad of [42, "x", "x".repeat(10_000), [], [{ utmSource: "a" }], true, null, {}]) {
      const res = parse({ ...BASE, attribution: bad });
      expect(res.success, `attribution: ${JSON.stringify(bad)?.slice(0, 30)}`).toBe(true);
      if (!res.success) continue;
      expect(res.data.attribution ?? null).toBeNull();
    }
  });

  it("an oversized or wrongly-typed field is dropped without losing its neighbours", () => {
    const res = parse({
      ...BASE,
      attribution: { utmSource: "instagram", utmContent: "x".repeat(5000), utmMedium: 42 },
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.attribution).toEqual({ ...EMPTY_ATTRIBUTION, utmSource: "instagram" });
  });

  it("an attribution nested inside buyer is NOT surfaced at the top level", () => {
    const res = parse({
      ...BASE,
      buyer: { ...BASE.buyer, attribution: { utmSource: "instagram", utmContent: "IMG-07" } },
    });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.attribution ?? null).toBeNull();
    expect(res.data.buyer).not.toHaveProperty("attribution");
  });

  it("an attribution nested inside form is NOT surfaced either", () => {
    const res = parse({ ...BASE, form: { order: { attribution: { utmSource: "instagram" } } } });
    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.attribution ?? null).toBeNull();
  });

  it("does not make attribution able to rescue an otherwise invalid body", () => {
    const res = parse({
      ...BASE,
      items: [],
      attribution: { utmSource: "instagram" },
    });
    expect(res.success).toBe(false);
  });
});
