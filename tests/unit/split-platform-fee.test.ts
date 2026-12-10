import { describe, expect, it } from "vitest";
import { computeOrderMoney, splitPlatformFee } from "@/lib/checkout";

/**
 * QA D9 (05/12/2026): "platform fee ₹15.50 on ₹40.50 gross (~38%)". Re-derived from
 * `computeOrderMoney()`: 5 paid tickets × ₹5 at 200 bps + ₹3 flat = round(2500 × 0.02) + 5 × 300 =
 * 50 + 1500 = 1550. Correct by the formula; the display hid the flat part. `splitPlatformFee()` is
 * display-only and must always sum back to the stored fee.
 */
describe("splitPlatformFee", () => {
  it("re-derives the EF-2DNQ9S fee from the formula, then splits it", () => {
    const money = computeOrderMoney(
      [{ ticketTypeId: "t", unitPricePaise: 500, quantity: 5, tierNameSnapshot: "T" }],
      { platformFeeBps: 200, platformFeeFlatPaise: 300, feeBearer: "BUYER", paymentMode: "GATEWAY", ticketGstBps: 0, feeGstBps: 0 }
    );
    expect(money.platformFeePaise).toBe(1_550);
    expect(money.totalPaise).toBe(4_050);
    expect(
      splitPlatformFee({ subtotalPaise: 2_500, discountPaise: 0, platformFeePaise: 1_550, platformFeeBpsSnapshot: 200 })
    ).toEqual({ percentPaise: 50, perTicketPaise: 1_500 });
  });

  it("always sums back to the stored fee, across rates, discounts and rounding", () => {
    for (const bps of [0, 1, 150, 299, 300, 2500]) {
      for (const flat of [0, 300, 10_000]) {
        for (const [unit, qty, discount] of [
          [499, 3, 0],
          [69_900, 1, 10_000],
          [333, 7, 1],
          [100, 1, 100],
        ] as const) {
          const money = computeOrderMoney(
            [{ ticketTypeId: "t", unitPricePaise: unit, quantity: qty, tierNameSnapshot: "T" }],
            { platformFeeBps: bps, platformFeeFlatPaise: flat, feeBearer: "BUYER", paymentMode: "GATEWAY", ticketGstBps: 0, feeGstBps: 0 },
            discount
          );
          const parts = splitPlatformFee({
            subtotalPaise: money.subtotalPaise,
            discountPaise: money.discountPaise,
            platformFeePaise: money.platformFeePaise,
            platformFeeBpsSnapshot: bps,
          });
          expect(parts, `${bps}/${flat}/${unit}x${qty}-${discount}`).not.toBeNull();
          expect(parts!.percentPaise + parts!.perTicketPaise).toBe(money.platformFeePaise);
          expect(parts!.perTicketPaise).toBe(money.platformFeePaise === 0 ? 0 : flat * qty);
        }
      }
    }
  });

  it("refuses to split columns that disagree rather than print a negative part", () => {
    expect(
      splitPlatformFee({ subtotalPaise: 10_000, discountPaise: 0, platformFeePaise: 100, platformFeeBpsSnapshot: 300 })
    ).toBeNull();
  });

  it("a zero fee splits to zeros (every UPI_VPA and connected order)", () => {
    expect(
      splitPlatformFee({ subtotalPaise: 200_000, discountPaise: 0, platformFeePaise: 0, platformFeeBpsSnapshot: 0 })
    ).toEqual({ percentPaise: 0, perTicketPaise: 0 });
  });
});
