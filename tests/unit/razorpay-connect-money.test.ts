import type { PaymentMode, PrismaClient } from "@prisma/client";
import type { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectCreds } from "@/lib/razorpay-connect";
import type { RazorpayPayment } from "@/lib/razorpay";

/**
 * The `RAZORPAY_CONNECT` money path (PLAN-RAZORPAY-CONNECT.md T3), against a REAL Postgres.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:55987/eventsforge DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/razorpay-connect-money.test.ts --hookTimeout=120000 --testTimeout=30000
 *
 * No `DATABASE_URL` -> skipped (CLAUDE.md "Testing").
 *
 * What is real and what is not:
 *
 *   - REAL: Postgres, every conditional UPDATE, `takeHold()` / `consumeHold()`, `markOrderPaid()`,
 *     the refund void-and-queue transaction, the reconcile queries, `getConnectionStatus()` (a row
 *     read). The races below are real `Promise.all`s against Postgres.
 *   - MOCKED: the network. `getConnectCreds()` (it decrypts and may call Razorpay's token
 *     endpoint) and every Razorpay HTTP function. The mocks are keyed by org / order / payment
 *     id so a concurrently running test file's rows can never be "paid" by this file's fixtures.
 *
 * The two traps this rail exists to avoid each have a test that fails without the fix:
 *   trap 1  the fee  — `checkout.test.ts` ("only the GATEWAY rail collects a platform fee") and
 *           the createPendingOrder test here, against a 300/300 BUYER org;
 *   trap 2  refunds  — "a connected refund never calls the platform-key client".
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `rzc-money-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "20");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

// ── Network mocks ───────────────────────────────────────────────────────────

const net = vi.hoisted(() => ({
  /** orgId -> what getConnectCreds answers. Absent -> NOT_CONNECTED. */
  creds: new Map<string, unknown>(),
  /** paymentId -> Razorpay's record in the host account. */
  payments: new Map<string, Record<string, unknown>>(),
  /** razorpayOrderId -> payment ids in the host account. */
  orderPayments: new Map<string, string[]>(),
  /** When set, captureConnectedPayment flips authorized -> captured. */
  captureWorks: true,
  createOrderFailure: null as null | { status: number | null; message: string },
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
    currency: (raw.currency as string) ?? null,
  };
}

let seq = 0;
const uid = (p: string) => `${p}_${TAG.replace(/[^a-z0-9]/gi, "").slice(-6)}${(++seq).toString(36)}`;

function installNetworkDefaults(): void {
  net.getConnectCreds.mockImplementation(
    async (orgId: string) => net.creds.get(orgId) ?? { ok: false, reason: "NOT_CONNECTED" }
  );
  net.createConnectedOrder.mockImplementation(
    async (_c: unknown, input: { amountPaise: number; receipt: string }) => {
      if (net.createOrderFailure) {
        return { ok: false, reason: "REQUEST_FAILED", ...net.createOrderFailure };
      }
      return {
        ok: true,
        value: { id: uid("order"), amountPaise: input.amountPaise, currency: "INR", receipt: input.receipt, status: "created" },
      };
    }
  );
  net.fetchConnectedPayment.mockImplementation(async (_c: unknown, paymentId: string) => {
    const raw = net.payments.get(paymentId);
    return raw
      ? { ok: true, value: toPayment(raw) }
      : { ok: false, reason: "NOT_FOUND", status: 404, message: "Payment not found" };
  });
  net.captureConnectedPayment.mockImplementation(async (_c: unknown, input: { paymentId: string }) => {
    const raw = net.payments.get(input.paymentId);
    if (!raw) return { ok: false, reason: "NOT_FOUND", status: 404, message: "Payment not found" };
    if (net.captureWorks) raw.status = "captured";
    return { ok: true, value: toPayment(raw) };
  });
  net.fetchConnectedOrderPayments.mockImplementation(async (_c: unknown, orderId: string) => ({
    ok: true,
    value: (net.orderPayments.get(orderId) ?? []).map((id) => toPayment(net.payments.get(id)!)),
  }));
  net.createConnectedRefund.mockImplementation(
    async (_c: unknown, input: { paymentId: string; amountPaise: number }) => ({
      ok: true,
      value: { id: uid("rfnd"), paymentId: input.paymentId, amountPaise: input.amountPaise, currency: "INR", status: "pending", speed: null },
    })
  );
  // The platform-key clients. Never legitimately reached on this rail; answering would hide it.
  net.createRazorpayRefund.mockImplementation(async () => {
    throw new Error("createRazorpayRefund (PLATFORM keys) must never be called for a connected order");
  });
  net.createRazorpayOrder.mockImplementation(async () => {
    throw new Error("createRazorpayOrder (PLATFORM keys) must never be called for a connected order");
  });
}

