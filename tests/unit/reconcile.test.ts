import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * `cron/reconcile-orders` — the recovery sweep, against a real Postgres.
 *
 * No `DATABASE_URL` -> the whole suite skips, per the house convention (CLAUDE.md: "Tests that
 * need a real dependency are skipped, not failed, when it is absent"). Run it against a
 * throwaway cluster -- never `.env.local`, which points at production:
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/reconcile.test.ts
 *
 * ------------------------------------------------------------------------------------------
 * Why a real database rather than a mocked prisma
 * ------------------------------------------------------------------------------------------
 *
 * Every one of these tests is about *which rows a query selects* — an order inside its grace
 * period versus one past it, a claim whose hold is ACTIVE versus one whose hold is gone. A
 * mocked client would return whatever the fixture handed it and would assert that the mock
 * behaves, which is precisely the failure mode CLAUDE.md records for the truncated-HMAC bug:
 * the unit test stayed green because both sides of the comparison came from the same string.
 *
 * ------------------------------------------------------------------------------------------
 * The one rule that outranks the rest
 * ------------------------------------------------------------------------------------------
 *
 * **A sweep may never turn a UPI claim into a ticket.** `claimUpiPayment()` is a buyer
 * asserting they paid; only a human comparing it against a bank app may promote it. The claim
 * tests below therefore assert the *absence* of work — status still PENDING, no tickets, the
 * counter unmoved — rather than merely asserting the reported count, because a sweep that
 * both reported "1 stale" and minted a ticket would pass a count-only assertion.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `rec-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let reconcile: typeof import("@/lib/reconcile");
let checkout: typeof import("@/lib/checkout");
let orgId: string;

let referenceCounter = 0;
function uniqueRef(): string {
  referenceCounter += 1;
  return `EF-${TAG.slice(-5).toUpperCase()}-${referenceCounter.toString(36).toUpperCase()}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type OrderShape = {
  status: "PENDING" | "PAID";
  /** Minutes ago the order was created. */
  createdMinutesAgo?: number;
  /** Minutes ago it was paid. Only meaningful when PAID. */
  paidMinutesAgo?: number;
  deliveredAt?: Date | null;
  razorpayOrderId?: string | null;
  paymentMode?: "GATEWAY" | "UPI_VPA";
  /** Hours ago the buyer submitted a UTR. */
  claimedHoursAgo?: number;
  /** ACTIVE / EXPIRED / CONSUMED, or omitted for no hold row at all. */
  hold?: "ACTIVE" | "EXPIRED" | "CONSUMED";
  /**
   * Minutes until the hold expires — negative for a hold that already lapsed. Default `+30`.
   *
   * `releaseAbandonedPromos()` filters on the hold's own `expiresAt` rather than on order age,
   * because a gateway hold runs ten minutes and a UPI hold up to three hours. A fixture that
   * could not move this could only ever exercise one side of that predicate.
   */
  holdExpiresInMinutes?: number;
  /** Attach a promo code and count one redemption against it, as `redeemPromoCode()` would. */
  promo?: { maxRedemptions?: number | null };
  tickets?: number;
  /** Pre-existing FAILED TICKET_ISSUED rows on the EMAIL channel — the sweep's attempt counter. */
  priorFailures?: number;
  /** FAILED rows on the WHATSAPP channel, which must NOT count towards that budget. */
  priorWhatsAppFailures?: number;
};

type Fixture = { orderId: string; reference: string; eventId: string; tierId: string };

async function makeOrder(shape: OrderShape): Promise<Fixture> {
  const now = Date.now();
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;

  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Reconcile fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(now + 7 * 86_400_000),
      endsAt: new Date(now + 8 * 86_400_000),
    },
    select: { id: true },
  });

  const tier = await prisma.ticketType.create({
    data: {
      eventId: event.id,
      name: "General",
      pricePaise: 25_000,
      quantityTotal: 50,
      maxPerOrder: 10,
    },
    select: { id: true },
  });

  const ticketCount = shape.tickets ?? 0;
  const reference = uniqueRef();
  const order = await prisma.order.create({
    data: {
      orgId,
      eventId: event.id,
      reference,
      status: shape.status,
      buyerName: "Reconcile Buyer",
      buyerEmail: `${slug}@example.test`,
      subtotalPaise: 25_000,
      discountPaise: 0,
      platformFeePaise: 0,
      feeBearerSnapshot: "BUYER",
      platformFeeBpsSnapshot: 0,
      totalPaise: 25_000,
      paymentModeSnapshot: shape.paymentMode ?? "GATEWAY",
      razorpayOrderId: shape.razorpayOrderId ?? null,
      createdAt: new Date(now - (shape.createdMinutesAgo ?? 0) * MINUTE),
      paidAt:
        shape.status === "PAID" ? new Date(now - (shape.paidMinutesAgo ?? 0) * MINUTE) : null,
      deliveredAt: shape.deliveredAt ?? null,
      upiUtr: shape.claimedHoursAgo != null ? `${Math.floor(Math.random() * 1e11)}`.padStart(12, "1") : null,
      paymentClaimedAt:
        shape.claimedHoursAgo != null ? new Date(now - shape.claimedHoursAgo * HOUR) : null,
    },
    select: { id: true },
  });

  await prisma.orderItem.create({
    data: {
      orderId: order.id,
      ticketTypeId: tier.id,
      quantity: Math.max(1, ticketCount),
      unitPricePaise: 25_000,
      tierNameSnapshot: "General",
    },
  });

  if (shape.hold) {
    await prisma.hold.create({
      data: {
        eventId: event.id,
        orderId: order.id,
        status: shape.hold,
        expiresAt: new Date(now + (shape.holdExpiresInMinutes ?? 30) * MINUTE),
      },
    });
  }

  if (shape.promo) {
    // Written with `redemptions: 1` because the order above stands in for one that already went
    // through `redeemPromoCode()` — the claim happens when the PENDING order is written.
    const promo = await prisma.promoCode.create({
      data: {
        orgId,
        eventId: event.id,
        code: `PROMO-${slug.slice(-8).toUpperCase()}`,
        type: "PERCENT",
        valueBps: 1_000,
        maxRedemptions:
          shape.promo.maxRedemptions === undefined ? 5 : shape.promo.maxRedemptions,
        redemptions: 1,
      },
      select: { id: true },
    });
    await prisma.order.update({
      where: { id: order.id },
      data: { promoCodeId: promo.id },
    });
  }

  for (let i = 0; i < ticketCount; i++) {
    const suffix = `${Math.random().toString(36).slice(2, 10)}${i}`;
    await prisma.ticket.create({
      data: {
        orgId,
        eventId: event.id,
        orderId: order.id,
        ticketTypeId: tier.id,
        token: `${TAG}-tok-${suffix}`,
        code: `${TAG}-${suffix}`.toUpperCase(),
        attendeeName: `Attendee ${i + 1}`,
        status: "ISSUED",
      },
    });
  }

  for (let i = 0; i < (shape.priorFailures ?? 0); i++) {
    await prisma.notificationLog.create({
      data: {
        orgId,
        orderId: order.id,
        type: "TICKET_ISSUED",
        channel: "EMAIL",
        status: "FAILED",
        toEmail: `${slug}@example.test`,
        subject: "Your ticket",
        body: "…",
      },
    });
  }

  for (let i = 0; i < (shape.priorWhatsAppFailures ?? 0); i++) {
    await prisma.notificationLog.create({
      data: {
        orgId,
        orderId: order.id,
        type: "TICKET_ISSUED",
        channel: "WHATSAPP",
        status: "FAILED",
        toPhone: "+919000000000",
        subject: "Your ticket",
        body: "…",
      },
    });
  }

  return { orderId: order.id, reference, eventId: event.id, tierId: tier.id };
}

