import crypto from "node:crypto";

import type { PaymentMode, PrismaClient } from "@prisma/client";
import type { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectCreds } from "@/lib/razorpay-connect";
import type { RazorpayPayment } from "@/lib/razorpay";

/**
 * The adversarial-review findings on the Razorpay Connect money path, against a REAL Postgres.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:55987/eventsforge DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/razorpay-connect-review.test.ts --hookTimeout=120000 --testTimeout=30000
 *
 * REAL: Postgres, every conditional UPDATE, `takeHold()`/`consumeHold()`, `markOrderPaid()`, the
 * escalation latch, the refund queue, the reconcile queries, `handleRazorpayEvent()`.
 * MOCKED: the network only (`getConnectCreds()` and every Razorpay HTTP function), keyed by
 * org / order / payment id so a concurrently running file's rows are never touched by this one's.
 *
 * Each `describe` names the finding it pins. Every test here failed before its fix.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `rzc-review-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "20");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

// ── Network mocks ───────────────────────────────────────────────────────────

const net = vi.hoisted(() => ({
  creds: new Map<string, unknown>(),
  payments: new Map<string, Record<string, unknown>>(),
  orderPayments: new Map<string, string[]>(),
  /** razorpayOrderId -> run before the sweep's lookup answers (to stage a race). */
  beforeLookup: new Map<string, () => Promise<void>>(),
  /** Platform razorpayOrderIds whose lookup fails (GATEWAY_LOOKUP_FAILED). */
  platformLookupFails: new Set<string>(),
  getConnectCreds: vi.fn(),
  recordIssue: vi.fn(async () => {}),
  clearIssue: vi.fn(async () => {}),
  createConnectedOrder: vi.fn(),
  fetchConnectedPayment: vi.fn(),
  captureConnectedPayment: vi.fn(),
  fetchConnectedOrderPayments: vi.fn(),
  createConnectedRefund: vi.fn(),
  createRazorpayRefund: vi.fn(),
  createRazorpayOrder: vi.fn(),
  fetchRazorpayOrderPayments: vi.fn(),
  fetchRazorpayPayment: vi.fn(),
}));

vi.mock("@/lib/razorpay-connect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/razorpay-connect")>()),
  getConnectCreds: net.getConnectCreds,
  recordIssue: net.recordIssue,
  clearIssue: net.clearIssue,
}));

vi.mock("@/lib/razorpay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/razorpay")>()),
  createConnectedOrder: net.createConnectedOrder,
  fetchConnectedPayment: net.fetchConnectedPayment,
  captureConnectedPayment: net.captureConnectedPayment,
  fetchConnectedOrderPayments: net.fetchConnectedOrderPayments,
  createConnectedRefund: net.createConnectedRefund,
  createRazorpayRefund: net.createRazorpayRefund,
  createRazorpayOrder: net.createRazorpayOrder,
  fetchRazorpayOrderPayments: net.fetchRazorpayOrderPayments,
  fetchRazorpayPayment: net.fetchRazorpayPayment,
}));

function toPayment(raw: Record<string, unknown>): RazorpayPayment {
  return {
    id: String(raw.id),
    orderId: (raw.order_id as string) ?? null,
    amountPaise: Number(raw.amount),
    status: String(raw.status),
    method: (raw.method as string) ?? null,
    feePaise: (raw.fee as number) ?? null,
    email: null,
    contact: null,
    currency: (raw.currency as string) ?? "INR",
  };
}

let seq = 0;
const uid = (p: string) => `${p}_${TAG.replace(/[^a-z0-9]/gi, "").slice(-6)}${(++seq).toString(36)}`;

