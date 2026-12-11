import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { OrderStatus, PaymentMode } from "@prisma/client";
import { OrderMoneyCard, moneyReceived } from "@/components/dashboard/order-money-card";
import type { OrderDetail } from "@/components/dashboard/data";

/**
 * QA D2 (05/12/2026): a PENDING direct-UPI order of ₹2,000 rendered "the full ₹2,000.00 reached
 * your account directly" while the order page said "Not paid". The card branched on the rail
 * before it asked whether any money had arrived. These tests pin the rule that replaced it:
 * **no rail describes money arriving on an order that was never paid**, and a refunded order is
 * still an order that was paid.
 *
 * `.ts` with `createElement`, like markdown.test.ts — vitest only globs `*.test.ts`.
 */

function order(status: OrderStatus, paymentMode: PaymentMode, over: Partial<OrderDetail> = {}) {
  const base: OrderDetail = {
    id: "ord_1",
    reference: "EF-TEST01",
    status,
    buyerName: "Buyer",
    buyerEmail: "buyer@example.test",
    buyerPhone: null,
    subtotalPaise: 200_000,
    discountPaise: 0,
    platformFeePaise: 0,
    gatewayFeePaise: 0,
    platformFeeBpsSnapshot: 0,
    feeBearerSnapshot: "BUYER",
    ticketGstPaise: 0,
    ticketGstBpsSnapshot: 0,
    feeGstPaise: 0,
    feeGstBpsSnapshot: 0,
    totalPaise: 200_000,
    refundedPaise: 0,
    paidAt: null,
    createdAt: "2026-10-21T10:00:00.000Z",
    deliveredAt: null,
    deliveryError: null,
    eventId: "evt_1",
    eventTitle: "Event",
    eventSlug: "event",
    eventTimezone: "Asia/Kolkata",
    tickets: [],
    paymentMode,
    upiUtr: null,
    paymentClaimedAt: null,
    verifiedAt: null,
    verificationNote: null,
    gatewayRefundable: paymentMode === "GATEWAY",
    refundExecutor:
      paymentMode === "UPI_VPA" ? "OFFLINE" : paymentMode === "RAZORPAY_CONNECT" ? "CONNECTED" : "PLATFORM",
    whatsapp: null,
    whatsappOptIn: false,
    whatsappOptInAt: null,
    whatsappMessages: [],
    attribution: null,
  } as OrderDetail;
  return { ...base, ...over };
}

function render(o: OrderDetail): string {
  // Collapse whitespace so assertions do not depend on JSX line breaks.
  return renderToStaticMarkup(createElement(OrderMoneyCard, { order: o })).replace(/\s+/g, " ");
}

const RAILS: PaymentMode[] = ["UPI_VPA", "GATEWAY", "RAZORPAY_CONNECT"];

describe("moneyReceived", () => {
  it("is true exactly for paid and (partly) refunded orders", () => {
    expect(moneyReceived("PAID")).toBe(true);
    expect(moneyReceived("PARTIALLY_REFUNDED")).toBe(true);
    expect(moneyReceived("REFUNDED")).toBe(true);
    expect(moneyReceived("PENDING")).toBe(false);
    expect(moneyReceived("FAILED")).toBe(false);
    expect(moneyReceived("CANCELLED")).toBe(false);
  });
});

describe("OrderMoneyCard — an unpaid order never claims money arrived (QA D2)", () => {
  it("the exact production shape: PENDING direct-UPI ₹2,000 says nothing reached you", () => {
    const html = render(order("PENDING", "UPI_VPA"));
    expect(html).toContain("Not paid yet — nothing has reached you.");
    expect(html).not.toContain("reached your account directly");
    expect(html).toContain("Buyer owes");
  });

  for (const rail of RAILS) {
    for (const status of ["PENDING", "FAILED", "CANCELLED"] as const) {
      it(`${rail} · ${status}: no arrival copy, no net`, () => {
        const html = render(order(status, rail));
        expect(html).toContain("nothing has reached you");
        expect(html).not.toContain("reached your account directly");
        expect(html).not.toContain("Paid directly to your Razorpay account");
        expect(html).not.toContain("Your net");
        expect(html).not.toContain("Buyer paid");
      });
    }
  }

  it("a FAILED or CANCELLED order is an 'Order total', not something the buyer still owes", () => {
    expect(render(order("FAILED", "UPI_VPA"))).toContain("Order total");
    expect(render(order("CANCELLED", "GATEWAY"))).toContain("This order was not paid");
  });
});

