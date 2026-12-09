import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PaymentMode, PrismaClient } from "@prisma/client";

/**
 * Live test 2026-12-09 (Direct-UPI event) — two new checkout paths:
 *
 *  - `cancelOrderByBuyer()` / `POST /api/checkout/cancel` (B4): "Release seats and start over"
 *    from the UPI payment step. Its refusals must CHANGE NOTHING — a claimed order stays in the
 *    verification queue with its hold, a paid order keeps its tickets — and the claim guard must
 *    live in the UPDATE, so a claim landing between the read and the write still wins.
 *  - `quoteOrder()` / `POST /api/checkout/quote` (U2/U3): the summary and the promo Apply button.
 *    It must write nothing (no order, no hold, no counter, no redemption) and must price a cart
 *    exactly as `createPendingOrder()` does.
 *
 * Real Postgres only: every property here is a conditional UPDATE or a row count. No
 * `DATABASE_URL` → skipped. Never point this at `.env.local` (production) — use the throwaway on
 * 127.0.0.1:55987 (CLAUDE.md, "Running the DB-backed suites locally").
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `buyercancel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const FIXTURE_VPA = "eventsforge.test@okhdfcbank";
const BUYER = { name: "Asha Menon", email: "asha@example.com", phone: "9876543210" };
const PRICE = 50_000;

function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "20");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

describe.skipIf(!RAW_DATABASE_URL)("buyer cancel + quote (real Postgres)", () => {
  let prisma: PrismaClient;
  let checkout: typeof import("@/lib/checkout");
  let quoteRoute: typeof import("@/app/api/checkout/quote/route");
  let cancelRoute: typeof import("@/app/api/checkout/cancel/route");
  const orgIds: string[] = [];
  let n = 0;

  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    quoteRoute = await import("@/app/api/checkout/quote/route");
    cancelRoute = await import("@/app/api/checkout/cancel/route");
    // Paid paths fulfil after commit; nothing here is about delivery.
    checkout.setOrderDeliveryHandler(async () => ({ ok: true }));
    await prisma.$queryRaw`SELECT 1`;
  }, 120_000);

  afterAll(async () => {
    checkout?.setOrderDeliveryHandler(null);
    if (orgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  /** One org + one published event + one paid tier, on a stated rail (never a column default). */
  async function makeEvent(
    opts: {
      paymentMode?: PaymentMode;
      quantityTotal?: number;
      feeBearer?: "BUYER" | "ORGANIZER";
      status?: "PUBLISHED" | "DRAFT";
      inviteOnlyTier?: boolean;
    } = {}
  ) {
    n += 1;
    const paymentMode: PaymentMode = opts.paymentMode ?? "UPI_VPA";
    const slug = `${TAG}-${n}`;
    const org = await prisma.organization.create({
      data: {
        name: `Acreflow ${n}`,
        slug,
        // An explicit override pair, so the GATEWAY fixture does not depend on the shared
        // PlatformSetting row (which other suites may be exercising concurrently).
        platformFeeBps: 300,
        platformFeeFlatPaise: 300,
        feeBearer: opts.feeBearer ?? "BUYER",
        collectionVpa: FIXTURE_VPA,
        collectionVpaName: "rakesh",
        defaultPaymentMode: paymentMode,
        plan: "PRO",
      },
      select: { id: true },
    });
    orgIds.push(org.id);
    const event = await prisma.event.create({
      data: {
        orgId: org.id,
        slug,
        title: `Cancel fixture ${slug}`,
        status: opts.status ?? "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
        paymentMode,
      },
      select: { id: true },
    });
    const tier = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: "General",
        pricePaise: PRICE,
        sortOrder: 0,
        quantityTotal: opts.quantityTotal ?? 20,
        maxPerOrder: 10,
        inviteOnly: opts.inviteOnlyTier ?? false,
      },
      select: { id: true },
    });
    return { orgId: org.id, eventId: event.id, tierId: tier.id };
  }

  async function order(eventId: string, tierId: string, quantity = 4, promoCode?: string) {
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierId, quantity }],
      ...(promoCode ? { promoCode } : {}),
    });
    if (!created.ok) throw new Error(`fixture order refused: ${created.reason} ${created.message}`);
    return created;
  }

  async function counters(tierId: string) {
    return prisma.ticketType.findUniqueOrThrow({
      where: { id: tierId },
      select: { quantityHeld: true, quantitySold: true },
    });
  }

  async function holdStatus(orderId: string) {
    return (await prisma.hold.findFirstOrThrow({ where: { orderId }, select: { status: true } }))
      .status;
  }

  function post(handler: (req: never) => Promise<Response>, url: string, body: unknown) {
    return handler(
      new Request(`http://localhost${url}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": `198.51.100.${n % 250}` },
        body: JSON.stringify(body),
      }) as never
    );
  }

  // ───────────────────────────────────────────────────────────────────────────
  // cancelOrderByBuyer

  it("releases an unclaimed UPI order: CANCELLED, hold released, seats and promo back", async () => {
    const { orgId, eventId, tierId } = await makeEvent();
    const promo = await prisma.promoCode.create({
      data: { orgId, eventId, code: "TENOFF", type: "PERCENT", valueBps: 1_000, maxRedemptions: 3 },
      select: { id: true },
    });
    const created = await order(eventId, tierId, 4, "TENOFF");
    expect(await counters(tierId)).toEqual({ quantityHeld: 4, quantitySold: 0 });
    expect(
      (await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } })).redemptions
    ).toBe(1);

    const res = await post(cancelRoute.POST, "/api/checkout/cancel", { orderId: created.order.id });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.seatsReturned).toBe(4);
    expect(body.data.promoReleased).toBe(true);

    const row = await prisma.order.findUniqueOrThrow({ where: { id: created.order.id } });
    expect(row.status).toBe("CANCELLED");
    expect(await holdStatus(created.order.id)).toBe("RELEASED");
    expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    expect(
      (await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } })).redemptions
    ).toBe(0);

    // A second press is refused and gives nothing back twice.
    const again = await checkout.cancelOrderByBuyer(created.order.id);
    expect(again).toMatchObject({ ok: false, reason: "ORDER_NOT_PENDING" });
    expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    expect(
      (await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } })).redemptions
    ).toBe(0);
  });

  it("refuses a claimed order and changes nothing (the 2026-08-18 shape)", async () => {
    const { eventId, tierId } = await makeEvent();
    const created = await order(eventId, tierId);
    const claimed = await checkout.claimUpiPayment({ orderId: created.order.id, utr: "623036447682" });
    expect(claimed.ok).toBe(true);

    const res = await post(cancelRoute.POST, "/api/checkout/cancel", { orderId: created.order.id });
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("PAYMENT_CLAIMED");

    const row = await prisma.order.findUniqueOrThrow({ where: { id: created.order.id } });
    expect(row.status).toBe("PENDING");
    expect(row.upiUtr).toBe("623036447682");
    expect(row.paymentClaimedAt).not.toBeNull();
    expect(await holdStatus(created.order.id)).toBe("ACTIVE");
    expect(await counters(tierId)).toEqual({ quantityHeld: 4, quantitySold: 0 });
  });

  it("the claim guard is in the UPDATE: a claim landing after the read still wins, and no seat moves", async () => {
    // `cancelOrderByBuyer()` reads first; this drives the write it delegates to directly, after
    // a claim, which is exactly the state a claim committing between that read and the write
    // produces. An unguarded cancel would CANCEL the order and release the hold here.
    const { eventId, tierId } = await makeEvent();
    const created = await order(eventId, tierId);
    await checkout.claimUpiPayment({ orderId: created.order.id, utr: "623036447683" });

    const result = await checkout.cancelPendingOrder(created.order.id, {
      status: "CANCELLED",
      requireUnclaimedUpi: true,
    });
    expect(result).toEqual({ cancelled: false, status: "PENDING", seatsReturned: 0, promoReleased: false });
    expect(await holdStatus(created.order.id)).toBe("ACTIVE");
    expect(await counters(tierId)).toEqual({ quantityHeld: 4, quantitySold: 0 });
  });

  it("refuses a PAID order and leaves its tickets and ledger alone", async () => {
    const { eventId, tierId } = await makeEvent();
    const created = await order(eventId, tierId, 2);
    const paid = await checkout.markOrderPaidManually(created.order.id, { method: "cash" });
    expect(paid.ok).toBe(true);

    const result = await checkout.cancelOrderByBuyer(created.order.id);
    expect(result).toMatchObject({ ok: false, reason: "ORDER_NOT_PENDING" });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: created.order.id } })).status).toBe(
      "PAID"
    );
    expect(await prisma.ticket.count({ where: { orderId: created.order.id, status: "ISSUED" } })).toBe(2);
    expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 2 });
  });

  it("refuses a gateway order (a payment may be in flight) and changes nothing", async () => {
    const { eventId, tierId } = await makeEvent({ paymentMode: "GATEWAY" });
    const created = await order(eventId, tierId, 3);
    const result = await checkout.cancelOrderByBuyer(created.order.id);
    expect(result).toMatchObject({ ok: false, reason: "NOT_UPI_ORDER" });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: created.order.id } })).status).toBe(
      "PENDING"
    );
    expect(await holdStatus(created.order.id)).toBe("ACTIVE");
    expect(await counters(tierId)).toEqual({ quantityHeld: 3, quantitySold: 0 });
  });

  it("an unknown order is a 404 and a malformed body a 400", async () => {
    const missing = await post(cancelRoute.POST, "/api/checkout/cancel", { orderId: "c-no-such-order" });
    expect(missing.status).toBe(404);
    const bad = await post(cancelRoute.POST, "/api/checkout/cancel", {});
    expect(bad.status).toBe(400);
  });

  it("racing a payment: exactly one of PAID or CANCELLED, and the ledger always agrees", async () => {
    // Twelve independent orders, each with a manual payment and a buyer cancel fired together.
    // Whichever wins, there is never a cancelled order holding tickets, nor a paid one without.
    const { eventId, tierId } = await makeEvent({ quantityTotal: 100 });
    const orders = [];
    for (let i = 0; i < 12; i++) orders.push(await order(eventId, tierId, 2));

    const outcomes = await Promise.all(
      orders.map(async (o) => {
        const [pay, cancel] = await Promise.all([
          checkout.markOrderPaidManually(o.order.id, { method: "cash" }),
          checkout.cancelOrderByBuyer(o.order.id),
        ]);
        return { id: o.order.id, pay, cancel };
      })
    );

    let paidCount = 0;
    for (const { id, pay, cancel } of outcomes) {
      const row = await prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true } });
      const tickets = await prisma.ticket.count({ where: { orderId: id } });
      expect(["PAID", "CANCELLED"]).toContain(row.status);
      // Exactly one side reports success.
      expect(Number(pay.ok) + Number(cancel.ok)).toBe(1);
      if (row.status === "PAID") {
        paidCount += 1;
        expect(tickets).toBe(2);
        expect(cancel.ok).toBe(false);
        expect(await holdStatus(id)).toBe("CONSUMED");
      } else {
        expect(tickets).toBe(0);
        expect(cancel.ok).toBe(true);
        expect(await holdStatus(id)).toBe("RELEASED");
      }
    }
    expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: paidCount * 2 });
  });

  it("racing a verification of a claimed order: the cancel always refuses and the order is paid", async () => {
    const { eventId, tierId } = await makeEvent({ quantityTotal: 100 });
    const orders = [];
    for (let i = 0; i < 8; i++) {
      const o = await order(eventId, tierId, 2);
      await checkout.claimUpiPayment({
        orderId: o.order.id,
        utr: String(700_000_000_000 + n * 100 + i),
      });
      orders.push(o);
    }

    const outcomes = await Promise.all(
      orders.map(async (o) => {
        const [verify, cancel] = await Promise.all([
          checkout.markOrderPaidManually(o.order.id, { method: "upi", requirePaymentClaim: true }),
          checkout.cancelOrderByBuyer(o.order.id),
        ]);
        return { id: o.order.id, verify, cancel };
      })
    );
    for (const { id, verify, cancel } of outcomes) {
      expect(cancel.ok).toBe(false);
      expect(verify.ok).toBe(true);
      expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe("PAID");
      expect(await prisma.ticket.count({ where: { orderId: id } })).toBe(2);
    }
    expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 16 });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // quoteOrder / POST /api/checkout/quote

  async function snapshot(orgId: string, eventId: string, tierId: string, promoId: string | null) {
    const [orders, holds, items, tier, promo] = await Promise.all([
      prisma.order.count({ where: { orgId } }),
      prisma.hold.count({ where: { eventId } }),
      prisma.orderItem.count({ where: { ticketTypeId: tierId } }),
      counters(tierId),
      promoId
        ? prisma.promoCode.findUniqueOrThrow({ where: { id: promoId }, select: { redemptions: true } })
        : Promise.resolve(null),
    ]);
    return { orders, holds, items, tier, promo };
  }

  it("quote writes nothing — no order, no hold, no counter, no redemption — and prices like /hold", async () => {
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "GATEWAY" });
    const promo = await prisma.promoCode.create({
      data: { orgId, eventId, code: "LASTONE", type: "PERCENT", valueBps: 2_000, maxRedemptions: 1 },
      select: { id: true },
    });
    const before = await snapshot(orgId, eventId, tierId, promo.id);

    // Quoting a single-use code repeatedly must never use it up.
    let quoted: { money: unknown; items: unknown[]; promo: unknown } | null = null;
    for (let i = 0; i < 3; i++) {
      const res = await post(quoteRoute.POST, "/api/checkout/quote", {
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 3 }],
        promoCode: "lastone",
      });
      expect(res.status).toBe(200);
      quoted = (await res.json()).data;
    }
    expect(await snapshot(orgId, eventId, tierId, promo.id)).toEqual(before);
    expect(before.promo).toEqual({ redemptions: 0 });

    expect(quoted!.promo).toEqual({ code: "LASTONE", discountPaise: 30_000 });
    expect(quoted!.items).toEqual([
      {
        ticketTypeId: tierId,
        tierName: "General",
        quantity: 3,
        unitPricePaise: PRICE,
        lineTotalPaise: 150_000,
      },
    ]);

    // The hold, for the same cart, charges exactly what the quote said.
    const created = await order(eventId, tierId, 3, "LASTONE");
    expect(created.order.money).toEqual(quoted!.money);
    expect((quoted!.money as { platformFeePaise: number }).platformFeePaise).toBe(3_600 + 900);
  });

  it("a refused code is a 400 with the promo reason under it, and still writes nothing", async () => {
    const { orgId, eventId, tierId } = await makeEvent();
    const before = await snapshot(orgId, eventId, tierId, null);
    const res = await post(quoteRoute.POST, "/api/checkout/quote", {
      eventId,
      items: [{ ticketTypeId: tierId, quantity: 2 }],
      promoCode: "NOPE",
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.reason).toBe("PROMO_INVALID");
    expect(typeof body.error).toBe("string");
    expect(await snapshot(orgId, eventId, tierId, null)).toEqual(before);
  });

  it("a UPI_VPA quote carries no platform fee, whatever the org is configured to", async () => {
    const { eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const result = await checkout.quoteOrder({
      eventId,
      items: [{ ticketTypeId: tierId, quantity: 2 }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.money.platformFeePaise).toBe(0);
    expect(result.quote.money.totalPaise).toBe(2 * PRICE);
    expect(result.quote.requiresPayment).toBe(true);
  });

  it("refuses an unpublished event and an invite-only tier with /hold's 404 posture", async () => {
    const draft = await makeEvent({ status: "DRAFT" });
    const r1 = await post(quoteRoute.POST, "/api/checkout/quote", {
      eventId: draft.eventId,
      items: [{ ticketTypeId: draft.tierId, quantity: 1 }],
    });
    expect(r1.status).toBe(404);

    const crew = await makeEvent({ inviteOnlyTier: true });
    const r2 = await post(quoteRoute.POST, "/api/checkout/quote", {
      eventId: crew.eventId,
      items: [{ ticketTypeId: crew.tierId, quantity: 1 }],
    });
    expect(r2.status).toBe(404);
    expect((await r2.json()).reason).toBe("TIER_INVITE_ONLY");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // U8 — payee name

  it("the page headline is the organization; pn= stays the account holder", async () => {
    const { eventId, tierId } = await makeEvent();
    const created = await order(eventId, tierId, 1);
    const instruction = await checkout.getUpiPaymentInstruction(created.order.id);
    expect(instruction.ok).toBe(true);
    if (!instruction.ok) return;
    expect(instruction.instruction.organizerName).toMatch(/^Acreflow \d+$/);
    expect(instruction.instruction.payeeName).toBe("rakesh");
    const params = new URLSearchParams(instruction.instruction.intentUri.slice("upi://pay?".length));
    // pn= keeps the name the 2026-08-18 real payment ran with — the one matching the bank account.
    expect(params.get("pn")).toBe("rakesh");
    expect(params.get("am")).toBe("500.00");
  });
});