function installNetworkDefaults(): void {
  net.getConnectCreds.mockImplementation(
    async (orgId: string) => net.creds.get(orgId) ?? { ok: false, reason: "NOT_CONNECTED" }
  );
  net.createConnectedOrder.mockImplementation(async (_c: unknown, input: { amountPaise: number; receipt: string }) => ({
    ok: true,
    value: { id: uid("order"), amountPaise: input.amountPaise, currency: "INR", receipt: input.receipt, status: "created" },
  }));
  net.fetchConnectedPayment.mockImplementation(async (_c: unknown, paymentId: string) => {
    const raw = net.payments.get(paymentId);
    return raw
      ? { ok: true, value: toPayment(raw) }
      : { ok: false, reason: "NOT_FOUND", status: 404, message: "Payment not found" };
  });
  net.captureConnectedPayment.mockImplementation(async (_c: unknown, input: { paymentId: string }) => {
    const raw = net.payments.get(input.paymentId);
    if (!raw) return { ok: false, reason: "NOT_FOUND", status: 404, message: "Payment not found" };
    raw.status = "captured";
    return { ok: true, value: toPayment(raw) };
  });
  net.fetchConnectedOrderPayments.mockImplementation(async (_c: unknown, orderId: string) => {
    await net.beforeLookup.get(orderId)?.();
    return { ok: true, value: (net.orderPayments.get(orderId) ?? []).map((id) => toPayment(net.payments.get(id)!)) };
  });
  net.fetchRazorpayOrderPayments.mockImplementation(async (orderId: string) => {
    if (net.platformLookupFails.has(orderId)) {
      return { ok: false, reason: "REQUEST_FAILED", message: "gateway unreachable" };
    }
    await net.beforeLookup.get(orderId)?.();
    return { ok: true, value: (net.orderPayments.get(orderId) ?? []).map((id) => toPayment(net.payments.get(id)!)) };
  });
  net.fetchRazorpayPayment.mockImplementation(async (paymentId: string) => {
    const raw = net.payments.get(paymentId);
    return raw ? { ok: true, value: toPayment(raw) } : { ok: false, reason: "NOT_FOUND", message: "Payment not found" };
  });
  net.createConnectedRefund.mockImplementation(async (_c: unknown, input: { paymentId: string; amountPaise: number }) => ({
    ok: true,
    value: { id: uid("rfnd"), paymentId: input.paymentId, amountPaise: input.amountPaise, currency: "INR", status: "pending", speed: null },
  }));
  net.createRazorpayRefund.mockImplementation(async (input: { paymentId: string; amountPaise: number }) => ({
    ok: true,
    value: { id: uid("rfndp"), paymentId: input.paymentId, amountPaise: input.amountPaise, currency: "INR", status: "pending", speed: null },
  }));
  net.createRazorpayOrder.mockImplementation(async () => {
    throw new Error("createRazorpayOrder must not be reached in this file");
  });
}

// ── Fixtures ────────────────────────────────────────────────────────────────

let prisma: PrismaClient;
let checkout: typeof import("@/lib/checkout");
let refunds: typeof import("@/lib/refunds");
let reconcile: typeof import("@/lib/reconcile");
let events: typeof import("@/lib/razorpay-webhook-events");
const orgIds: string[] = [];

const BUYER = { name: "Review Buyer", email: "review.buyer@example.test", phone: "9876543210" };
const PUBLIC_TOKEN = "rzp_test_oauth_ReviewFixture01";
const PLATFORM_KEY_SECRET = "platform_key_secret_for_review_tests";

async function makeOrg(): Promise<string> {
  // A fresh id per call, not a counter: the concurrency test builds its fixtures in parallel.
  const slug = `${TAG}-${uid("o").toLowerCase().replace(/[^a-z0-9-]/g, "")}`;
  const org = await prisma.organization.create({
    data: { name: slug, slug, platformFeeBps: 300, platformFeeFlatPaise: 300, feeBearer: "BUYER" },
    select: { id: true },
  });
  orgIds.push(org.id);
  return org.id;
}

async function connect(orgId: string, accountId: string, opts: { revoked?: boolean } = {}): Promise<void> {
  const data = {
    accountId,
    mode: "test",
    publicToken: PUBLIC_TOKEN,
    accessTokenEnc: opts.revoked ? null : "v1:fixture:fixture:fixture",
    refreshTokenEnc: opts.revoked ? null : "v1:fixture:fixture:fixture",
    accessExpiresAt: new Date(Date.now() + 60 * 86_400_000),
    refreshExpiresAt: new Date(Date.now() + 170 * 86_400_000),
    connectedByAdminId: "adm_fixture",
    revokedAt: opts.revoked ? new Date() : null,
  };
  await prisma.razorpayConnection.upsert({ where: { orgId }, create: { orgId, ...data }, update: data });
  net.creds.set(
    orgId,
    opts.revoked
      ? { ok: false, reason: "NOT_CONNECTED" }
      : ({ ok: true, accountId, publicToken: PUBLIC_TOKEN, accessToken: "fixture-access", mode: "test" } satisfies ConnectCreds)
  );
}

