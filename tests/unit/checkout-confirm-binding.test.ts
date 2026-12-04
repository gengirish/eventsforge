import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `POST /api/checkout/confirm` must bind a presented payment to THIS order.
 *
 * Found in review on 2026-12-04: the order-id match was skipped whenever `Order.razorpayOrderId`
 * was NULL — which is every `UPI_VPA` order — and `markOrderPaid()` was called without an amount.
 * So a genuine ₹1 platform payment on an attacker's own event, with its genuine signature,
 * confirmed somebody else's ₹5,000 direct-UPI order, and could be replayed onto any number of
 * them (`Order.razorpayPaymentId` is not unique). The fetch fallback also accepted a captured
 * payment carrying no order id at all.
 *
 * Each test below asserts the ABSENCE of a mint (`markOrderPaid` never called) rather than a
 * status alone, because a refusal that still minted would be the same bug wearing a 409.
 */

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  markOrderPaid: vi.fn(),
  verifySig: vi.fn(),
  isConfigured: vi.fn(),
  fetchPayment: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: { findUnique: mocks.findUnique },
    ticket: { count: vi.fn(async () => 0), findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/rate-limit", () => ({
  getClientIp: () => "203.0.113.9",
  rateLimitAsync: async () => true,
}));
vi.mock("@/lib/checkout", () => ({ markOrderPaid: mocks.markOrderPaid }));
vi.mock("@/lib/razorpay", () => ({
  verifyPaymentSignatureFromEnv: mocks.verifySig,
  isRazorpayConfigured: mocks.isConfigured,
  fetchRazorpayPayment: mocks.fetchPayment,
}));

const { POST } = await import("@/app/api/checkout/confirm/route");

function call(body: Record<string, unknown>) {
  const req = new Request("http://localhost/api/checkout/confirm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  // The handler only uses the Request surface.
  return POST(req as never);
}

const ORDER_ID = "cmorder00000000000000001";
const presented = {
  orderId: ORDER_ID,
  razorpay_order_id: "order_CHEAP",
  razorpay_payment_id: "pay_CHEAP",
  razorpay_signature: "a".repeat(64),
};

function order(over: Record<string, unknown>) {
  return {
    id: ORDER_ID,
    status: "PENDING",
    totalPaise: 500_000,
    razorpayOrderId: null,
    paymentModeSnapshot: "GATEWAY",
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.markOrderPaid.mockResolvedValue({ ok: true, alreadyPaid: false, tickets: [], delivered: false });
});

describe("confirm binds the payment to the order", () => {
  it("refuses a direct-UPI order presented with a genuinely signed platform payment", async () => {
    mocks.findUnique.mockResolvedValue(order({ paymentModeSnapshot: "UPI_VPA" }));
    mocks.verifySig.mockReturnValue(true); // the attacker's own ₹1 payment, really signed

    const res = await call(presented);

    expect(res.status).toBe(409);
    expect(mocks.markOrderPaid).not.toHaveBeenCalled();
  });

  it("refuses a gateway order that never had a Razorpay order attached", async () => {
    mocks.findUnique.mockResolvedValue(order({ razorpayOrderId: null }));
    mocks.verifySig.mockReturnValue(true);

    const res = await call(presented);

    expect(res.status).toBe(409);
    expect(mocks.markOrderPaid).not.toHaveBeenCalled();
  });

  it("refuses a payment for a different Razorpay order", async () => {
    mocks.findUnique.mockResolvedValue(order({ razorpayOrderId: "order_REAL" }));
    mocks.verifySig.mockReturnValue(true);

    const res = await call(presented);

    expect(res.status).toBe(409);
    expect(mocks.markOrderPaid).not.toHaveBeenCalled();
  });

  it("refuses a captured payment that carries no order id on the fetch path", async () => {
    mocks.findUnique.mockResolvedValue(order({ razorpayOrderId: "order_CHEAP" }));
    mocks.verifySig.mockReturnValue(false);
    mocks.isConfigured.mockReturnValue(true);
    mocks.fetchPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_CHEAP", status: "captured", orderId: null, amountPaise: 100 },
    });

    const res = await call(presented);

    expect(res.status).toBe(400);
    expect(mocks.markOrderPaid).not.toHaveBeenCalled();
  });

  it("passes the gateway-reported amount on the fetch path, so AMOUNT_MISMATCH can fire", async () => {
    mocks.findUnique.mockResolvedValue(order({ razorpayOrderId: "order_CHEAP" }));
    mocks.verifySig.mockReturnValue(false);
    mocks.isConfigured.mockReturnValue(true);
    mocks.fetchPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_CHEAP", status: "captured", orderId: "order_CHEAP", amountPaise: 100 },
    });

    await call(presented);

    expect(mocks.markOrderPaid).toHaveBeenCalledTimes(1);
    expect(mocks.markOrderPaid.mock.calls[0][0].payment).toEqual({
      razorpayPaymentId: "pay_CHEAP",
      amountPaise: 100,
    });
  });

  it("still confirms the genuine case: matching order id and a valid signature", async () => {
    mocks.findUnique.mockResolvedValue(order({ razorpayOrderId: "order_CHEAP" }));
    mocks.verifySig.mockReturnValue(true);

    const res = await call(presented);

    expect(res.status).toBe(200);
    expect(mocks.markOrderPaid).toHaveBeenCalledTimes(1);
    expect(mocks.markOrderPaid.mock.calls[0][0]).toMatchObject({ orderId: ORDER_ID, reason: "CLIENT" });
  });

  it("still confirms a free order on any rail without a payment reference", async () => {
    mocks.findUnique.mockResolvedValue(order({ totalPaise: 0, paymentModeSnapshot: "UPI_VPA" }));

    const res = await call({ orderId: ORDER_ID });

    expect(res.status).toBe(200);
    expect(mocks.markOrderPaid.mock.calls[0][0]).toMatchObject({ reason: "FREE" });
  });
});
