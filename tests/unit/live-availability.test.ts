import { describe, expect, it } from "vitest";
import { applyLiveAvailability, clampNote } from "@/components/public/live-availability";
import type { PublicTier } from "@/components/public/model";

const tier = (o: Partial<PublicTier>): PublicTier => ({
  id: "t1",
  name: "Couple",
  description: null,
  pricePaise: 100,
  quantityAvailable: 15,
  minPerOrder: 1,
  maxPerOrder: 4,
  salesStartAt: null,
  salesEndAt: null,
  groupName: null,
  sale: { kind: "on-sale" },
  ...o,
});

describe("applyLiveAvailability", () => {
  it("overwrites a stale count (B3: 15 -> 14)", () => {
    const [t] = applyLiveAvailability([tier({})], [{ id: "t1", quantityAvailable: 14, onSale: true }]);
    expect(t.quantityAvailable).toBe(14);
  });
  it("flips on-sale to sold-out at zero and back when seats return", () => {
    const [a] = applyLiveAvailability([tier({})], [{ id: "t1", quantityAvailable: 0, onSale: false }]);
    expect(a.sale.kind).toBe("sold-out");
    const [b] = applyLiveAvailability(
      [tier({ quantityAvailable: 0, sale: { kind: "sold-out" } })],
      [{ id: "t1", quantityAvailable: 2, onSale: true }]
    );
    expect(b.sale.kind).toBe("on-sale");
  });
  it("never reopens a closed tier and keeps tiers missing from the answer", () => {
    const [c] = applyLiveAvailability(
      [tier({ sale: { kind: "closed" } })],
      [{ id: "t1", quantityAvailable: 9, onSale: false }]
    );
    expect(c.sale.kind).toBe("closed");
    const [d] = applyLiveAvailability([tier({})], []);
    expect(d.quantityAvailable).toBe(15);
  });
});

describe("clampNote (B6)", () => {
  it("names the per-order max when that is the binding limit", () => {
    expect(clampNote(9, tier({}), { min: 1, max: 4 })).toBe("Max 4 per order");
  });
  it("names remaining seats when availability is lower", () => {
    expect(clampNote(9, tier({ quantityAvailable: 2 }), { min: 1, max: 2 })).toBe("Only 2 left");
  });
  it("says nothing for an in-range value and names a minimum", () => {
    expect(clampNote(3, tier({}), { min: 1, max: 4 })).toBeNull();
    expect(clampNote(1, tier({ minPerOrder: 2 }), { min: 2, max: 4 })).toBe("Minimum 2 per order");
  });
});