async function makeEvent(orgId: string, paymentMode: PaymentMode) {
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Review fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      paymentMode,
    },
    select: { id: true },
  });
  const tier = await prisma.ticketType.create({
    data: { eventId: event.id, name: "General", pricePaise: 50_000, quantityTotal: 20, maxPerOrder: 10 },
    select: { id: true },
  });
  return { eventId: event.id, tierId: tier.id };
}

type Fx = {
  orgId: string;
  accountId: string | null;
  tierId: string;
  orderId: string;
  totalPaise: number;
  razorpayOrderId: string;
  rail: "RAZORPAY_CONNECT" | "GATEWAY";
};

/** A PENDING connected order with its Razorpay order attached in the host's account. */
async function connectedOrder(quantity = 1): Promise<Fx> {
  const orgId = await makeOrg();
  const accountId = uid("acc");
  await connect(orgId, accountId);
  const { eventId, tierId } = await makeEvent(orgId, "RAZORPAY_CONNECT");
  const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity }] });
  if (!created.ok) throw new Error(`fixture order refused: ${created.reason}`);
  const attached = await checkout.attachRazorpayOrder(created.order.id);
  if (!attached.ok) throw new Error(`fixture attach refused: ${attached.reason}`);
  return {
    orgId,
    accountId,
    tierId,
    orderId: created.order.id,
    totalPaise: created.order.money.totalPaise,
    razorpayOrderId: attached.razorpayOrderId,
    rail: "RAZORPAY_CONNECT",
  };
}

/** A PENDING GATEWAY (platform) order with a platform Razorpay order id. */
async function gatewayOrder(quantity = 1): Promise<Fx> {
  const orgId = await makeOrg();
  const { eventId, tierId } = await makeEvent(orgId, "GATEWAY");
  const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity }] });
  if (!created.ok) throw new Error(`fixture order refused: ${created.reason}`);
  const razorpayOrderId = uid("order");
  await prisma.order.update({ where: { id: created.order.id }, data: { razorpayOrderId } });
  return {
    orgId,
    accountId: null,
    tierId,
    orderId: created.order.id,
    totalPaise: created.order.money.totalPaise,
    razorpayOrderId,
    rail: "GATEWAY",
  };
}

function gatewayPayment(razorpayOrderId: string, amount: number, status: "captured" | "authorized" | "failed"): string {
  const id = uid("pay");
  net.payments.set(id, { id, order_id: razorpayOrderId, amount, status, method: "upi", fee: 1_180, currency: "INR" });
  net.orderPayments.set(razorpayOrderId, [...(net.orderPayments.get(razorpayOrderId) ?? []), id]);
  return id;
}

function paymentEvent(type: "payment.failed" | "payment.captured", fx: Fx, paymentId: string) {
  const raw = net.payments.get(paymentId)!;
  return {
    event: type,
    ...(fx.accountId ? { account_id: fx.accountId } : {}),
    payload: { payment: { entity: { ...raw, status: type === "payment.failed" ? "failed" : "captured" } } },
  };
}

function scopeOf(fx: Fx) {
  return fx.rail === "RAZORPAY_CONNECT"
    ? ({ kind: "account", accountId: fx.accountId! } as const)
    : ({ kind: "platform" } as const);
}

async function orderRow(orderId: string) {
  return prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, razorpayPaymentId: true, deliveryError: true, refundedPaise: true },
  });
}

async function refundsFor(orderId: string) {
  return prisma.refund.findMany({
    where: { orderId },
    select: { id: true, status: true, amountPaise: true, reason: true, error: true, requestKey: true },
  });
}

