import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, expect, it } from "vitest";

/**
 * Settlement — PLAN-SETTLEMENT.md T4, against a real Postgres.
 *
 * No `DATABASE_URL` → the whole suite skips, per the house convention. Run it against a throwaway
 * cluster — never `.env.local`, which points at production:
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/settlements.test.ts
 *
 * ------------------------------------------------------------------------------------------
 * Why none of this can be a pure test
 * ------------------------------------------------------------------------------------------
 *
 * Every property below is about **which rows a conditional UPDATE claims** — an order inside the
 * hold window versus past it, a refund against this batch's orders versus an earlier batch's, a
 * UPI order versus a gateway one. A mocked client returns whatever the fixture handed it and
 * asserts that the mock behaves. That is the exact failure CLAUDE.md records for the
 * truncated-HMAC bug, and for `upi-hold-ttl.test.ts`: the arithmetic was never wrong, the
 * *selection* was.
 *
 * The arithmetic half (`computeSettlementTotals`) is pure and tested without a database, because
 * it genuinely is pure.
 *
 * ------------------------------------------------------------------------------------------
 * The rule that outranks the rest
 * ------------------------------------------------------------------------------------------
 *
 * **No refund may be counted twice, and none may be silently swallowed.** Every rupee that leaves
 * a buyer must land in exactly one batch's `refundedPaise`, once. The carry-forward tests assert a
 * *whole sequence* of batches rather than one, because the double-count this design exists to
 * prevent first appears on the SECOND batch — a single-batch assertion passes throughout.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `stl-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let settlements: typeof import("@/lib/settlements");
let orgId: string;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let referenceCounter = 0;
function uniqueRef(): string {
  referenceCounter += 1;
  return `EF-${TAG.slice(-5).toUpperCase()}-${referenceCounter.toString(36).toUpperCase()}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure arithmetic — no database needed
// ─────────────────────────────────────────────────────────────────────────────

describe("computeSettlementTotals", () => {
  // Imported once, with a generous timeout, rather than per test. `@/lib/settlements` pulls in
  // the Prisma client, and paying that transform cost inside each `it` blows vitest's 5s default
  // whenever the whole suite runs in parallel — a failure that looks like a broken assertion and
  // is really just a cold import.
  let computeSettlementTotals: typeof import("@/lib/settlements").computeSettlementTotals;

  beforeAll(async () => {
    ({ computeSettlementTotals } = await import("@/lib/settlements"));
  }, 60_000);

  it("makes the five columns add up to the net", () => {
    const totals = computeSettlementTotals(
      [
        {
          id: "a",
          totalPaise: 100_000,
          platformFeePaise: 3_000,
          feeGstPaise: 0,
          gatewayFeePaise: 2_000,
          refundedPaise: 0,
        },
        {
          id: "b",
          totalPaise: 50_000,
          platformFeePaise: 1_500,
          feeGstPaise: 0,
          gatewayFeePaise: 1_000,
          refundedPaise: 10_000,
        },
      ],
      []
    );

    expect(totals.grossPaise).toBe(150_000);
    expect(totals.platformFeePaise).toBe(4_500);
    expect(totals.gatewayFeePaise).toBe(3_000);
    expect(totals.refundedPaise).toBe(10_000);
    // The identity the billing screen depends on.
    expect(totals.netPaise).toBe(
      totals.grossPaise - totals.platformFeePaise - totals.gatewayFeePaise - totals.refundedPaise
    );
    expect(totals.netPaise).toBe(132_500);
  });

  it("deducts GST on the fee beside the fee, and pays ticket GST out inside gross", () => {
    // ₹1,000 tickets + ₹180 ticket GST (organizer's) + ₹30 fee + ₹5.40 fee GST (IntelliForge's),
    // BUYER bearing: the buyer paid 1,215.40.
    const totals = computeSettlementTotals(
      [{ id: "g", totalPaise: 121_540, platformFeePaise: 3_000, feeGstPaise: 540, gatewayFeePaise: 2_000, refundedPaise: 0 }],
      []
    );
    expect(totals.feeGstPaise).toBe(540);
    expect(totals.netPaise).toBe(
      totals.grossPaise - totals.platformFeePaise - totals.feeGstPaise - totals.gatewayFeePaise - totals.refundedPaise
    );
    // The organizer receives their tickets AND the GST collected on them, less Razorpay's cut.
    expect(totals.netPaise).toBe(100_000 + 18_000 - 2_000);
  });

  it("goes negative when carried-forward refunds exceed new sales", () => {
    // No new orders at all, one large refund carried forward from an earlier batch. The organizer
    // owes money back, and reporting 0 here would report a debt as settled.
    const totals = computeSettlementTotals([], [{ amountPaise: 40_000, feePortionPaise: 1_200 }]);

    expect(totals.refundedPaise).toBe(40_000);
    expect(totals.netPaise).toBe(-40_000);
  });

  it("does not subtract feePortionPaise on top of the refund it is part of", () => {
    // feePortionPaise is a COMPONENT OF amountPaise. Subtracting it separately is the
    // double-count the header warns about; the net must move by amountPaise and no more.
    const withFee = computeSettlementTotals([], [{ amountPaise: 10_000, feePortionPaise: 3_000 }]);
    const withoutFee = computeSettlementTotals([], [{ amountPaise: 10_000, feePortionPaise: 0 }]);

    expect(withFee.netPaise).toBe(withoutFee.netPaise);
    expect(withFee.netPaise).toBe(-10_000);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Everything that depends on which rows a statement claims
// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RAW_DATABASE_URL)("settlements (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    ({ prisma } = await import("@/lib/prisma"));
    settlements = await import("@/lib/settlements");

    // Neon suspends idle compute; the first statement of a run can take ~25s or fail outright.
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
  }, 60_000);

  afterAll(async () => {
    // One delete; every fixture row hangs off the org by an ON DELETE CASCADE FK.
    //
    // This also silently asserts the NO ACTION choice on `Settlement.eventId`: under RESTRICT
    // this line would throw a foreign key error for every suite that cut a batch, because the
    // org cascade reaches the event while its settlement still points at it.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  async function makeEvent(): Promise<string> {
    const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
    const now = Date.now();
    const event = await prisma.event.create({
      data: {
        orgId,
        slug,
        title: `Settlement fixture ${slug}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(now - 30 * DAY),
        endsAt: new Date(now - 29 * DAY),
        paymentMode: "GATEWAY",
      },
      select: { id: true },
    });
    return event.id;
  }

  type OrderShape = {
    eventId: string;
    totalPaise?: number;
    platformFeePaise?: number;
    gatewayFeePaise?: number;
    /** Hours ago the order was paid. Default 96 — comfortably past SETTLEMENT_HOLD_HOURS. */
    paidHoursAgo?: number;
    paymentMode?: "GATEWAY" | "UPI_VPA" | "RAZORPAY_CONNECT";
    status?: "PAID" | "PENDING";
    /** `RAZORPAY_CONNECT` only: the host account and its order, written together (CHECK). */
    razorpayAccountId?: string | null;
    razorpayOrderId?: string | null;
    /**
     * Stated explicitly on every fixture. The column default is UPI_VPA and `seedEvent`'s history
     * (CLAUDE.md) is that a product default silently rerouting a test into a neighbouring branch
     * is invisible in a green run — here it would make every batch claim zero orders and pass.
     */
    razorpayPaymentId?: string | null;
  };

  async function makeOrder(shape: OrderShape): Promise<string> {
    const total = shape.totalPaise ?? 100_000;
    const order = await prisma.order.create({
      data: {
        orgId,
        eventId: shape.eventId,
        reference: uniqueRef(),
        status: shape.status ?? "PAID",
        buyerName: "Settlement Buyer",
        buyerEmail: `${TAG}-${Math.random().toString(36).slice(2, 8)}@example.test`,
        subtotalPaise: total,
        discountPaise: 0,
        platformFeePaise: shape.platformFeePaise ?? 3_000,
        gatewayFeePaise: shape.gatewayFeePaise ?? 2_000,
        totalPaise: total,
        feeBearerSnapshot: "BUYER",
        platformFeeBpsSnapshot: 300,
        paymentModeSnapshot: shape.paymentMode ?? "GATEWAY",
        razorpayPaymentId:
          shape.razorpayPaymentId === undefined
            ? `pay_${Math.random().toString(36).slice(2, 12)}`
            : shape.razorpayPaymentId,
        razorpayAccountId: shape.razorpayAccountId ?? null,
        razorpayOrderId: shape.razorpayOrderId ?? null,
        paidAt:
          (shape.status ?? "PAID") === "PAID"
            ? new Date(Date.now() - (shape.paidHoursAgo ?? 96) * HOUR)
            : null,
      },
      select: { id: true },
    });
    return order.id;
  }

  /** A PROCESSED refund, with `Order.refundedPaise` bumped as `voidAndQueueRefund()` would. */
  async function makeRefund(
    orderId: string,
    amountPaise: number,
    opts: { feePortionPaise?: number; status?: "PROCESSED" | "PENDING" } = {}
  ): Promise<string> {
    const refund = await prisma.refund.create({
      data: {
        orgId,
        orderId,
        amountPaise,
        feePortionPaise: opts.feePortionPaise ?? 0,
        status: opts.status ?? "PROCESSED",
        processedAt: (opts.status ?? "PROCESSED") === "PROCESSED" ? new Date() : null,
      },
      select: { id: true },
    });
    await prisma.order.update({
      where: { id: orderId },
      data: { refundedPaise: { increment: amountPaise } },
    });
    return refund.id;
  }

  // ───────────────────────────────────────────────────────────────────────────

  it("claims an event's paid gateway orders and freezes the net", async () => {
    const eventId = await makeEvent();
    await makeOrder({ eventId });
    await makeOrder({ eventId });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.orderCount).toBe(2);
    expect(result.settlement.grossPaise).toBe(200_000);
    expect(result.settlement.platformFeePaise).toBe(6_000);
    expect(result.settlement.gatewayFeePaise).toBe(4_000);
    expect(result.settlement.netPaise).toBe(190_000);
    expect(result.settlement.status).toBe("PENDING");
    expect(result.settlement.reference).toMatch(/^ST-[023-9A-HJ-NP-Z]{6}$/);
  });

  it("refuses a second cut when there is nothing left", async () => {
    const eventId = await makeEvent();
    await makeOrder({ eventId });

    const first = await settlements.cutSettlement(eventId);
    expect(first.ok).toBe(true);

    const second = await settlements.cutSettlement(eventId);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe("NOTHING_TO_SETTLE");

    // And it left no empty row behind — an organizer's billing screen shows periods money moved
    // in, not every time somebody ran the sweep.
    const rows = await prisma.settlement.findMany({ where: { eventId } });
    expect(rows).toHaveLength(1);
  });

  it("never claims a UPI_VPA order, whatever the org fee config says", async () => {
    const eventId = await makeEvent();
    const upi = await makeOrder({
      eventId,
      paymentMode: "UPI_VPA",
      razorpayPaymentId: null,
      platformFeePaise: 0,
      gatewayFeePaise: 0,
    });
    await makeOrder({ eventId });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.orderCount).toBe(1);
    expect(result.settlement.grossPaise).toBe(100_000);

    // Assert the ABSENCE of work on the UPI row, not just the count — a batch that reported 1 and
    // also stamped the UPI order would pass a count-only assertion.
    const untouched = await prisma.order.findUniqueOrThrow({
      where: { id: upi },
      select: { settlementId: true },
    });
    expect(untouched.settlementId).toBeNull();
  });

  it("never claims a RAZORPAY_CONNECT order: that money is already in the host's own account", async () => {
    // PLAN-RAZORPAY-CONNECT.md D2: no change to settlements.ts, because the claim already says
    // `"paymentModeSnapshot" = 'GATEWAY'` in SQL. This proves it on a mixed event. A connected
    // order in a batch would pay the host money they already hold.
    const eventId = await makeEvent();
    const suffix = Math.random().toString(36).slice(2, 10);
    const connectedIds = [
      await makeOrder({
        eventId,
        paymentMode: "RAZORPAY_CONNECT",
        razorpayAccountId: `acc_Stl${suffix}`,
        razorpayOrderId: `order_StlA${suffix}`,
        // Fee zeroed on this rail; a real `pay_` id and a reported gateway fee, so nothing but
        // the rail can be what excludes it.
        platformFeePaise: 0,
        gatewayFeePaise: 1_180,
      }),
      await makeOrder({
        eventId,
        paymentMode: "RAZORPAY_CONNECT",
        razorpayAccountId: `acc_Stl${suffix}`,
        razorpayOrderId: `order_StlB${suffix}`,
        platformFeePaise: 0,
        gatewayFeePaise: 1_180,
      }),
    ];
    await makeOrder({ eventId });
    await makeOrder({ eventId, totalPaise: 50_000, platformFeePaise: 1_500, gatewayFeePaise: 1_000 });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.orderCount).toBe(2);
    expect(result.settlement.grossPaise).toBe(150_000);
    expect(result.settlement.platformFeePaise).toBe(4_500);
    expect(result.settlement.gatewayFeePaise).toBe(3_000);

    // The absence of work on the connected rows, not just the count.
    const untouched = await prisma.order.findMany({
      where: { id: { in: connectedIds } },
      select: { settlementId: true },
    });
    expect(untouched.map((o) => o.settlementId)).toEqual([null, null]);

    // And a second cut finds nothing: the connected orders are not merely deferred.
    const second = await settlements.cutSettlement(eventId);
    expect(second.ok ? null : second.reason).toBe("NOTHING_TO_SETTLE");
  });

  it("excludes an order still inside the hold window", async () => {
    const eventId = await makeEvent();
    await makeOrder({ eventId, paidHoursAgo: 1 });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("NOTHING_TO_SETTLE");
  });

  it("excludes a Razorpay capture whose gateway fee has not been reported", async () => {
    const eventId = await makeEvent();
    // `pay_…` with a zero fee: Razorpay reports its cut on capture, and settling now would
    // overstate the net by whatever it eventually takes.
    const unreported = await makeOrder({ eventId, gatewayFeePaise: 0 });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(false);

    const untouched = await prisma.order.findUniqueOrThrow({
      where: { id: unreported },
      select: { settlementId: true },
    });
    expect(untouched.settlementId).toBeNull();
  });

  it("still claims a free order and a manually-settled one, which carry no gateway fee legitimately", async () => {
    const eventId = await makeEvent();
    // A ₹0 order that skipped Razorpay entirely, and a manual settlement. A blanket
    // `gatewayFeePaise > 0` would exclude both for ever, and silently.
    await makeOrder({ eventId, totalPaise: 0, platformFeePaise: 0, gatewayFeePaise: 0, razorpayPaymentId: null });
    await makeOrder({
      eventId,
      gatewayFeePaise: 0,
      razorpayPaymentId: `manual_${Math.random().toString(36).slice(2, 10)}`,
    });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.orderCount).toBe(2);
  });

  it("excludes an order carrying a PENDING refund", async () => {
    const eventId = await makeEvent();
    const pending = await makeOrder({ eventId });
    await makeRefund(pending, 10_000, { status: "PENDING" });
    await makeOrder({ eventId });

    const result = await settlements.cutSettlement(eventId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.orderCount).toBe(1);

    const untouched = await prisma.order.findUniqueOrThrow({
      where: { id: pending },
      select: { settlementId: true },
    });
    expect(untouched.settlementId).toBeNull();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The carry-forward. This is the test that would have to fail if somebody
  // "tidied" the statement order in cutSettlement().
  // ───────────────────────────────────────────────────────────────────────────

  it("debits a post-settlement refund exactly once, across three batches", async () => {
    const eventId = await makeEvent();
    const orderId = await makeOrder({ eventId });

    // Batch 1: pays out the full net.
    const first = await settlements.cutSettlement(eventId);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.settlement.netPaise).toBe(95_000);
    expect(first.adjustmentCount).toBe(0);

    await settlements.markSettlementsPaid([first.settlement.id], { utrReference: "UTR-1" });

    // The buyer is refunded AFTER the organizer was paid.
    await makeRefund(orderId, 30_000, { feePortionPaise: 3_000 });

    // Batch 2: carries the debit forward.
    const second = await settlements.cutSettlement(eventId);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.adjustmentCount).toBe(1);
    expect(second.orderCount).toBe(0);
    expect(second.settlement.refundedPaise).toBe(30_000);
    expect(second.settlement.netPaise).toBe(-30_000);

    // Batch 1 is FROZEN — the whole of D3. Its net still describes the transfer that happened.
    const frozen = await prisma.settlement.findUniqueOrThrow({
      where: { id: first.settlement.id },
      select: { netPaise: true, utrReference: true },
    });
    expect(frozen.netPaise).toBe(95_000);
    expect(frozen.utrReference).toBe("UTR-1");

    // Batch 3: the debit must NOT appear again.
    const third = await settlements.cutSettlement(eventId);
    expect(third.ok).toBe(false);
    if (third.ok) return;
    expect(third.reason).toBe("NOTHING_TO_SETTLE");
  });

  it("does not debit a refund that was already inside its own batch's net", async () => {
    const eventId = await makeEvent();
    const orderId = await makeOrder({ eventId });
    // Refunded BEFORE the batch is cut, so `Order.refundedPaise` already carries it.
    await makeRefund(orderId, 20_000, { feePortionPaise: 2_000 });

    const first = await settlements.cutSettlement(eventId);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.orderCount).toBe(1);
    expect(first.adjustmentCount).toBe(0);
    expect(first.settlement.refundedPaise).toBe(20_000);
    expect(first.settlement.netPaise).toBe(75_000);
    // Step 4 ran: the refund is stamped, so no later batch can claim it as an adjustment.
    expect(first.absorbedRefundCount).toBe(1);

    // The proof: a second cut finds nothing. Without step 4 this refund would be debited again.
    const second = await settlements.cutSettlement(eventId);
    expect(second.ok).toBe(false);
  });

  it("keeps two events' batches completely separate", async () => {
    const eventA = await makeEvent();
    const eventB = await makeEvent();

    const orderA = await makeOrder({ eventId: eventA });
    const orderB = await makeOrder({ eventId: eventB });

    // Both events get settled, then both get a post-settlement refund.
    const a1 = await settlements.cutSettlement(eventA);
    const b1 = await settlements.cutSettlement(eventB);
    expect(a1.ok && b1.ok).toBe(true);
    if (!a1.ok || !b1.ok) return;

    await makeRefund(orderA, 10_000);
    await makeRefund(orderB, 25_000);

    // Cutting event A must carry ONLY event A's debit. A dropped event conjunct in step 2's
    // subquery would sweep event B's refund in here and pay the wrong organizer's number.
    const a2 = await settlements.cutSettlement(eventA);
    expect(a2.ok).toBe(true);
    if (!a2.ok) return;
    expect(a2.adjustmentCount).toBe(1);
    expect(a2.settlement.refundedPaise).toBe(10_000);

    // Event B's refund is still unaccounted, and lands in event B's next batch intact.
    const b2 = await settlements.cutSettlement(eventB);
    expect(b2.ok).toBe(true);
    if (!b2.ok) return;
    expect(b2.settlement.refundedPaise).toBe(25_000);
  });

  // ───────────────────────────────────────────────────────────────────────────

  it("never puts one order in two batches under concurrency", async () => {
    const eventId = await makeEvent();
    for (let i = 0; i < 6; i++) await makeOrder({ eventId });

    const [x, y] = await Promise.all([
      settlements.cutSettlement(eventId),
      settlements.cutSettlement(eventId),
    ]);

    const claimed = [x, y].filter((r) => r.ok).map((r) => (r.ok ? r.orderCount : 0));
    // However the two interleave, the six orders are partitioned — never duplicated.
    expect(claimed.reduce((a, b) => a + b, 0)).toBe(6);

    const rows = await prisma.order.findMany({
      where: { eventId },
      select: { settlementId: true },
    });
    expect(rows.every((r) => r.settlementId !== null)).toBe(true);
  });

  it("is idempotent when a settle call is replayed", async () => {
    const eventId = await makeEvent();
    await makeOrder({ eventId });
    const cut = await settlements.cutSettlement(eventId);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;

    const first = await settlements.markSettlementsPaid([cut.settlement.id], {
      utrReference: "UTR-REPLAY",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.settled).toEqual([cut.settlement.id]);

    const before = await prisma.settlement.findUniqueOrThrow({
      where: { id: cut.settlement.id },
      select: { settledAt: true, utrReference: true },
    });

    const second = await settlements.markSettlementsPaid([cut.settlement.id], {
      utrReference: "UTR-DIFFERENT",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.settled).toEqual([]);
    expect(second.alreadySettled).toEqual([cut.settlement.id]);

    // The second assertion is not more true than the first: nothing is overwritten.
    const after = await prisma.settlement.findUniqueOrThrow({
      where: { id: cut.settlement.id },
      select: { settledAt: true, utrReference: true },
    });
    expect(after.utrReference).toBe("UTR-REPLAY");
    expect(after.settledAt?.getTime()).toBe(before.settledAt?.getTime());
  });

  it("records one UTR across several events' batches", async () => {
    const eventA = await makeEvent();
    const eventB = await makeEvent();
    await makeOrder({ eventId: eventA });
    await makeOrder({ eventId: eventB });

    const a = await settlements.cutSettlement(eventA);
    const b = await settlements.cutSettlement(eventB);
    if (!a.ok || !b.ok) throw new Error("fixture");

    const result = await settlements.markSettlementsPaid(
      [a.settlement.id, b.settlement.id],
      { utrReference: "NEFT-ONE-TRANSFER" }
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.settled).toHaveLength(2);

    const rows = await prisma.settlement.findMany({
      where: { id: { in: [a.settlement.id, b.settlement.id] } },
      select: { utrReference: true, status: true },
    });
    expect(rows.every((r) => r.utrReference === "NEFT-ONE-TRANSFER")).toBe(true);
    expect(rows.every((r) => r.status === "SETTLED")).toBe(true);
  });

  it("refuses a settle list spanning two organizations", async () => {
    const otherOrg = await prisma.organization.create({
      data: { name: `${TAG}-other`, slug: `${TAG}-other` },
      select: { id: true },
    });

    try {
      const eventId = await makeEvent();
      await makeOrder({ eventId });
      const mine = await settlements.cutSettlement(eventId);
      if (!mine.ok) throw new Error("fixture");

      const theirEvent = await prisma.event.create({
        data: {
          orgId: otherOrg.id,
          slug: `${TAG}-other-event`,
          title: "Other org event",
          status: "PUBLISHED",
          startsAt: new Date(Date.now() - 30 * DAY),
          endsAt: new Date(Date.now() - 29 * DAY),
          paymentMode: "GATEWAY",
        },
        select: { id: true },
      });
      const theirs = await prisma.settlement.create({
        data: {
          orgId: otherOrg.id,
          eventId: theirEvent.id,
          reference: settlements.generateSettlementReference(),
          grossPaise: 0,
          platformFeePaise: 0,
          gatewayFeePaise: 0,
          refundedPaise: 0,
          netPaise: 0,
        },
        select: { id: true },
      });

      const result = await settlements.markSettlementsPaid(
        [mine.settlement.id, theirs.id],
        { utrReference: "UTR-CROSS" }
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("MIXED_ORGS");

      // Refused outright, not half-applied.
      const untouched = await prisma.settlement.findUniqueOrThrow({
        where: { id: mine.settlement.id },
        select: { status: true },
      });
      expect(untouched.status).toBe("PENDING");
    } finally {
      await prisma.settlement.deleteMany({ where: { orgId: otherOrg.id } });
      await prisma.organization.deleteMany({ where: { id: otherOrg.id } });
    }
  });

  it("refuses to delete an event that has been settled", async () => {
    const eventId = await makeEvent();
    await makeOrder({ eventId });
    const cut = await settlements.cutSettlement(eventId);
    expect(cut.ok).toBe(true);

    // Asserted at the database rather than trusted from the schema file — this is the constraint
    // that stops financial history being erased by a cancelled event.
    await expect(prisma.event.delete({ where: { id: eventId } })).rejects.toThrow();
  });

  it("reports an event that does not exist", async () => {
    const result = await settlements.cutSettlement("does-not-exist");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("EVENT_NOT_FOUND");
  });
});