// ── Fixtures ────────────────────────────────────────────────────────────────

let prisma: PrismaClient;
let checkout: typeof import("@/lib/checkout");
let refunds: typeof import("@/lib/refunds");
let reconcile: typeof import("@/lib/reconcile");
let constants: typeof import("@/lib/constants");
const orgIds: string[] = [];

const BUYER = { name: "Connect Buyer", email: "connect.buyer@example.test", phone: "9876543210" };
const PUBLIC_TOKEN = "rzp_test_oauth_ConnectFixture01";

async function makeOrg(): Promise<string> {
  const slug = `${TAG}-${orgIds.length}`;
  // 300 bps + ₹3 flat, BUYER bearing — the configuration that produced the 2026-08-27 UPI
  // overcharge. Every fee assertion on this rail is made against it.
  const org = await prisma.organization.create({
    data: {
      name: slug,
      slug,
      platformFeeBps: 300,
      platformFeeFlatPaise: 300,
      feeBearer: "BUYER",
      defaultPaymentMode: "RAZORPAY_CONNECT",
    },
    select: { id: true },
  });
  orgIds.push(org.id);
  return org.id;
}

/** A connection row as T2 stores it. The token columns are opaque here; nothing decrypts them. */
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

async function makeEvent(
  orgId: string,
  opts: { paymentMode?: PaymentMode; pricePaise?: number; quantityTotal?: number } = {}
): Promise<{ eventId: string; tierId: string }> {
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Connect fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      // Stated, never inherited (CLAUDE.md, fixture rule).
      paymentMode: opts.paymentMode ?? "RAZORPAY_CONNECT",
    },
    select: { id: true },
  });
  const tier = await prisma.ticketType.create({
    data: {
      eventId: event.id,
      name: "General",
      pricePaise: opts.pricePaise ?? 50_000,
      quantityTotal: opts.quantityTotal ?? 20,
      maxPerOrder: 10,
    },
    select: { id: true },
  });
  return { eventId: event.id, tierId: tier.id };
}

async function tier(tierId: string) {
  return prisma.ticketType.findUniqueOrThrow({
    where: { id: tierId },
    select: { quantityHeld: true, quantitySold: true, quantityTotal: true },
  });
}

/** A PENDING connected order with its Razorpay order attached in `accountId`. */
async function attachedOrder(quantity = 1) {
  const orgId = await makeOrg();
  const accountId = uid("acc");
  await connect(orgId, accountId);
  const { eventId, tierId } = await makeEvent(orgId);
  const created = await checkout.createPendingOrder({
    eventId,
    buyer: BUYER,
    items: [{ ticketTypeId: tierId, quantity }],
  });
  if (!created.ok) throw new Error(`fixture order refused: ${created.reason}`);
  const attached = await checkout.attachRazorpayOrder(created.order.id);
  if (!attached.ok) throw new Error(`fixture attach refused: ${attached.reason}`);
  return {
    orgId,
    accountId,
    eventId,
    tierId,
    orderId: created.order.id,
    totalPaise: created.order.money.totalPaise,
    razorpayOrderId: attached.razorpayOrderId,
  };
}

/** Put a payment in the host account against a Razorpay order. */
function hostPayment(razorpayOrderId: string, amount: number, status: "captured" | "authorized", currency = "INR"): string {
  const id = uid("pay");
  net.payments.set(id, { id, order_id: razorpayOrderId, amount, status, method: "upi", fee: 1_180, currency });
  net.orderPayments.set(razorpayOrderId, [...(net.orderPayments.get(razorpayOrderId) ?? []), id]);
  return id;
}

async function ticketCount(orderId: string): Promise<number> {
  return prisma.ticket.count({ where: { orderId } });
}

/** A PAID connected order, paid through `confirmConnectedPayment()`. */
async function paidOrder() {
  const fx = await attachedOrder(2);
  const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
  const confirmed = await checkout.confirmConnectedPayment({
    orderId: fx.orderId,
    razorpayOrderId: fx.razorpayOrderId,
    razorpayPaymentId: paymentId,
  });
  if (!confirmed.ok || !confirmed.paid.ok) throw new Error("fixture payment did not confirm");
  return { ...fx, paymentId };
}