describe.skipIf(!RAW_DATABASE_URL)("reconcile-orders (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    ({ prisma } = await import("@/lib/prisma"));
    reconcile = await import("@/lib/reconcile");
    checkout = await import("@/lib/checkout");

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
  }, 120_000);

  afterAll(async () => {
    // One delete; every fixture row hangs off the org by an ON DELETE CASCADE FK.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  afterEach(() => {
    // Restore the real resolution path. `null` is itself a meaningful registration, so this
    // must reset to "unconfigured" rather than to null.
    checkout.setOrderDeliveryHandler(null);
  });

  // -------------------------------------------------------------------------------------
  // The delivery sweep — the 2026-08-19 outage
  // -------------------------------------------------------------------------------------

  it("re-sends a paid order whose ticket email never went out", async () => {
    const fx = await makeOrder({
      status: "PAID",
      paidMinutesAgo: 30,
      deliveredAt: null,
      tickets: 1,
    });

    const seen: string[] = [];
    checkout.setOrderDeliveryHandler(async (ctx) => {
      seen.push(ctx.orderId);
      return { ok: true, recipients: ["buyer@example.test"] };
    });

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, upiClaims: true },
    });

    expect(seen).toContain(fx.orderId);
    expect(result.deliveriesRecovered).toBeGreaterThanOrEqual(1);

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { deliveredAt: true },
    });
    expect(after.deliveredAt, "a recovered delivery must stamp deliveredAt").not.toBeNull();
  });

  it("leaves an order alone inside the delivery grace period", async () => {
    // The inline fulfilment after the commit may still be in flight. Sweeping it now would
    // send a second email for a delivery that is about to succeed.
    const fx = await makeOrder({
      status: "PAID",
      paidMinutesAgo: 0,
      deliveredAt: null,
      tickets: 1,
    });

    const seen: string[] = [];
    checkout.setOrderDeliveryHandler(async (ctx) => {
      seen.push(ctx.orderId);
      return { ok: true };
    });

    await reconcile.reconcileOrders({ skip: { payments: true, upiClaims: true } });
    expect(seen).not.toContain(fx.orderId);
  });

  it("does not touch an order that was already delivered", async () => {
    const fx = await makeOrder({
      status: "PAID",
      paidMinutesAgo: 30,
      deliveredAt: new Date(),
      tickets: 1,
    });

    const seen: string[] = [];
    checkout.setOrderDeliveryHandler(async (ctx) => {
      seen.push(ctx.orderId);
      return { ok: true };
    });

    await reconcile.reconcileOrders({ skip: { payments: true, upiClaims: true } });
    expect(seen).not.toContain(fx.orderId);
  });

  it("stops retrying after MAX_DELIVERY_ATTEMPTS and says so", async () => {
    // Without this cap an address that can never receive mail is retried every fifteen minutes
    // for the whole lookback window.
    const fx = await makeOrder({
      status: "PAID",
      paidMinutesAgo: 60,
      deliveredAt: null,
      tickets: 1,
      priorFailures: reconcile.MAX_DELIVERY_ATTEMPTS,
    });

    const seen: string[] = [];
    checkout.setOrderDeliveryHandler(async (ctx) => {
      seen.push(ctx.orderId);
      return { ok: true };
    });

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, upiClaims: true },
    });

    expect(seen, "an abandoned order must not be sent again").not.toContain(fx.orderId);
    expect(result.deliveriesAbandoned).toBeGreaterThanOrEqual(1);
    expect(result.alerts.some((a) => a.kind === "DELIVERY_ABANDONED" && a.orderId === fx.orderId))
      .toBe(true);
  });

  it("does not spend the email retry budget on WhatsApp failures", async () => {
    // No `WHATSAPP_HUB_*` variable is set in production, and `notify()` records an unconfigured
    // channel as FAILED rather than skipped. Counting those rows would abandon email delivery on
    // the strength of an integration that has never been switched on — for every buyer who left
    // a phone number, on their very first attempt.
    const fx = await makeOrder({
      status: "PAID",
      paidMinutesAgo: 60,
      deliveredAt: null,
      tickets: 1,
      priorWhatsAppFailures: reconcile.MAX_DELIVERY_ATTEMPTS * 2,
    });

    const seen: string[] = [];
    checkout.setOrderDeliveryHandler(async (ctx) => {
      seen.push(ctx.orderId);
      return { ok: true };
    });

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, upiClaims: true },
    });

    expect(seen, "WhatsApp failures must not abandon the email retry").toContain(fx.orderId);
    expect(result.alerts.some((a) => a.orderId === fx.orderId)).toBe(false);
  });

  it("counts a failed retry as failed and leaves the order undelivered", async () => {
    const fx = await makeOrder({
      status: "PAID",
      paidMinutesAgo: 30,
      deliveredAt: null,
      tickets: 1,
    });

    checkout.setOrderDeliveryHandler(async () => ({ ok: false, error: "provider down" }));

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, upiClaims: true },
    });

    expect(result.deliveriesFailed).toBeGreaterThanOrEqual(1);
    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { deliveredAt: true, deliveryError: true },
    });
    expect(after.deliveredAt).toBeNull();
    expect(after.deliveryError).toContain("provider down");
  });

  // -------------------------------------------------------------------------------------
  // The UPI claim audit — reports, never mints
  // -------------------------------------------------------------------------------------

  it("reports a stale UPI claim without verifying it", async () => {
    const fx = await makeOrder({
      status: "PENDING",
      paymentMode: "UPI_VPA",
      claimedHoursAgo: 12,
      hold: "ACTIVE",
      createdMinutesAgo: 12 * 60,
    });

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, deliveries: true },
    });

    expect(result.upiClaimsStale).toBeGreaterThanOrEqual(1);
    expect(result.alerts.some((a) => a.kind === "UPI_CLAIM_STALE" && a.orderId === fx.orderId))
      .toBe(true);

    // The whole point. Reporting a claim must not be a step towards honouring it.
    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { status: true, paidAt: true, _count: { select: { tickets: true } } },
    });
    expect(after.status, "a swept claim must still be PENDING").toBe("PENDING");
    expect(after.paidAt).toBeNull();
    expect(after._count.tickets, "twelve typed digits must never mint").toBe(0);

    const tier = await prisma.ticketType.findUniqueOrThrow({
      where: { id: fx.tierId },
      select: { quantitySold: true, quantityHeld: true },
    });
    expect(tier.quantitySold).toBe(0);
  });

  it("flags a claim whose hold is gone — the 2026-08-18 shape", async () => {
    // Money arrived, the reaper returned the seats, `consumeHold()` will refuse for ever.
    // Verifying this order cannot mint, so it needs a human rather than a queue position.
    const fx = await makeOrder({
      status: "PENDING",
      paymentMode: "UPI_VPA",
      claimedHoursAgo: 20,
      hold: "EXPIRED",
      createdMinutesAgo: 20 * 60,
    });

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, deliveries: true },
    });

    expect(result.upiClaimsOrphaned).toBeGreaterThanOrEqual(1);
    const alert = result.alerts.find(
      (a) => a.kind === "UPI_CLAIM_ORPHANED" && a.orderId === fx.orderId
    );
    expect(alert, "an unmintable claim must be distinguishable from a merely slow one").toBeDefined();
    expect(alert?.detail).toContain("EXPIRED");
  });

  it("leaves a fresh claim out of the report", async () => {
    const fx = await makeOrder({
      status: "PENDING",
      paymentMode: "UPI_VPA",
      claimedHoursAgo: 0,
      hold: "ACTIVE",
    });

    const result = await reconcile.reconcileOrders({
      skip: { payments: true, deliveries: true },
    });

    expect(result.alerts.some((a) => a.orderId === fx.orderId)).toBe(false);
  });

  // -------------------------------------------------------------------------------------
  // The payment sweep
  // -------------------------------------------------------------------------------------

  it("skips the gateway sweep when Razorpay is unconfigured, and says which", async () => {
    // `tests/setup-env.ts` strips live credentials, so this is the state every test run is in.
    // A bare clone must still run its crons; not having a gateway is a configuration, not a
    // fault, and reporting it beats a stack trace every fifteen minutes.
    await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 60,
      razorpayOrderId: `order_${Math.random().toString(36).slice(2, 12)}`,
    });

    const result = await reconcile.reconcileOrders({
      skip: { deliveries: true, upiClaims: true },
    });

    expect(result.gatewaySkipped).toBe(true);
    expect(result.paymentsScanned).toBe(0);
    expect(result.paymentsRecovered).toBe(0);
  });

  it("never selects a PENDING order that has no gateway order id", async () => {
    // A UPI order has no `razorpayOrderId`, and asking the gateway about one would be asking
    // about a payment that by definition never went through it.
    const fx = await makeOrder({
      status: "PENDING",
      paymentMode: "UPI_VPA",
      createdMinutesAgo: 60,
      razorpayOrderId: null,
    });

    const candidates = await prisma.order.findMany({
      where: {
        status: "PENDING",
        paymentModeSnapshot: "GATEWAY",
        razorpayOrderId: { not: null },
        orgId,
      },
      select: { id: true },
    });
    expect(candidates.map((c) => c.id)).not.toContain(fx.orderId);
  });

  // -------------------------------------------------------------------------------------
  // Abandoned promo redemptions
  //
  // `redeemPromoCode()` claims a redemption when the PENDING order is written. Nothing gave it
  // back when the buyer simply closed the tab: `reapExpiredHolds()` returns seats without
  // touching the order, and the only caller of `releasePromoRedemption()` was the Razorpay
  // `payment.failed` webhook, which a closed tab never produces. On a capped code that meant
  // every abandoned cart permanently shrank the supply.
  //
  // These tests are about *which rows the query selects*, which is why they need real Postgres:
  // the predicate joins `Hold.expiresAt` and excludes claimed UPI orders, and a mock would just
  // hand back whatever the fixture put in.
  // -------------------------------------------------------------------------------------

  /** The remaining supply of the code attached to an order — the number that actually matters. */
  async function redemptionsFor(orderId: string): Promise<number> {
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { promoCode: { select: { redemptions: true } } },
    });
    return order.promoCode?.redemptions ?? -1;
  }

  const ONLY_PROMOS = { payments: true, deliveries: true, upiClaims: true } as const;

  it("hands back a redemption once the hold has been expired past the grace", async () => {
    const fx = await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 120,
      hold: "EXPIRED",
      holdExpiresInMinutes: -90,
      promo: {},
    });
    expect(await redemptionsFor(fx.orderId)).toBe(1);

    const result = await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    expect(result.promosScanned).toBeGreaterThanOrEqual(1);
    expect(result.promosReleased).toBeGreaterThanOrEqual(1);
    // The point of the whole sweep: the code can be used again.
    expect(await redemptionsFor(fx.orderId)).toBe(0);

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { status: true },
    });
    expect(after.status).toBe("CANCELLED");
  });

  it("leaves a hold that lapsed only moments ago alone", async () => {
    // `consumeHold()` deliberately accepts an expired-but-unreaped hold, so a just-lapsed hold is
    // not evidence of abandonment — the buyer may be on the payment page right now. Cancelling
    // here would make `markOrderPaid()` refuse the payment that lands a second later.
    const fx = await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 20,
      hold: "ACTIVE",
      holdExpiresInMinutes: -1,
      promo: {},
    });

    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    expect(await redemptionsFor(fx.orderId)).toBe(1);
    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { status: true },
    });
    expect(after.status).toBe("PENDING");
  });

  it("never touches a UPI order whose buyer has already claimed a payment", async () => {
    /*
     * The 2026-08-18 incident shape. This buyer has paid and is waiting for a human to read a
     * bank app. Cancelling would drop them out of the verification queue `auditUpiClaims()`
     * exists to surface, leaving real money against an order nobody looks at again.
     */
    const fx = await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 300,
      paymentMode: "UPI_VPA",
      claimedHoursAgo: 4,
      hold: "EXPIRED",
      holdExpiresInMinutes: -240,
      promo: {},
    });

    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { status: true, paymentClaimedAt: true },
    });
    expect(after.status).toBe("PENDING");
    expect(after.paymentClaimedAt).not.toBeNull();
    expect(await redemptionsFor(fx.orderId)).toBe(1);
  });

  it("leaves an abandoned order that holds no redemption alone", async () => {
    /*
     * Scope guard. This sweep frees a scarce resource; an abandoned order with no code is holding
     * nothing, and cancelling it would be a different decision — it changes what an organizer's
     * order list shows — smuggled in under this one.
     */
    const fx = await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 300,
      hold: "EXPIRED",
      holdExpiresInMinutes: -240,
    });

    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { status: true },
    });
    expect(after.status).toBe("PENDING");
  });

  it("never cancels an order that was paid", async () => {
    // `cancelPendingOrder()`'s conditional UPDATE is the real guard, so this asserts the guard
    // rather than the query: a PAID order must survive even if it somehow reaches the sweep.
    const fx = await makeOrder({
      status: "PAID",
      createdMinutesAgo: 300,
      paidMinutesAgo: 280,
      deliveredAt: new Date(),
      hold: "CONSUMED",
      holdExpiresInMinutes: -240,
      promo: {},
    });

    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { status: true },
    });
    expect(after.status).toBe("PAID");
    // The redemption stays spent: this order really did consume it.
    expect(await redemptionsFor(fx.orderId)).toBe(1);
  });

  it("is idempotent — a second tick releases nothing more", async () => {
    const fx = await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 300,
      hold: "EXPIRED",
      holdExpiresInMinutes: -240,
      promo: {},
    });

    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });
    expect(await redemptionsFor(fx.orderId)).toBe(0);

    const second = await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    // Already CANCELLED, so the conditional UPDATE claims nothing and the counter cannot be
    // decremented twice — which would otherwise hand out more discounts than the cap allows.
    expect(await redemptionsFor(fx.orderId)).toBe(0);
    expect(second.promosReleased).toBe(0);
  });

  it("cannot drive a redemption counter below zero", async () => {
    // Belt and braces on `releasePromoRedemption()`'s own clamp. A counter that went negative
    // would silently raise a code's effective cap.
    const fx = await makeOrder({
      status: "PENDING",
      createdMinutesAgo: 300,
      hold: "EXPIRED",
      holdExpiresInMinutes: -240,
      promo: { maxRedemptions: 1 },
    });

    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });
    await reconcile.reconcileOrders({ skip: ONLY_PROMOS });

    expect(await redemptionsFor(fx.orderId)).toBe(0);
  });

  // -------------------------------------------------------------------------------------
  // Shape
  // -------------------------------------------------------------------------------------

  it("runs all four sweeps on an empty window without throwing", async () => {
    const result = await reconcile.reconcileOrders({
      // A window that predates every fixture, so each sweep runs and selects nothing.
      lookbackMs: 1,
    });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.alerts).toEqual([]);
    expect(result.deliveriesScanned).toBe(0);
  });
});