describe("OrderMoneyCard — unpaid by status, but not 'nothing reached you' (review finding)", () => {
  it("an escalated payment says money arrived and a refund is queued", () => {
    for (const status of ["PENDING", "FAILED", "CANCELLED"] as const) {
      const html = render(
        order(status, "UPI_VPA", {
          deliveryError:
            "PAYMENT_UNFULFILLABLE: HOLD_EXPIRED at 2026-12-06T00:00:00.000Z via MANUAL. Payment captured, tickets NOT issued — refund queued.",
        })
      );
      expect(html, status).toContain("A payment for this order was received");
      expect(html, status).toContain("A full refund has been queued");
      expect(html, status).not.toContain("nothing has reached you");
    }
  });

  it("an ordinary delivery error does not read as an escalation", () => {
    const html = render(order("PENDING", "UPI_VPA", { deliveryError: "DELIVERY_PENDING" }));
    expect(html).toContain("Not paid yet — nothing has reached you.");
  });

  it("a UPI claim awaiting verification asserts neither payment nor its absence", () => {
    const html = render(
      order("PENDING", "UPI_VPA", { paymentClaimedAt: "2026-10-21T10:05:00.000Z", upiUtr: "123456789012" })
    );
    expect(html).toContain("The buyer says they have paid");
    expect(html).not.toContain("nothing has reached you");
    expect(html).not.toContain("reached your account directly");
  });
});

describe("OrderMoneyCard — paid orders are unchanged", () => {
  it("PAID direct-UPI still reports the full amount reaching the organizer", () => {
    const html = render(order("PAID", "UPI_VPA"));
    expect(html).toContain("reached your account directly");
    expect(html).toContain("₹2,000.00");
    expect(html).toContain("Buyer paid");
  });

  it("PAID connected order still says it was paid to the organizer's Razorpay account", () => {
    expect(render(order("PAID", "RAZORPAY_CONNECT"))).toContain(
      "Paid directly to your Razorpay account"
    );
  });

  it("PAID gateway order shows the net block with the stored components", () => {
    const html = render(
      order("PAID", "GATEWAY", {
        subtotalPaise: 2_500,
        platformFeePaise: 1_550,
        gatewayFeePaise: 95,
        totalPaise: 4_050,
        platformFeeBpsSnapshot: 200,
      })
    );
    expect(html).toContain("Your net");
    // 4050 − 1550 − 95 = 2405, the ST-4C2UH8 figure.
    expect(html).toContain("₹24.05");
  });
});

describe("OrderMoneyCard — a refunded order was still paid (pre-existing bug, fixed with D2)", () => {
  it("a fully REFUNDED gateway order shows its net after the refund, not 'not paid'", () => {
    const html = render(
      order("REFUNDED", "GATEWAY", {
        subtotalPaise: 2_500,
        platformFeePaise: 1_550,
        gatewayFeePaise: 95,
        totalPaise: 4_050,
        refundedPaise: 4_050,
      })
    );
    expect(html).not.toContain("nothing has reached you");
    expect(html).toContain("Refunded");
    expect(html).toContain("Buyer paid");
  });

  it("a PARTIALLY_REFUNDED direct-UPI order reports the arrival and the refund", () => {
    const html = render(order("PARTIALLY_REFUNDED", "UPI_VPA", { refundedPaise: 50_000 }));
    expect(html).toContain("reached your account directly");
    expect(html).toContain("₹500.00 has been refunded");
  });
});

describe("OrderMoneyCard — the platform fee shows its two parts (QA D9)", () => {
  // EF-2DNQ9S / ST-4C2UH8: 5 tickets × ₹5 = ₹25, 200 bps, flat ₹3 per paid ticket, buyer bears.
  const gatewayOrder = () =>
    order("PAID", "GATEWAY", {
      subtotalPaise: 2_500,
      platformFeePaise: 1_550,
      gatewayFeePaise: 95,
      totalPaise: 4_050,
      platformFeeBpsSnapshot: 200,
    });

  it("before: the whole ₹15.50 sat beside '2.00%'; after: ₹0.50 at 2% plus ₹15.00 per-ticket", () => {
    const html = render(gatewayOrder());
    expect(html).toMatch(/Platform fee \(2\.00%\).*?\+₹0\.50/);
    expect(html).toMatch(/Per-ticket fee.*?\+₹15\.00/);
    expect(html).not.toMatch(/Platform fee \(2\.00%\)<\/dt><dd[^>]*>\+₹15\.50/);
  });

  it("changes no number: the buyer total and the organizer net are what they were", () => {
    const html = render(gatewayOrder());
    expect(html).toContain("₹40.50");
    expect(html).toContain("₹24.05");
  });

  it("a fee with no per-ticket part stays one line", () => {
    const html = render(
      order("PAID", "GATEWAY", {
        subtotalPaise: 10_000,
        platformFeePaise: 300,
        totalPaise: 10_300,
        platformFeeBpsSnapshot: 300,
      })
    );
    expect(html).toContain("Platform fee (3.00%)");
    expect(html).not.toContain("Per-ticket fee");
  });
});