/** Refund every ticket on the order: the ordinary "cancel my booking" refund. */
async function fullRefund(fx: { orgId: string; orderId: string }, acknowledgeOfflineRefund = false) {
  const tickets = await prisma.ticket.findMany({ where: { orderId: fx.orderId }, select: { id: true } });
  return refunds.voidAndQueueRefund({
    orgId: fx.orgId,
    orderId: fx.orderId,
    ticketIds: tickets.map((t) => t.id),
    requestKey: uid("rk"),
    ...(acknowledgeOfflineRefund ? { acknowledgeOfflineRefund: true } : {}),
  });
}

const SWEEP_ONLY_CONNECTED = {
  paymentGraceMs: 0,
  skip: {
    payments: true,
    deliveries: true,
    upiClaims: true,
    abandonedPromos: true,
    connectionRenewal: true,
  },
} as const;

// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RAW_DATABASE_URL)("RAZORPAY_CONNECT money path (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    refunds = await import("@/lib/refunds");
    reconcile = await import("@/lib/reconcile");
    constants = await import("@/lib/constants");
    await prisma.$queryRaw`SELECT 1`;
  }, 120_000);

  beforeEach(() => {
    vi.clearAllMocks();
    net.captureWorks = true;
    net.createOrderFailure = null;
    installNetworkDefaults();
    // No email: a delivery that "succeeds" without the network.
    checkout.setOrderDeliveryHandler(async () => ({ ok: true, recipients: [BUYER.email] }));
  });

  afterEach(() => {
    checkout.setOrderDeliveryHandler(null);
  });

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma?.$disconnect();
  }, 60_000);

  // ── createPendingOrder ────────────────────────────────────────────────────

  describe("createPendingOrder", () => {
    it("refuses a paid connected cart with no connection BEFORE holding a seat", async () => {
      const orgId = await makeOrg();
      const { eventId, tierId } = await makeEvent(orgId);

      const result = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
      });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe("GATEWAY_NOT_CONNECTED");
      // The absence of work: no seat taken, no order written.
      expect((await tier(tierId)).quantityHeld).toBe(0);
      expect(await prisma.order.count({ where: { eventId } })).toBe(0);
    });

    it("refuses when the connection was revoked", async () => {
      const orgId = await makeOrg();
      await connect(orgId, uid("acc"), { revoked: true });
      const { eventId, tierId } = await makeEvent(orgId);

      const result = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(result.ok ? null : result.reason).toBe("GATEWAY_NOT_CONNECTED");
      expect((await tier(tierId)).quantityHeld).toBe(0);
    });

    it("with a live connection: no platform fee on a 300/300 BUYER org, snapshot 0, gateway hold TTL", async () => {
      const orgId = await makeOrg();
      await connect(orgId, uid("acc"));
      const { eventId, tierId } = await makeEvent(orgId);

      const before = Date.now();
      const result = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.order.paymentModeSnapshot).toBe("RAZORPAY_CONNECT");
      expect(result.order.money.platformFeePaise).toBe(0);
      expect(result.order.money.totalPaise).toBe(100_000);
      expect(result.requiresPayment).toBe(true);

      const stored = await prisma.order.findUniqueOrThrow({
        where: { id: result.order.id },
        select: { platformFeePaise: true, platformFeeBpsSnapshot: true, totalPaise: true, paymentModeSnapshot: true },
      });
      expect(stored).toEqual({
        platformFeePaise: 0,
        platformFeeBpsSnapshot: 0,
        totalPaise: 100_000,
        paymentModeSnapshot: "RAZORPAY_CONNECT",
      });

      // The gateway TTL, never the long UPI window.
      const ttlMs = result.hold.expiresAt.getTime() - before;
      expect(ttlMs).toBeLessThanOrEqual(constants.HOLD_TTL_MINUTES * 60_000 + 5_000);
      expect(ttlMs).toBeGreaterThan((constants.HOLD_TTL_MINUTES - 1) * 60_000);
      expect((await tier(tierId)).quantityHeld).toBe(2);
    });

    it("a ₹0 connected cart needs no connection and goes through FREE without touching Razorpay", async () => {
      const orgId = await makeOrg();
      const { eventId, tierId } = await makeEvent(orgId, { pricePaise: 0 });

      const result = await checkout.createPendingOrder({
        eventId,
        buyer: BUYER,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.requiresPayment).toBe(false);

      const paid = await checkout.markOrderPaid({ orderId: result.order.id, reason: "FREE", fulfill: false });
      expect(paid.ok).toBe(true);
      expect(await ticketCount(result.order.id)).toBe(1);
      expect(net.getConnectCreds).not.toHaveBeenCalled();
      expect(net.createConnectedOrder).not.toHaveBeenCalled();
    });
  });

  // ── attachRazorpayOrder ───────────────────────────────────────────────────

  describe("attachRazorpayOrder on the connected rail", () => {
    it("creates the order in the host account and writes the order id and account in one row", async () => {
      const fx = await attachedOrder();

      const row = await prisma.order.findUniqueOrThrow({
        where: { id: fx.orderId },
        select: { razorpayOrderId: true, razorpayAccountId: true },
      });
      expect(row).toEqual({ razorpayOrderId: fx.razorpayOrderId, razorpayAccountId: fx.accountId });
      expect(net.createConnectedOrder).toHaveBeenCalledTimes(1);
      expect(net.createConnectedOrder.mock.calls[0][0]).toMatchObject({ accessToken: "fixture-access" });
      expect(net.createConnectedOrder.mock.calls[0][1]).toMatchObject({ amountPaise: fx.totalPaise });
      expect(net.createRazorpayOrder).not.toHaveBeenCalled();
      expect(net.clearIssue).toHaveBeenCalledWith(fx.orgId);
    });

    it("returns the host publicToken as the Checkout key, and is idempotent", async () => {
      const fx = await attachedOrder();
      const again = await checkout.attachRazorpayOrder(fx.orderId);
      expect(again).toEqual({
        ok: true,
        razorpayOrderId: fx.razorpayOrderId,
        amountPaise: fx.totalPaise,
        keyId: PUBLIC_TOKEN,
        alreadyAttached: true,
      });
      expect(net.createConnectedOrder).toHaveBeenCalledTimes(1);
    });

    it("refuses an already-attached order once a DIFFERENT account is connected", async () => {
      const fx = await attachedOrder();
      await connect(fx.orgId, uid("acc"));
      const again = await checkout.attachRazorpayOrder(fx.orderId);
      expect(again.ok ? null : again.reason).toBe("GATEWAY_NOT_CONNECTED");
    });

    it("maps missing credentials to GATEWAY_NOT_CONNECTED and writes nothing", async () => {
      const orgId = await makeOrg();
      const accountId = uid("acc");
      await connect(orgId, accountId);
      const { eventId, tierId } = await makeEvent(orgId);
      const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity: 1 }] });
      if (!created.ok) throw new Error(created.reason);

      // Revoked between the hold and the attach (the hold reads status, the attach needs a token).
      net.creds.set(orgId, { ok: false, reason: "REFRESH_EXPIRED" });
      const attached = await checkout.attachRazorpayOrder(created.order.id);
      expect(attached.ok ? null : attached.reason).toBe("GATEWAY_NOT_CONNECTED");
      expect(net.createConnectedOrder).not.toHaveBeenCalled();
      const row = await prisma.order.findUniqueOrThrow({
        where: { id: created.order.id },
        select: { razorpayOrderId: true, razorpayAccountId: true },
      });
      expect(row).toEqual({ razorpayOrderId: null, razorpayAccountId: null });
    });

    it.each([
      [401, "AUTH"],
      [400, "ACCOUNT"],
      [403, "ACCOUNT"],
    ] as const)("a Razorpay %s refusal records %s and is GATEWAY_ACCOUNT_REFUSED", async (status, issue) => {
      const orgId = await makeOrg();
      await connect(orgId, uid("acc"));
      const { eventId, tierId } = await makeEvent(orgId);
      const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity: 1 }] });
      if (!created.ok) throw new Error(created.reason);

      net.createOrderFailure = { status, message: "refused" };
      const attached = await checkout.attachRazorpayOrder(created.order.id);
      expect(attached.ok ? null : attached.reason).toBe("GATEWAY_ACCOUNT_REFUSED");
      expect(net.recordIssue).toHaveBeenCalledWith(orgId, issue);
      expect(net.clearIssue).not.toHaveBeenCalled();
    });

    it("a 5xx is a transient GATEWAY_ERROR and records no issue", async () => {
      const orgId = await makeOrg();
      await connect(orgId, uid("acc"));
      const { eventId, tierId } = await makeEvent(orgId);
      const created = await checkout.createPendingOrder({ eventId, buyer: BUYER, items: [{ ticketTypeId: tierId, quantity: 1 }] });
      if (!created.ok) throw new Error(created.reason);

      net.createOrderFailure = { status: 503, message: "upstream" };
      const attached = await checkout.attachRazorpayOrder(created.order.id);
      expect(attached.ok ? null : attached.reason).toBe("GATEWAY_ERROR");
      expect(net.recordIssue).not.toHaveBeenCalled();
    });
  });

  // ── confirmConnectedPayment and the confirm route ─────────────────────────

  describe("confirm on the connected rail", () => {
    it("mints exactly one batch from the host account's own captured record", async () => {
      const fx = await attachedOrder(2);
      const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");

      const result = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: fx.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(result.ok && result.paid.ok && !result.paid.alreadyPaid).toBe(true);
      expect(net.fetchConnectedPayment.mock.calls[0][0]).toMatchObject({ accessToken: "fixture-access" });

      const order = await prisma.order.findUniqueOrThrow({
        where: { id: fx.orderId },
        select: { status: true, razorpayPaymentId: true, gatewayFeePaise: true },
      });
      expect(order).toEqual({ status: "PAID", razorpayPaymentId: paymentId, gatewayFeePaise: 1_180 });
      expect(await ticketCount(fx.orderId)).toBe(2);
      expect(await tier(fx.tierId)).toMatchObject({ quantityHeld: 0, quantitySold: 2 });
    });

    it("concurrent confirms (client fallback racing itself and the reconcile sweep) issue ONE batch", async () => {
      const fx = await attachedOrder(3);
      const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
      const input = { orderId: fx.orderId, razorpayOrderId: fx.razorpayOrderId, razorpayPaymentId: paymentId };

      const results = await Promise.all([
        checkout.confirmConnectedPayment(input),
        checkout.confirmConnectedPayment(input),
        checkout.confirmConnectedPayment(input),
        reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED),
      ]);

      const confirms = results.slice(0, 3) as Awaited<ReturnType<typeof checkout.confirmConnectedPayment>>[];
      for (const r of confirms) expect(r.ok && r.paid.ok).toBe(true);
      const winners = confirms.filter((r) => r.ok && r.paid.ok && !r.paid.alreadyPaid).length;
      const sweep = results[3] as Awaited<ReturnType<typeof reconcile.reconcileOrders>>;
      expect(winners + sweep.connectedPaymentsRecovered).toBe(1);

      expect(await ticketCount(fx.orderId)).toBe(3);
      expect(await tier(fx.tierId)).toMatchObject({ quantityHeld: 0, quantitySold: 3 });
    });

    it("captures an authorized payment as the host, re-fetches, and only then mints", async () => {
      const fx = await attachedOrder();
      const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "authorized");

      const result = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: fx.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(result.ok && result.paid.ok).toBe(true);
      expect(net.captureConnectedPayment).toHaveBeenCalledWith(expect.anything(), {
        paymentId,
        amountPaise: fx.totalPaise,
      });
      expect(net.fetchConnectedPayment).toHaveBeenCalledTimes(2);
      expect(await ticketCount(fx.orderId)).toBe(1);
    });

    it("an authorized payment that does not become captured mints nothing", async () => {
      const fx = await attachedOrder();
      const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "authorized");
      net.captureWorks = false;

      const result = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: fx.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(result.ok ? null : result.reason).toBe("NOT_CAPTURED");
      expect((await prisma.order.findUniqueOrThrow({ where: { id: fx.orderId } })).status).toBe("PENDING");
      expect(await ticketCount(fx.orderId)).toBe(0);
    });

    it.each([
      ["a short amount", (fx: { totalPaise: number }) => ({ amount: fx.totalPaise - 100, currency: "INR" })],
      ["another currency", (fx: { totalPaise: number }) => ({ amount: fx.totalPaise, currency: "USD" })],
    ])("refuses %s and captures nothing", async (_label, shape) => {
      const fx = await attachedOrder();
      const { amount, currency } = shape(fx);
      const paymentId = hostPayment(fx.razorpayOrderId, amount, "authorized", currency);

      const result = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: fx.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(result.ok ? null : result.reason).toBe("PAYMENT_MISMATCH");
      expect(net.captureConnectedPayment).not.toHaveBeenCalled();
      expect(await ticketCount(fx.orderId)).toBe(0);
    });

    it("refuses a captured payment that belongs to a different Razorpay order", async () => {
      const fx = await attachedOrder();
      const other = await attachedOrder();
      const paymentId = hostPayment(other.razorpayOrderId, fx.totalPaise, "captured");

      // Presented against this order's own gateway id, but Razorpay says it paid the other one.
      const result = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: fx.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(result.ok ? null : result.reason).toBe("PAYMENT_MISMATCH");

      // And a gateway id that is not this order's is refused before any lookup.
      net.fetchConnectedPayment.mockClear();
      const wrongOrder = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: other.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(wrongOrder.ok ? null : wrongOrder.reason).toBe("ORDER_MISMATCH");
      expect(net.fetchConnectedPayment).not.toHaveBeenCalled();
      expect(await ticketCount(fx.orderId)).toBe(0);
    });

    it("refuses when the org is now connected to a different account, without asking it", async () => {
      const fx = await attachedOrder();
      const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
      await connect(fx.orgId, uid("acc"));

      const result = await checkout.confirmConnectedPayment({
        orderId: fx.orderId,
        razorpayOrderId: fx.razorpayOrderId,
        razorpayPaymentId: paymentId,
      });
      expect(result.ok ? null : result.reason).toBe("ACCOUNT_MISMATCH");
      expect(net.fetchConnectedPayment).not.toHaveBeenCalled();
      expect(await ticketCount(fx.orderId)).toBe(0);
    });

    it("POST /api/checkout/confirm ignores the Checkout HMAC on a connected order and asks the host", async () => {
      const route = await import("@/app/api/checkout/confirm/route");
      const fx = await attachedOrder();
      const paymentId = hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");

      const req = new Request("http://localhost/api/checkout/confirm", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": `10.9.${seq % 250}.${(seq * 7) % 250}` },
        body: JSON.stringify({
          orderId: fx.orderId,
          razorpay_order_id: fx.razorpayOrderId,
          razorpay_payment_id: paymentId,
          // A garbage signature. On the gateway rail it would fall back to a PLATFORM-key fetch;
          // here it must be irrelevant.
          razorpay_signature: "not-a-real-signature",
        }),
      }) as unknown as NextRequest;
      const res = await route.POST(req);
      const body = (await res.json()) as { success: boolean; data?: { status: string; ticketCount: number } };

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.data?.status).toBe("PAID");
      expect(net.fetchConnectedPayment).toHaveBeenCalled();
      expect(await ticketCount(fx.orderId)).toBe(1);
    });
  });

  // ── Refunds: trap 2 ───────────────────────────────────────────────────────

  describe("refunds on the connected rail", () => {
    it("a connected refund goes to the HOST account with the request key and NEVER to the platform client", async () => {
      const fx = await paidOrder();
      const queued = await fullRefund(fx);
      expect(queued.ok).toBe(true);
      if (!queued.ok) return;

      const processed = await refunds.processRefund(queued.refund.id);
      expect(processed.outcome).toBe("ISSUED");
      expect(net.createRazorpayRefund).not.toHaveBeenCalled();
      expect(net.createConnectedRefund).toHaveBeenCalledTimes(1);
      const [creds, call] = net.createConnectedRefund.mock.calls[0];
      expect(creds).toMatchObject({ accountId: fx.accountId, accessToken: "fixture-access" });
      expect(call).toMatchObject({
        paymentId: fx.paymentId,
        amountPaise: queued.refund.amountPaise,
        requestKey: queued.refund.requestKey,
      });

      const row = await prisma.refund.findUniqueOrThrow({
        where: { id: queued.refund.id },
        select: { status: true, razorpayRefundId: true },
      });
      expect(row.status).toBe("PENDING");
      expect(row.razorpayRefundId).toMatch(/^rfnd_/);
    });

    it("an account mismatch is acknowledged up front and becomes a terminal offline liability", async () => {
      const fx = await paidOrder();
      await connect(fx.orgId, uid("acc")); // a different account is connected now

      // Refused before anything is voided — the same guard as a `manual_…` order, its own wording.
      const refused = await fullRefund(fx);
      expect(refused.ok ? null : refused.reason).toBe("GATEWAY_UNREFUNDABLE");
      expect(refused.ok ? "" : refused.message).toMatch(/Razorpay dashboard/);
      expect(await prisma.ticket.count({ where: { orderId: fx.orderId, status: "ISSUED" } })).toBe(2);

      const queued = await fullRefund(fx, true);
      expect(queued.ok).toBe(true);
      if (!queued.ok) return;

      // Written terminal at queue time (review finding 3): the organizer was just told to refund
      // by hand, so nothing automatic may ever send it. The drain finds nothing to do.
      expect(queued.refund.status).toBe("FAILED");
      const processed = await refunds.processRefund(queued.refund.id);
      expect(processed).toMatchObject({ outcome: "ALREADY_SETTLED", retryable: false });
      const row = await prisma.refund.findUniqueOrThrow({ where: { id: queued.refund.id }, select: { error: true } });
      expect(row.error).toMatch(/Razorpay dashboard/);
      expect(net.createConnectedRefund).not.toHaveBeenCalled();
      expect(net.createRazorpayRefund).not.toHaveBeenCalled();

      // The settle-by-hand path accepts it with no buyer VPA: the host refunded from Razorpay.
      const vpa = await refunds.requestBuyerVpa({ orgId: fx.orgId, refundId: queued.refund.id });
      expect(vpa.ok ? null : vpa.reason).toBe("GATEWAY_REFUND");
      const marked = await refunds.recordOfflinePayout({
        orgId: fx.orgId,
        refundId: queued.refund.id,
        payoutReference: "rfnd_FromHostDashboard01",
      });
      expect(marked.ok).toBe(true);
    });

    it("no live connection at drain time is an offline liability, never a platform call", async () => {
      const fx = await paidOrder();
      const queued = await fullRefund(fx);
      if (!queued.ok) throw new Error(queued.reason);

      await connect(fx.orgId, fx.accountId, { revoked: true });
      const processed = await refunds.processRefund(queued.refund.id);
      expect(processed).toMatchObject({ outcome: "FAILED", retryable: false });
      expect(net.createConnectedRefund).not.toHaveBeenCalled();
      expect(net.createRazorpayRefund).not.toHaveBeenCalled();
    });

    it("a transient credentials failure DEFERS and keeps the refund queued", async () => {
      const fx = await paidOrder();
      const queued = await fullRefund(fx);
      if (!queued.ok) throw new Error(queued.reason);

      net.creds.set(fx.orgId, { ok: false, reason: "REFRESH_FAILED" });
      const processed = await refunds.processRefund(queued.refund.id);
      expect(processed).toMatchObject({ outcome: "DEFERRED", retryable: true });
      const row = await prisma.refund.findUniqueOrThrow({ where: { id: queued.refund.id }, select: { status: true } });
      expect(row.status).toBe("PENDING");

      // A PENDING connected refund cannot be marked paid by hand: the drain may still send it.
      const marked = await refunds.recordOfflinePayout({
        orgId: fx.orgId,
        refundId: queued.refund.id,
        payoutReference: "rfnd_TooEarly",
      });
      expect(marked.ok ? null : marked.reason).toBe("NO_DESTINATION");
      expect(net.createRazorpayRefund).not.toHaveBeenCalled();
    });

    it("refundExecutorFor decides by rail first", () => {
      const pay = "pay_Abc123";
      expect(refunds.refundExecutorFor({ paymentModeSnapshot: "GATEWAY", razorpayPaymentId: pay, razorpayAccountId: null }, null)).toBe("PLATFORM");
      expect(refunds.refundExecutorFor({ paymentModeSnapshot: "RAZORPAY_CONNECT", razorpayPaymentId: pay, razorpayAccountId: "acc_A" }, "acc_A")).toBe("CONNECTED");
      expect(refunds.refundExecutorFor({ paymentModeSnapshot: "RAZORPAY_CONNECT", razorpayPaymentId: pay, razorpayAccountId: "acc_A" }, "acc_B")).toBe("OFFLINE");
      expect(refunds.refundExecutorFor({ paymentModeSnapshot: "RAZORPAY_CONNECT", razorpayPaymentId: pay, razorpayAccountId: "acc_A" }, null)).toBe("OFFLINE");
      expect(refunds.refundExecutorFor({ paymentModeSnapshot: "UPI_VPA", razorpayPaymentId: pay, razorpayAccountId: null }, null)).toBe("OFFLINE");
      expect(refunds.refundExecutorFor({ paymentModeSnapshot: "GATEWAY", razorpayPaymentId: "manual_x", razorpayAccountId: null }, null)).toBe("OFFLINE");
    });
  });

  // ── recoverConnectedPayments ──────────────────────────────────────────────

  describe("reconcile: recoverConnectedPayments", () => {
    it("recovers a captured payment through markOrderPaid", async () => {
      const fx = await attachedOrder(2);
      hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");

      const result = await reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED);
      expect(result.connectedPaymentsRecovered).toBeGreaterThanOrEqual(1);
      expect((await prisma.order.findUniqueOrThrow({ where: { id: fx.orderId } })).status).toBe("PAID");
      expect(await ticketCount(fx.orderId)).toBe(2);
      expect(await tier(fx.tierId)).toMatchObject({ quantityHeld: 0, quantitySold: 2 });
      expect(net.fetchConnectedOrderPayments).toHaveBeenCalledWith(
        expect.objectContaining({ accountId: fx.accountId }),
        fx.razorpayOrderId
      );
    });

    it("never mints on an authorized payment", async () => {
      const fx = await attachedOrder();
      hostPayment(fx.razorpayOrderId, fx.totalPaise, "authorized");

      await reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED);
      expect((await prisma.order.findUniqueOrThrow({ where: { id: fx.orderId } })).status).toBe("PENDING");
      expect(await ticketCount(fx.orderId)).toBe(0);
      expect((await tier(fx.tierId)).quantitySold).toBe(0);
    });

    it("two concurrent ticks and a replay issue one batch", async () => {
      const fx = await attachedOrder(2);
      hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");

      await Promise.all([
        reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED),
        reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED),
      ]);
      await reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED);

      expect(await ticketCount(fx.orderId)).toBe(2);
      expect(await tier(fx.tierId)).toMatchObject({ quantityHeld: 0, quantitySold: 2 });
    });

    it("refuses a partial capture (AMOUNT_MISMATCH) and mints nothing", async () => {
      const fx = await attachedOrder();
      hostPayment(fx.razorpayOrderId, fx.totalPaise - 1, "captured");

      const result = await reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED);
      expect(result.alerts.some((a) => a.orderId === fx.orderId && a.kind === "PAYMENT_UNFULFILLABLE")).toBe(true);
      expect(await ticketCount(fx.orderId)).toBe(0);
    });

    it("skips and alerts when the org is connected to a different account, without asking", async () => {
      const fx = await attachedOrder();
      hostPayment(fx.razorpayOrderId, fx.totalPaise, "captured");
      await connect(fx.orgId, uid("acc"));

      const result = await reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED);
      expect(
        result.alerts.some((a) => a.orderId === fx.orderId && a.kind === "CONNECTED_ACCOUNT_UNAVAILABLE")
      ).toBe(true);
      expect(net.fetchConnectedOrderPayments).not.toHaveBeenCalledWith(expect.anything(), fx.razorpayOrderId);
      expect(await ticketCount(fx.orderId)).toBe(0);
    });

    it("never touches a GATEWAY order, and the platform sweep never touches a connected one", async () => {
      const orgId = await makeOrg();
      const { eventId } = await makeEvent(orgId, { paymentMode: "GATEWAY" });
      const gatewayOrder = await prisma.order.create({
        data: {
          orgId,
          eventId,
          reference: `EF-G${seq++}${TAG.slice(-4).toUpperCase()}`,
          status: "PENDING",
          buyerName: "Gateway Buyer",
          buyerEmail: "gw@example.test",
          subtotalPaise: 50_000,
          discountPaise: 0,
          platformFeePaise: 0,
          feeBearerSnapshot: "BUYER",
          platformFeeBpsSnapshot: 0,
          totalPaise: 50_000,
          paymentModeSnapshot: "GATEWAY",
          razorpayOrderId: uid("order"),
        },
        select: { id: true, razorpayOrderId: true },
      });

      await reconcile.reconcileOrders(SWEEP_ONLY_CONNECTED);
      expect(net.fetchConnectedOrderPayments).not.toHaveBeenCalledWith(expect.anything(), gatewayOrder.razorpayOrderId);
      expect(net.getConnectCreds).not.toHaveBeenCalledWith(orgId);
    });
  });
});