async function tier(tierId: string) {
  return prisma.ticketType.findUniqueOrThrow({ where: { id: tierId }, select: { quantityHeld: true, quantitySold: true } });
}

// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RAW_DATABASE_URL)("Razorpay Connect review findings (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    refunds = await import("@/lib/refunds");
    reconcile = await import("@/lib/reconcile");
    events = await import("@/lib/razorpay-webhook-events");
    await prisma.$queryRaw`SELECT 1`;
  }, 120_000);

  beforeEach(() => {
    vi.clearAllMocks();
    net.beforeLookup.clear();
    net.platformLookupFails.clear();
    installNetworkDefaults();
    // The platform key pair, as a fixture: every network function it would reach is mocked above.
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_ReviewFixture");
    vi.stubEnv("RAZORPAY_KEY_SECRET", PLATFORM_KEY_SECRET);
    checkout.setOrderDeliveryHandler(async () => ({ ok: true, recipients: [BUYER.email] }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    checkout.setOrderDeliveryHandler(null);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma?.$disconnect();
  }, 60_000);

  // ── Finding 2 ────────────────────────────────────────────────────────────────

  describe("finding 2: a successful retry after payment.failed is escalated, never dropped", () => {
    it.each(["RAZORPAY_CONNECT", "GATEWAY"] as const)(
      "%s: failed attempt cancels, captured retry records the payment and queues ONE full refund; a replay adds nothing",
      async (rail) => {
        const fx = rail === "RAZORPAY_CONNECT" ? await connectedOrder(2) : await gatewayOrder(2);
        const failedPay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "failed");
        const retryPay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured");

        await events.handleRazorpayEvent(scopeOf(fx), "payment.failed", paymentEvent("payment.failed", fx, failedPay));
        expect((await orderRow(fx.orderId)).status).toBe("FAILED");
        expect(await tier(fx.tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });

        await events.handleRazorpayEvent(scopeOf(fx), "payment.captured", paymentEvent("payment.captured", fx, retryPay));
        // and the same delivery again (a Razorpay retry), plus the other confirm path
        await events.handleRazorpayEvent(scopeOf(fx), "payment.captured", paymentEvent("payment.captured", fx, retryPay));

        const order = await orderRow(fx.orderId);
        expect(order.status).toBe("FAILED");
        expect(order.razorpayPaymentId).toBe(retryPay);
        expect(order.deliveryError).toMatch(/^PAYMENT_UNFULFILLABLE: ORDER_NOT_PAYABLE/);
        const queued = await refundsFor(fx.orderId);
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({ status: "PENDING", amountPaise: fx.totalPaise });
        // Nothing minted, no seat sold, nothing counted as refunded against a ticket.
        expect(await prisma.ticket.count({ where: { orderId: fx.orderId } })).toBe(0);
        expect(await tier(fx.tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
        expect(order.refundedPaise).toBe(0);

        // The refund goes back through the rail that took the money (trap 2).
        const processed = await refunds.processRefund(queued[0].id);
        expect(processed.outcome).toBe("ISSUED");
        if (rail === "RAZORPAY_CONNECT") {
          expect(net.createRazorpayRefund).not.toHaveBeenCalled();
          expect(net.createConnectedRefund).toHaveBeenCalledTimes(1);
          expect(net.createConnectedRefund.mock.calls[0][0]).toMatchObject({ accountId: fx.accountId });
          expect(net.createConnectedRefund.mock.calls[0][1]).toMatchObject({ paymentId: retryPay, amountPaise: fx.totalPaise });
        } else {
          expect(net.createConnectedRefund).not.toHaveBeenCalled();
          expect(net.createRazorpayRefund).toHaveBeenCalledWith(expect.objectContaining({ paymentId: retryPay, amountPaise: fx.totalPaise }));
        }
      }
    );

    it("RAZORPAY_CONNECT: the client confirm on a cancelled order escalates too", async () => {
      const fx = await connectedOrder();
      const pay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
      await checkout.cancelPendingOrder(fx.orderId, { status: "FAILED", reason: "Payment failed" });

      const result = await checkout.confirmConnectedPayment({ orderId: fx.orderId, razorpayOrderId: fx.razorpayOrderId, razorpayPaymentId: pay });
      expect(result.ok).toBe(true);
      if (!result.ok || result.paid.ok) throw new Error("expected an escalated refusal");
      expect(result.paid.reason).toBe("ORDER_NOT_PAYABLE");
      expect(result.paid.escalation?.refundId).toBeTruthy();
      expect(await refundsFor(fx.orderId)).toHaveLength(1);
    });

    it("GATEWAY: POST /api/checkout/confirm on a cancelled order answers 409 with refundQueued", async () => {
      const route = await import("@/app/api/checkout/confirm/route");
      const fx = await gatewayOrder();
      const pay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
      await checkout.cancelPendingOrder(fx.orderId, { status: "FAILED", reason: "Payment failed" });
      const signature = crypto.createHmac("sha256", PLATFORM_KEY_SECRET).update(`${fx.razorpayOrderId}|${pay}`).digest("hex");

      const res = await route.POST(
        new Request("http://localhost/api/checkout/confirm", {
          method: "POST",
          headers: { "content-type": "application/json", "x-real-ip": `10.77.${seq % 250}.${(seq * 3) % 250}` },
          body: JSON.stringify({ orderId: fx.orderId, razorpay_order_id: fx.razorpayOrderId, razorpay_payment_id: pay, razorpay_signature: signature }),
        }) as unknown as NextRequest
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ success: false, reason: "ORDER_NOT_PAYABLE", refundQueued: true });
      expect((await orderRow(fx.orderId)).razorpayPaymentId).toBe(pay);
      expect(await refundsFor(fx.orderId)).toHaveLength(1);
    });

    it.each(["RAZORPAY_CONNECT", "GATEWAY"] as const)(
      "%s reconcile: an order cancelled between the sweep's read and its claim is escalated (TOCTOU)",
      async (rail) => {
        const fx = rail === "RAZORPAY_CONNECT" ? await connectedOrder() : await gatewayOrder();
        const pay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
        // The sweep has already selected this PENDING order; the cancel lands while it asks Razorpay.
        net.beforeLookup.set(fx.razorpayOrderId, async () => {
          await checkout.cancelPendingOrder(fx.orderId, { status: "FAILED", reason: "Payment failed" });
        });

        const result = await reconcile.reconcileOrders({
          paymentGraceMs: 0,
          skip: {
            payments: rail !== "GATEWAY",
            connectedPayments: rail !== "RAZORPAY_CONNECT",
            deliveries: true,
            upiClaims: true,
            abandonedPromos: true,
            connectionRenewal: true,
          },
        });

        expect(result.alerts.some((a) => a.orderId === fx.orderId && a.kind === "PAYMENT_UNFULFILLABLE" && /refund .* queued/.test(a.detail))).toBe(true);
        expect((await orderRow(fx.orderId)).razorpayPaymentId).toBe(pay);
        expect(await refundsFor(fx.orderId)).toHaveLength(1);
        expect(await prisma.ticket.count({ where: { orderId: fx.orderId } })).toBe(0);
      }
    );

    it("concurrency: payment.failed racing captured confirmations never leaves money unrecorded or a seat oversold", async () => {
      // For each order, a cancel and three captured confirmations (webhook, client, replay) race.
      // Exactly two outcomes are acceptable, and the invariant is checked on every order:
      //   PAID   — one ticket batch, seats sold, NO refund;
      //   FAILED — no ticket, no seat, the payment recorded and exactly ONE full refund.
      const fxs = await Promise.all(Array.from({ length: 8 }, () => connectedOrder(2)));
      const pays = fxs.map((fx) => gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured"));

      await Promise.all(
        fxs.flatMap((fx, i) => {
          const paid = () =>
            checkout.markOrderPaid({
              orderId: fx.orderId,
              reason: "WEBHOOK",
              payment: { razorpayPaymentId: pays[i], amountPaise: fx.totalPaise },
              paymentCaptured: true,
              fulfill: false,
            });
          // Staggered 0–56 ms so the cancel lands at different points of `markOrderPaid()`:
          // before its status read, between that read and the claim (the lost-claim path), and
          // after the commit. A bare cancel is one cheap UPDATE and would otherwise always win.
          const cancel = async () => {
            await new Promise((r) => setTimeout(r, i * 8));
            return checkout.cancelPendingOrder(fx.orderId, { status: "FAILED", reason: "Payment failed" });
          };
          return [cancel(), paid(), paid(), paid()];
        })
      );

      const outcomes = { PAID: 0, FAILED: 0 };
      for (const [i, fx] of fxs.entries()) {
        const order = await orderRow(fx.orderId);
        const tickets = await prisma.ticket.count({ where: { orderId: fx.orderId } });
        const queued = await refundsFor(fx.orderId);
        const t = await tier(fx.tierId);
        if (order.status === "PAID") {
          outcomes.PAID += 1;
          expect(tickets).toBe(2);
          expect(t).toEqual({ quantityHeld: 0, quantitySold: 2 });
          expect(queued).toHaveLength(0);
        } else {
          outcomes.FAILED += 1;
          expect(order.status).toBe("FAILED");
          expect(tickets).toBe(0);
          expect(t).toEqual({ quantityHeld: 0, quantitySold: 0 });
          expect(order.razorpayPaymentId).toBe(pays[i]);
          expect(queued).toHaveLength(1);
          expect(queued[0].amountPaise).toBe(fx.totalPaise);
        }
      }
      expect(outcomes.PAID + outcomes.FAILED).toBe(fxs.length);
      // Which side won is up to Postgres; printed so a run shows both branches were exercised.
      console.info(`[race] cancel vs captured confirm, 8 orders: ${JSON.stringify(outcomes)}`);
    });

    it("a payment that was never captured (no flag) on a cancelled order still writes nothing", async () => {
      const fx = await connectedOrder();
      await checkout.cancelPendingOrder(fx.orderId, { status: "FAILED", reason: "Payment failed" });
      const result = await checkout.markOrderPaid({
        orderId: fx.orderId,
        reason: "MANUAL",
        payment: { razorpayPaymentId: "pay_NotVerified01" },
      });
      expect(result.ok ? null : result.reason).toBe("ORDER_NOT_PAYABLE");
      expect(result.ok ? undefined : result.escalation).toBeUndefined();
      expect((await orderRow(fx.orderId)).razorpayPaymentId).toBeNull();
      expect(await refundsFor(fx.orderId)).toHaveLength(0);
    });
  });

  // ── Finding 3 ────────────────────────────────────────────────────────────────

  describe("finding 3: an acknowledged offline refund on a connected order can never auto-execute", () => {
    async function paidConnected() {
      const fx = await connectedOrder(2);
      const pay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
      const confirmed = await checkout.confirmConnectedPayment({ orderId: fx.orderId, razorpayOrderId: fx.razorpayOrderId, razorpayPaymentId: pay });
      if (!confirmed.ok || !confirmed.paid.ok) throw new Error("fixture payment did not confirm");
      return { ...fx, pay };
    }

    it("written terminal at queue time, so a RECONNECT to the paying account does not send it a second time", async () => {
      const fx = await paidConnected();
      await connect(fx.orgId, uid("acc")); // a different account: the original is unreachable
      const tickets = await prisma.ticket.findMany({ where: { orderId: fx.orderId }, select: { id: true } });
      const queued = await refunds.voidAndQueueRefund({
        orgId: fx.orgId,
        orderId: fx.orderId,
        ticketIds: tickets.map((t) => t.id),
        requestKey: uid("rk"),
        acknowledgeOfflineRefund: true,
      });
      if (!queued.ok) throw new Error(queued.reason);
      expect(queued.refund.status).toBe("FAILED");

      // The organizer refunds from the Razorpay dashboard as told... then reconnects the original.
      await connect(fx.orgId, fx.accountId!);
      const processed = await refunds.processRefund(queued.refund.id);
      expect(processed.outcome).toBe("ALREADY_SETTLED");
      expect(net.createConnectedRefund).not.toHaveBeenCalled();
      expect(net.createRazorpayRefund).not.toHaveBeenCalled();

      // And the by-hand settlement is still accepted.
      const marked = await refunds.recordOfflinePayout({ orgId: fx.orgId, refundId: queued.refund.id, payoutReference: "rfnd_ByHand0001" });
      expect(marked.ok).toBe(true);
    });

    it("a refund 400 sets no ACCOUNT (KYC) flag; a refund 403 still does", async () => {
      const fx = await paidConnected();
      const tickets = await prisma.ticket.findMany({ where: { orderId: fx.orderId }, select: { id: true } });
      const queued = await refunds.voidAndQueueRefund({ orgId: fx.orgId, orderId: fx.orderId, ticketIds: [tickets[0].id], requestKey: uid("rk") });
      if (!queued.ok) throw new Error(queued.reason);

      net.createConnectedRefund.mockResolvedValueOnce({ ok: false, reason: "REQUEST_FAILED", status: 400, message: "The refund amount exceeds the amount left" });
      expect((await refunds.processRefund(queued.refund.id)).outcome).toBe("DEFERRED");
      expect(net.recordIssue).not.toHaveBeenCalled();

      net.createConnectedRefund.mockResolvedValueOnce({ ok: false, reason: "REQUEST_FAILED", status: 403, message: "Account not activated" });
      expect((await refunds.processRefund(queued.refund.id)).outcome).toBe("DEFERRED");
      expect(net.recordIssue).toHaveBeenCalledWith(fx.orgId, "ACCOUNT");
    });
  });

  // ── Finding 9 ────────────────────────────────────────────────────────────────

  it("finding 9: a connected refund that timed out and then falls offline tells the organizer to look for it first", async () => {
    const fx = await connectedOrder(1);
    const pay = gatewayPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
    const confirmed = await checkout.confirmConnectedPayment({ orderId: fx.orderId, razorpayOrderId: fx.razorpayOrderId, razorpayPaymentId: pay });
    if (!confirmed.ok || !confirmed.paid.ok) throw new Error("fixture payment did not confirm");
    const tickets = await prisma.ticket.findMany({ where: { orderId: fx.orderId }, select: { id: true } });
    const queued = await refunds.voidAndQueueRefund({ orgId: fx.orgId, orderId: fx.orderId, ticketIds: tickets.map((t) => t.id), requestKey: uid("rk") });
    if (!queued.ok) throw new Error(queued.reason);

    // First attempt: sent, no answer (timeout). Razorpay may have created it.
    net.createConnectedRefund.mockResolvedValueOnce({ ok: false, reason: "REQUEST_FAILED", status: null, message: "Request timed out" });
    expect((await refunds.processRefund(queued.refund.id)).outcome).toBe("DEFERRED");
    // The request carried the note the organizer is about to be told to search for.
    expect(net.createConnectedRefund.mock.calls[0][1]).toMatchObject({ notes: expect.objectContaining({ refundId: queued.refund.id }) });

    // The host disconnects before the next drain.
    await connect(fx.orgId, fx.accountId!, { revoked: true });
    const processed = await refunds.processRefund(queued.refund.id);
    expect(processed).toMatchObject({ outcome: "FAILED", retryable: false });
    expect(processed.message).toContain(`refundId=${queued.refund.id}`);
    expect(processed.message).toMatch(/may already have gone through/);
    const row = await prisma.refund.findUniqueOrThrow({ where: { id: queued.refund.id }, select: { error: true } });
    expect(row.error).toContain(`refundId=${queued.refund.id}`);
  });

  // ── Finding 5 ────────────────────────────────────────────────────────────────

  describe("finding 5: reconcile never cancels an order whose payment state it just failed to learn", () => {
    async function abandonWithPromo(fx: Fx) {
      const promo = await prisma.promoCode.create({
        data: {
          orgId: fx.orgId,
          eventId: (await prisma.order.findUniqueOrThrow({ where: { id: fx.orderId }, select: { eventId: true } })).eventId,
          code: `RV${uid("p").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(-10)}`,
          type: "PERCENT",
          valueBps: 1_000,
          maxRedemptions: 5,
          redemptions: 1,
        },
        select: { id: true },
      });
      await prisma.order.update({ where: { id: fx.orderId }, data: { promoCodeId: promo.id } });
      await prisma.hold.updateMany({ where: { orderId: fx.orderId }, data: { expiresAt: new Date(Date.now() - 2 * 3_600_000) } });
      return promo.id;
    }

    const SWEEPS = { deliveries: true, upiClaims: true, connectionRenewal: true } as const;

    it("RAZORPAY_CONNECT: no usable connection -> skipped by recovery AND left alone by the promo sweep", async () => {
      const fx = await connectedOrder();
      const promoId = await abandonWithPromo(fx);
      net.creds.set(fx.orgId, { ok: false, reason: "REFRESH_FAILED" });

      const result = await reconcile.reconcileOrders({ paymentGraceMs: 0, skip: { payments: true, ...SWEEPS } });
      expect(result.alerts.some((a) => a.orderId === fx.orderId && a.kind === "CONNECTED_ACCOUNT_UNAVAILABLE")).toBe(true);
      expect((await orderRow(fx.orderId)).status).toBe("PENDING");
      expect((await prisma.promoCode.findUniqueOrThrow({ where: { id: promoId } })).redemptions).toBe(1);

      // Control: once the payment state is known (connected, nothing captured), the sweep releases it.
      net.creds.set(fx.orgId, { ok: true, accountId: fx.accountId!, publicToken: PUBLIC_TOKEN, accessToken: "fixture-access", mode: "test" });
      await reconcile.reconcileOrders({ paymentGraceMs: 0, skip: { payments: true, ...SWEEPS } });
      expect((await orderRow(fx.orderId)).status).toBe("CANCELLED");
      expect((await prisma.promoCode.findUniqueOrThrow({ where: { id: promoId } })).redemptions).toBe(0);
    });

    it("GATEWAY: a failed platform lookup -> left alone by the promo sweep on the same tick", async () => {
      const fx = await gatewayOrder();
      const promoId = await abandonWithPromo(fx);
      net.platformLookupFails.add(fx.razorpayOrderId);

      const result = await reconcile.reconcileOrders({ paymentGraceMs: 0, skip: { connectedPayments: true, ...SWEEPS } });
      expect(result.alerts.some((a) => a.orderId === fx.orderId && a.kind === "GATEWAY_LOOKUP_FAILED")).toBe(true);
      expect((await orderRow(fx.orderId)).status).toBe("PENDING");
      expect((await prisma.promoCode.findUniqueOrThrow({ where: { id: promoId } })).redemptions).toBe(1);
    });
  });

  // ── Finding 6 ────────────────────────────────────────────────────────────────

  describe("finding 6: a TEST-mode connection cannot take payments on a production deploy", () => {
    it("attachRazorpayOrder refuses (a buyer-facing GATEWAY_NOT_CONNECTED) and creates no Razorpay order", async () => {
      const orgId = await makeOrg();
      const accountId = uid("acc");
      await connect(orgId, accountId);
      const { eventId, tierId } = await makeEvent(orgId, "RAZORPAY_CONNECT");
      const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity: 1 }] });
      if (!created.ok) throw new Error(created.reason);

      vi.stubEnv("NODE_ENV", "production");
      const refused = await checkout.attachRazorpayOrder(created.order.id);
      expect(refused).toMatchObject({ ok: false, reason: "GATEWAY_NOT_CONNECTED", message: expect.stringMatching(/test mode/) });
      expect(net.createConnectedOrder).not.toHaveBeenCalled();

      // And a fresh cart is refused before any seat is held.
      const again = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity: 1 }] });
      expect(again.ok ? null : again.reason).toBe("GATEWAY_NOT_CONNECTED");
      expect((await tier(tierId)).quantityHeld).toBe(1); // only the first cart's seat

      // The deliberate override (a staging build with NODE_ENV=production).
      vi.stubEnv("ALLOW_TEST_RAZORPAY_IN_PROD", "1");
      expect((await checkout.attachRazorpayOrder(created.order.id)).ok).toBe(true);
    });

    it("outside production a test-mode connection is the normal case and is not refused", async () => {
      const fx = await connectedOrder();
      expect(fx.razorpayOrderId).toBeTruthy();
    });
  });
});
