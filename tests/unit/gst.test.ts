import { describe, expect, it } from "vitest";
import { computeOrderMoney, organizerNetPaise, splitPlatformFee, type CartLine, type FeeSettings } from "@/lib/checkout";
import { gstPercentText, resolveGstRates } from "@/lib/gst-rules";
import { gstSetSchema } from "@/lib/validations";

/**
 * GST, added on top (owner's decision, 2026-12-09). Two taxes with two owners:
 *
 *   ticket GST  on (subtotal − discount), every rail, always the buyer's, paid out to the organizer
 *   fee GST     on the platform fee, follows the fee bearer, IntelliForge's
 *
 * Each case below pins one of those rules against the pure function, so a later "simplification"
 * that merges the two, or gates ticket GST on the rail, fails here rather than on a real invoice.
 */

const line = (over: Partial<CartLine> = {}): CartLine => ({
  ticketTypeId: "t",
  quantity: 1,
  unitPricePaise: 100_000, // ₹1,000
  tierNameSnapshot: "GA",
  ...over,
});

const GATEWAY_18: FeeSettings = {
  platformFeeBps: 300, // 3%
  platformFeeFlatPaise: 300, // ₹3 per paid ticket
  feeBearer: "BUYER",
  paymentMode: "GATEWAY",
  ticketGstBps: 1800,
  feeGstBps: 1800,
};

describe("computeOrderMoney — GST", () => {
  it("adds ticket GST and fee GST on top under BUYER bearing", () => {
    const m = computeOrderMoney([line()], GATEWAY_18);
    // fee = 3% of 1,000 + ₹3 = ₹33; fee GST = 18% of 33 = 5.94; ticket GST = 18% of 1,000 = 180
    expect(m.platformFeePaise).toBe(3_300);
    expect(m.feeGstPaise).toBe(594);
    expect(m.ticketGstPaise).toBe(18_000);
    expect(m.totalPaise).toBe(100_000 + 18_000 + 3_300 + 594);
    expect(m.ticketGstBpsSnapshot).toBe(1800);
    expect(m.feeGstBpsSnapshot).toBe(1800);
  });

  it("under ORGANIZER bearing keeps ticket GST on the buyer and moves fee GST off them", () => {
    const m = computeOrderMoney([line()], { ...GATEWAY_18, feeBearer: "ORGANIZER" });
    expect(m.totalPaise).toBe(100_000 + 18_000);
    // Still recorded, so settlement deducts it from the organizer with the fee.
    expect(m.feeGstPaise).toBe(594);
  });

  it("charges ticket GST on every rail, and fee GST only where there is a fee", () => {
    for (const paymentMode of ["UPI_VPA", "RAZORPAY_CONNECT"] as const) {
      const m = computeOrderMoney([line()], { ...GATEWAY_18, paymentMode });
      expect(m.platformFeePaise).toBe(0);
      expect(m.feeGstPaise).toBe(0);
      expect(m.feeGstBpsSnapshot).toBe(0); // nothing charged → snapshot 0, like platformFeeBpsSnapshot
      expect(m.ticketGstPaise).toBe(18_000);
      expect(m.totalPaise).toBe(118_000);
    }
  });

  it("taxes the discounted value, not the gross", () => {
    const m = computeOrderMoney([line()], GATEWAY_18, 50_000);
    expect(m.ticketGstPaise).toBe(9_000); // 18% of 500
  });

  it("keeps a 100% promo at ₹0, so it still skips the gateway", () => {
    const m = computeOrderMoney([line()], GATEWAY_18, 100_000);
    expect(m.totalPaise).toBe(0);
    expect(m.ticketGstPaise).toBe(0);
    expect(m.feeGstPaise).toBe(0);
    expect(m.ticketGstBpsSnapshot).toBe(0);
  });

  it("charges nothing on a free tier", () => {
    const m = computeOrderMoney([line({ unitPricePaise: 0, quantity: 3 })], GATEWAY_18);
    expect(m.totalPaise).toBe(0);
  });

  it("rounds each GST half up, in paise", () => {
    // ₹0.25 ticket at 18% = 4.5 paise → 5 (half up); a 1-paise fee at 40% = 0.4 → 0
    const m = computeOrderMoney(
      [line({ unitPricePaise: 25 })],
      { ...GATEWAY_18, platformFeeBps: 0, platformFeeFlatPaise: 1, feeGstBps: 4000 }
    );
    expect(m.ticketGstPaise).toBe(5);
    expect(m.feeGstPaise).toBe(0); // 40% of 1 paise = 0.4 → 0
  });

  it("is unchanged from the pre-GST arithmetic at 0 / 0", () => {
    const withGst = computeOrderMoney([line({ quantity: 2 })], { ...GATEWAY_18, ticketGstBps: 0, feeGstBps: 0 });
    expect(withGst.totalPaise).toBe(200_000 + 6_000 + 600);
    expect(withGst.ticketGstPaise + withGst.feeGstPaise).toBe(0);
  });

  it("throws on a corrupt GST rate, on every rail", () => {
    expect(() => computeOrderMoney([line()], { ...GATEWAY_18, ticketGstBps: -1 })).toThrow();
    expect(() => computeOrderMoney([line()], { ...GATEWAY_18, paymentMode: "UPI_VPA", feeGstBps: 1.5 })).toThrow();
  });

  it("leaves splitPlatformFee's two parts summing to the fee, GST excluded", () => {
    const m = computeOrderMoney([line({ quantity: 5, unitPricePaise: 500 })], GATEWAY_18);
    const parts = splitPlatformFee({ ...m, platformFeeBpsSnapshot: m.platformFeeBpsSnapshot });
    expect(parts && parts.percentPaise + parts.perTicketPaise).toBe(m.platformFeePaise);
  });
});

