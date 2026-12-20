import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describePayment, splitRefunds } from "@/lib/receipts";

/**
 * The payment receipt: who may have one, what it may say, and that minting its link is safe to race.
 * The database half needs a throwaway Postgres and skips without one, per the house convention.
 */

const hasDatabase = Boolean(process.env.DATABASE_URL);

describe("describePayment", () => {
  const base = {
    paymentModeSnapshot: "GATEWAY",
    paymentMethod: "card",
    razorpayPaymentId: "pay_ABC123",
    upiUtr: null,
  } as const;

  it("names the method and the Razorpay id on a gateway payment", () => {
    expect(describePayment(base)).toEqual({
      method: "Card, through Razorpay",
      reference: { label: "Razorpay payment ID", value: "pay_ABC123" },
    });
  });

  it("falls back to the gateway's name for a method it does not know", () => {
    expect(describePayment({ ...base, paymentMethod: null }).method).toBe("Razorpay");
    expect(describePayment({ ...base, paymentMethod: "brand_new" }).method).toBe("Razorpay");
  });

  it("never prints a synthesized manual_ id as a payment reference", () => {
    const manual = { ...base, razorpayPaymentId: "manual_xyz", paymentMethod: "offline" };
    expect(describePayment(manual)).toEqual({ method: "Recorded by the organizer", reference: null });
    expect(
      JSON.stringify(
        describePayment({ ...manual, paymentModeSnapshot: "UPI_VPA", upiUtr: "412345678901" })
      )
    ).not.toContain("manual_");
  });

  it("shows the buyer's own UTR on a direct-UPI payment", () => {
    expect(
      describePayment({
        paymentModeSnapshot: "UPI_VPA",
        paymentMethod: "upi",
        razorpayPaymentId: "manual_xyz",
        upiUtr: "412345678901",
      }).reference
    ).toEqual({ label: "UPI reference (UTR)", value: "412345678901" });
  });
});

describe("splitRefunds", () => {
  const at = new Date();

  it("does not call a queued refund sent", () => {
    expect(splitRefunds(500, [{ amountPaise: 500, status: "PENDING", payoutMarkedAt: null }])).toEqual({
      sentPaise: 0,
      pendingPaise: 500,
    });
  });

  it("counts a processed refund, and an offline one the organizer recorded paying", () => {
    expect(
      splitRefunds(900, [
        { amountPaise: 300, status: "PROCESSED", payoutMarkedAt: null },
        { amountPaise: 400, status: "FAILED", payoutMarkedAt: at },
        { amountPaise: 200, status: "FAILED", payoutMarkedAt: null },
      ])
    ).toEqual({ sentPaise: 700, pendingPaise: 200 });
  });
});

describe.skipIf(!hasDatabase)("receipt links (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let receipts: typeof import("@/lib/receipts");
  let orgId: string;
  let eventId: string;
  let n = 0;
  const TAG = `receipt-${Date.now()}`;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    receipts = await import("@/lib/receipts");
    orgId = (await prisma.organization.create({ data: { name: TAG, slug: TAG }, select: { id: true } })).id;
    eventId = (
      await prisma.event.create({
        data: {
          orgId,
          title: `${TAG} event`,
          slug: `${TAG}-event`,
          status: "PUBLISHED",
          paymentMode: "GATEWAY",
          startsAt: new Date(Date.now() + 86_400_000),
          endsAt: new Date(Date.now() + 90_000_000),
        },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { slug: TAG } });
  });

  async function order(data: Partial<import("@prisma/client").Prisma.OrderUncheckedCreateInput> = {}) {
    const row = await prisma.order.create({
      data: {
        orgId,
        eventId,
        reference: `${TAG}-${++n}`,
        status: "PAID",
        buyerName: "Asha Menon",
        buyerEmail: "asha@example.com",
        subtotalPaise: 10_000,
        totalPaise: 10_000,
        paymentModeSnapshot: "GATEWAY",
        razorpayPaymentId: `pay_${TAG}${n}`,
        paidAt: new Date(),
        ...data,
      },
      select: { id: true },
    });
    return row.id;
  }

  it("gives every concurrent send the same token", async () => {
    const id = await order();
    const tokens = await Promise.all(Array.from({ length: 8 }, () => receipts.ensureReceiptToken(id)));
    expect(tokens[0]).toMatch(/^[\w-]{43}$/);
    expect(new Set(tokens).size).toBe(1);
    expect(await receipts.ensureReceiptToken(id)).toBe(tokens[0]);
  });

  it("issues nothing for a free or an unpaid order", async () => {
    expect(await receipts.ensureReceiptToken(await order({ subtotalPaise: 0, totalPaise: 0 }))).toBeNull();
    expect(await receipts.ensureReceiptToken(await order({ status: "PENDING", paidAt: null }))).toBeNull();
    expect(await receipts.ensureReceiptToken("no-such-order")).toBeNull();
  });

  it("does not render an unpaid order even if it somehow has a token", async () => {
    const receiptToken = `${TAG}-forged-token`;
    await order({ status: "PENDING", paidAt: null, receiptToken });
    expect(await receipts.loadReceipt(receiptToken)).toBeNull();
  });

  it("lists lines that add up to the total when the buyer bears the fee", async () => {
    const token = await receipts.ensureReceiptToken(
      await order({
        subtotalPaise: 10_000,
        discountPaise: 1_000,
        platformFeePaise: 570,
        feeGstPaise: 103,
        feeGstBpsSnapshot: 1800,
        ticketGstPaise: 1_620,
        ticketGstBpsSnapshot: 1800,
        totalPaise: 11_293,
        feeBearerSnapshot: "BUYER",
      })
    );
    const r = (await receipts.loadReceipt(token!))!;
    expect(
      r.subtotalPaise - r.discountPaise + r.bookingFeePaise + r.bookingFeeGstPaise + r.ticketGstPaise
    ).toBe(r.totalPaise);
  });

  it("leaves out a fee the organizer bore, and still adds up", async () => {
    const token = await receipts.ensureReceiptToken(
      await order({
        platformFeePaise: 600,
        feeGstPaise: 108,
        ticketGstPaise: 1_800,
        totalPaise: 11_800,
        feeBearerSnapshot: "ORGANIZER",
      })
    );
    const r = (await receipts.loadReceipt(token!))!;
    expect(r.bookingFeePaise).toBe(0);
    expect(r.bookingFeeGstPaise).toBe(0);
    expect(r.subtotalPaise + r.ticketGstPaise).toBe(r.totalPaise);
  });

  it("keeps the buyer's contact details out of what the page receives", async () => {
    const token = await receipts.ensureReceiptToken(await order({ buyerPhone: "+919999900000" }));
    const json = JSON.stringify(await receipts.loadReceipt(token!));
    expect(json).not.toContain("asha@example.com");
    expect(json).not.toContain("+919999900000");
  });
});