describe("organizerNetPaise — GST", () => {
  it("deducts fee GST with the fee and pays ticket GST out to the organizer", () => {
    const m = computeOrderMoney([line()], GATEWAY_18);
    const net = organizerNetPaise({ ...m, gatewayFeePaise: 2_360 });
    // What the buyer paid, less IntelliForge's fee + its GST, less Razorpay: tickets + ticket GST remain.
    expect(net).toBe(100_000 + 18_000 - 2_360);
  });

  it("charges the organizer the fee GST under ORGANIZER bearing", () => {
    const m = computeOrderMoney([line()], { ...GATEWAY_18, feeBearer: "ORGANIZER" });
    expect(organizerNetPaise({ ...m, gatewayFeePaise: 0 })).toBe(118_000 - 3_300 - 594);
  });
});

describe("resolveGstRates", () => {
  const platform = { ticketGstBps: 1800, feeGstBps: 1800 };

  it("inherits each rate independently", () => {
    expect(resolveGstRates({ ticketGstBps: null, feeGstBps: null }, platform)).toEqual({
      ...platform,
      ticketSource: "PLATFORM",
      feeSource: "PLATFORM",
    });
    // Not GST-registered: tickets 0, fee GST still the platform's.
    expect(resolveGstRates({ ticketGstBps: 0, feeGstBps: null }, platform)).toEqual({
      ticketGstBps: 0,
      feeGstBps: 1800,
      ticketSource: "ORG",
      feeSource: "PLATFORM",
    });
  });

  it("treats an override of 0 as an override, not as unset", () => {
    expect(resolveGstRates({ ticketGstBps: 0, feeGstBps: 0 }, platform).ticketSource).toBe("ORG");
  });
});

describe("gstPercentText", () => {
  it("prints a rate the way a receipt does", () => {
    expect(gstPercentText(1800)).toBe("18%");
    expect(gstPercentText(1250)).toBe("12.5%");
    expect(gstPercentText(25)).toBe("0.25%");
    expect(gstPercentText(0)).toBe("0%");
  });
});

describe("gstSetSchema", () => {
  it("accepts the platform shape and refuses a rate over 40%", () => {
    expect(gstSetSchema.safeParse({ scope: "PLATFORM", ticketGstBps: 1800, feeGstBps: 1800 }).success).toBe(true);
    expect(gstSetSchema.safeParse({ scope: "PLATFORM", ticketGstBps: 4001, feeGstBps: 1800 }).success).toBe(false);
  });

  it("takes an org patch: a number overrides, null inherits, at least one key", () => {
    expect(gstSetSchema.safeParse({ scope: "ORG", orgSlug: "x", ticketGstBps: 0 }).success).toBe(true);
    expect(gstSetSchema.safeParse({ scope: "ORG", orgSlug: "x", feeGstBps: null }).success).toBe(true);
    expect(gstSetSchema.safeParse({ scope: "ORG", orgSlug: "x" }).success).toBe(false);
    expect(gstSetSchema.safeParse({ scope: "ORG", orgSlug: "x", orgId: "y", ticketGstBps: 0 }).success).toBe(false);
  });
});
