import crypto from "node:crypto";

import { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `POST /api/webhooks/razorpay-partner` and the shared event handler behind it.
 *
 * Prisma and the money-path functions are mocked on purpose: what is under test is the
 * ORDER OF OPERATIONS (HMAC before any DB read, insert-first), the SCOPE rules (an event from
 * one account never touches another's order), and replay handling. The conditional UPDATEs those
 * rest on are covered against a real Postgres in checkout.test.ts / refunds.test.ts.
 */

const db = vi.hoisted(() => {
  const seen = new Set<string>();
  return {
    seen,
    webhookEventCreate: vi.fn(),
    webhookEventUpdate: vi.fn(async () => ({})),
    orderFindUnique: vi.fn(),
    refundFindUnique: vi.fn(),
    connectionUpdateMany: vi.fn<(args?: unknown) => Promise<{ count: number }>>(async () => ({ count: 1 })),
    /**
     * `ingestEvent()`'s re-claim of a row whose earlier delivery FAILED transiently. Answers "no
     * such row" here, so a replay is a duplicate; the re-claim itself is exercised against a real
     * Postgres in `razorpay-webhook-ingest.test.ts`.
     */
    queryRaw: vi.fn(async () => [] as { id: string }[]),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    webhookEvent: { create: db.webhookEventCreate, update: db.webhookEventUpdate },
    order: { findUnique: db.orderFindUnique },
    refund: { findUnique: db.refundFindUnique },
    razorpayConnection: { updateMany: db.connectionUpdateMany },
    $queryRaw: db.queryRaw,
  },
}));

const money = vi.hoisted(() => ({
  markOrderPaid: vi.fn(),
  cancelPendingOrder: vi.fn(),
  settleRefund: vi.fn(),
  notifyRefundIssued: vi.fn(),
  getConnectCreds: vi.fn(),
  captureConnectedPayment: vi.fn(),
  fetchConnectedPayment: vi.fn(),
}));

vi.mock("@/lib/checkout", () => ({
  markOrderPaid: money.markOrderPaid,
  cancelPendingOrder: money.cancelPendingOrder,
}));
vi.mock("@/lib/refunds", () => ({ settleRefund: money.settleRefund }));
vi.mock("@/lib/notifications", () => ({ notifyRefundIssued: money.notifyRefundIssued }));
vi.mock("@/lib/razorpay-connect", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/razorpay-connect")>()),
  getConnectCreds: money.getConnectCreds,
}));
vi.mock("@/lib/razorpay", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/razorpay")>()),
  captureConnectedPayment: money.captureConnectedPayment,
  fetchConnectedPayment: money.fetchConnectedPayment,
}));

import { POST as partnerPost } from "@/app/api/webhooks/razorpay-partner/route";
import { POST as platformPost } from "@/app/api/webhooks/razorpay/route";

const PARTNER_SECRET = "partner_webhook_secret_for_tests";
const PLATFORM_SECRET = "platform_webhook_secret_for_tests";
const ACC_A = "acc_AAAAAAAAAAAA";
const ACC_B = "acc_BBBBBBBBBBBB";

function sign(body: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

function req(body: string, opts: { secret?: string | null; eventId?: string | null } = {}): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const secret = opts.secret === undefined ? PARTNER_SECRET : opts.secret;
  if (secret !== null) headers["x-razorpay-signature"] = sign(body, secret);
  if (opts.eventId !== null) headers["x-razorpay-event-id"] = opts.eventId ?? `evt_${crypto.randomUUID()}`;
  return new Request("http://localhost/api/webhooks/razorpay-partner", {
    method: "POST",
    headers,
    body,
  }) as unknown as NextRequest;
}

function captured(accountId: string | null, orderId = "order_X1", paymentId = "pay_X1", amount = 50_000): string {
  return JSON.stringify({
    event: "payment.captured",
    ...(accountId ? { account_id: accountId } : {}),
    payload: {
      payment: { entity: { id: paymentId, order_id: orderId, amount, status: "captured", method: "upi", fee: 1180 } },
    },
  });
}

function connectedOrder(accountId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: "ord_1",
    orgId: "org_1",
    status: "PENDING",
    totalPaise: 50_000,
    paymentModeSnapshot: "RAZORPAY_CONNECT",
    razorpayAccountId: accountId,
    ...extra,
  };
}

function allDbFns() {
  return [
    db.webhookEventCreate,
    db.webhookEventUpdate,
    db.orderFindUnique,
    db.refundFindUnique,
    db.connectionUpdateMany,
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("RAZORPAY_PARTNER_WEBHOOK_SECRET", PARTNER_SECRET);
  vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", PLATFORM_SECRET);
  db.seen.clear();
  db.webhookEventCreate.mockImplementation(async ({ data }: { data: { provider: string; eventId: string } }) => {
    const key = `${data.provider}:${data.eventId}`;
    if (db.seen.has(key)) {
      throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      });
    }
    db.seen.add(key);
    return { id: `we_${db.seen.size}` };
  });
  db.webhookEventUpdate.mockResolvedValue({});
  db.connectionUpdateMany.mockResolvedValue({ count: 1 });
  money.markOrderPaid.mockResolvedValue({ ok: true });
});

describe("partner webhook: authentication happens before any DB read", () => {
  it("a bad HMAC is rejected with ZERO prisma calls", async () => {
    const body = captured(ACC_A);
    const res = await partnerPost(req(body, { secret: "not_the_secret" }));
    expect(res.status).toBe(401);
    for (const fn of allDbFns()) expect(fn).not.toHaveBeenCalled();
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a tampered body is rejected with zero prisma calls", async () => {
    const good = captured(ACC_A);
    const r = req(good);
    const tampered = new Request("http://localhost/x", {
      method: "POST",
      headers: r.headers,
      body: good.replace("50000", "1"),
    }) as unknown as NextRequest;
    const res = await partnerPost(tampered);
    expect(res.status).toBe(401);
    for (const fn of allDbFns()) expect(fn).not.toHaveBeenCalled();
  });

  it("a missing signature is 401 with zero prisma calls", async () => {
    const res = await partnerPost(req(captured(ACC_A), { secret: null }));
    expect(res.status).toBe(401);
    for (const fn of allDbFns()) expect(fn).not.toHaveBeenCalled();
  });

  it("an unset secret fails closed with 503 and zero prisma calls", async () => {
    vi.stubEnv("RAZORPAY_PARTNER_WEBHOOK_SECRET", "");
    const res = await partnerPost(req(captured(ACC_A)));
    expect(res.status).toBe(503);
    for (const fn of allDbFns()) expect(fn).not.toHaveBeenCalled();
  });

  it("the PLATFORM secret does not authenticate a partner delivery", async () => {
    const res = await partnerPost(req(captured(ACC_A), { secret: PLATFORM_SECRET }));
    expect(res.status).toBe(401);
    for (const fn of allDbFns()) expect(fn).not.toHaveBeenCalled();
  });

  it("a valid signature over unparseable JSON is 400, after verification", async () => {
    const res = await partnerPost(req("{not json"));
    expect(res.status).toBe(400);
    expect(db.webhookEventCreate).not.toHaveBeenCalled();
  });
});

describe("partner webhook: account scope", () => {
  it("marks the order paid when the order's account matches account_id", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    const res = await partnerPost(req(captured(ACC_A)));
    expect(res.status).toBe(200);
    expect(db.webhookEventCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ provider: "razorpay-partner" }) }),
    );
    expect(money.markOrderPaid).toHaveBeenCalledTimes(1);
    expect(money.markOrderPaid).toHaveBeenCalledWith(
      expect.objectContaining({
        razorpayOrderId: "order_X1",
        reason: "WEBHOOK",
        payment: expect.objectContaining({ razorpayPaymentId: "pay_X1", amountPaise: 50_000, gatewayFeePaise: 1180 }),
      }),
    );
  });

  it("does NOT mark paid when the order belongs to a different account; acknowledged with 200", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_B));
    const res = await partnerPost(req(captured(ACC_A)));
    expect(res.status).toBe(200);
    expect(money.markOrderPaid).not.toHaveBeenCalled();
    // The reason is recorded on the WebhookEvent row, which stays unprocessed.
    expect(db.webhookEventUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: { error: expect.stringContaining("SCOPE_MISMATCH") } }),
    );
    expect(db.webhookEventUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processedAt: expect.any(Date) }) }),
    );
  });

  it("does NOT mark a GATEWAY (platform) order paid, even when it names a matching account", async () => {
    db.orderFindUnique.mockResolvedValue({
      ...connectedOrder(ACC_A),
      paymentModeSnapshot: "GATEWAY",
    });
    const res = await partnerPost(req(captured(ACC_A)));
    expect(res.status).toBe(200);
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a connected order whose account was never snapshotted is out of scope", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(null));
    await partnerPost(req(captured(ACC_A)));
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a delivery with no account_id is recorded and acknowledged, never applied", async () => {
    const res = await partnerPost(req(captured(null)));
    expect(res.status).toBe(200);
    expect(db.webhookEventCreate).toHaveBeenCalledTimes(1);
    expect(db.orderFindUnique).not.toHaveBeenCalled();
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a WRITE_FAILED from markOrderPaid is a 500 so Razorpay retries", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    money.markOrderPaid.mockResolvedValue({ ok: false, reason: "WRITE_FAILED", message: "boom" });
    const res = await partnerPost(req(captured(ACC_A)));
    expect(res.status).toBe(500);
  });
});

describe("partner webhook: replay", () => {
  it("a replayed event id is a no-op: processed once, second delivery answers 200 and runs nothing", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    const body = captured(ACC_A);

    const first = await partnerPost(req(body, { eventId: "evt_replay_1" }));
    const second = await partnerPost(req(body, { eventId: "evt_replay_1" }));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(((await first.json()) as { data: { processed: boolean } }).data.processed).toBe(true);
    expect(((await second.json()) as { data: { processed: boolean } }).data.processed).toBe(false);
    expect(money.markOrderPaid).toHaveBeenCalledTimes(1);
    expect(db.orderFindUnique).toHaveBeenCalledTimes(1);
  });

  it("the same event id under the other provider is a different event", async () => {
    db.seen.add("razorpay:evt_shared");
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    const res = await partnerPost(req(captured(ACC_A), { eventId: "evt_shared" }));
    expect(((await res.json()) as { data: { processed: boolean } }).data.processed).toBe(true);
    expect(money.markOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("without the event-id header, two accounts' revocations do not collide on a fallback id", async () => {
    const revoke = (acc: string) =>
      JSON.stringify({ event: "account.app.authorization_revoked", account_id: acc, created_at: 1 });
    const a = await partnerPost(req(revoke(ACC_A), { eventId: null }));
    const b = await partnerPost(req(revoke(ACC_B), { eventId: null }));
    expect(((await a.json()) as { data: { processed: boolean } }).data.processed).toBe(true);
    expect(((await b.json()) as { data: { processed: boolean } }).data.processed).toBe(true);
    expect(db.connectionUpdateMany).toHaveBeenCalledTimes(2);
  });
});

describe("partner webhook: revocation", () => {
  it("account.app.authorization_revoked sets revokedAt and nulls both tokens on the LIVE row for that account only", async () => {
    const body = JSON.stringify({ event: "account.app.authorization_revoked", account_id: ACC_A });
    const res = await partnerPost(req(body));
    expect(res.status).toBe(200);
    expect(db.connectionUpdateMany).toHaveBeenCalledTimes(1);
    const arg = db.connectionUpdateMany.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    // No `created_at` on this body, so no connectedAt bound (and a warning is logged).
    expect(arg.where).toEqual({ accountId: ACC_A, revokedAt: null });
    expect(arg.data.revokedAt).toBeInstanceOf(Date);
    expect(arg.data.accessTokenEnc).toBeNull();
    expect(arg.data.refreshTokenEnc).toBeNull();
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a revoke carrying created_at only revokes a connection made at or before it (finding 8)", async () => {
    const createdAt = 1_780_000_000;
    const body = JSON.stringify({ event: "account.app.authorization_revoked", account_id: ACC_A, created_at: createdAt });
    const res = await partnerPost(req(body));
    expect(res.status).toBe(200);
    const arg = db.connectionUpdateMany.mock.calls[0]?.[0] as { where: Record<string, unknown> };
    expect(arg.where).toEqual({
      accountId: ACC_A,
      revokedAt: null,
      connectedAt: { lte: new Date(createdAt * 1000) },
    });
  });

  it("a revoke with a malformed account id changes nothing", async () => {
    const body = JSON.stringify({ event: "account.app.authorization_revoked", account_id: "acc_x'; DROP" });
    const res = await partnerPost(req(body));
    expect(res.status).toBe(200);
    expect(db.connectionUpdateMany).not.toHaveBeenCalled();
  });
});

describe("partner webhook: payment.authorized is captured with the host's token, mint only on captured", () => {
  const authorized = (status = "authorized") =>
    JSON.stringify({
      event: "payment.authorized",
      account_id: ACC_A,
      payload: { payment: { entity: { id: "pay_X1", order_id: "order_X1", amount: 50_000, status, method: "upi" } } },
    });
  const creds = { ok: true, accountId: ACC_A, publicToken: "rzp_test_oauth_abc", accessToken: "tok", mode: "test" };

  it("captures for the full order amount and mints on a captured answer", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    money.getConnectCreds.mockResolvedValue(creds);
    money.captureConnectedPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_X1", orderId: "order_X1", amountPaise: 50_000, status: "captured", method: "upi", feePaise: 1180 },
    });
    const res = await partnerPost(req(authorized()));
    expect(res.status).toBe(200);
    expect(money.getConnectCreds).toHaveBeenCalledWith("org_1");
    expect(money.captureConnectedPayment).toHaveBeenCalledWith(creds, { paymentId: "pay_X1", amountPaise: 50_000 });
    expect(money.markOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("does not mint when Razorpay will not say captured", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    money.getConnectCreds.mockResolvedValue(creds);
    money.captureConnectedPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_X1", orderId: "order_X1", amountPaise: 50_000, status: "authorized", method: "upi", feePaise: null },
    });
    money.fetchConnectedPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_X1", orderId: "order_X1", amountPaise: 50_000, status: "authorized", method: "upi", feePaise: null },
    });
    const res = await partnerPost(req(authorized()));
    expect(res.status).toBe(500);
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("an 'already captured' 400 is resolved by re-fetching, then mints", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    money.getConnectCreds.mockResolvedValue(creds);
    money.captureConnectedPayment.mockResolvedValue({
      ok: false,
      reason: "REQUEST_FAILED",
      status: 400,
      message: "already captured",
    });
    money.fetchConnectedPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_X1", orderId: "order_X1", amountPaise: 50_000, status: "captured", method: "upi", feePaise: 1180 },
    });
    const res = await partnerPost(req(authorized()));
    expect(res.status).toBe(200);
    expect(money.markOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("an authorized payment for another account's order is never captured", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_B));
    await partnerPost(req(authorized()));
    expect(money.getConnectCreds).not.toHaveBeenCalled();
    expect(money.captureConnectedPayment).not.toHaveBeenCalled();
  });

  it("an amount that differs from the order total is not captured", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A, { totalPaise: 99_900 }));
    const res = await partnerPost(req(authorized()));
    expect(res.status).toBe(200);
    expect(money.captureConnectedPayment).not.toHaveBeenCalled();
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a capture refused with 400 is acknowledged and sets NO 'finish KYC' (ACCOUNT) flag (finding 3)", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    money.getConnectCreds.mockResolvedValue(creds);
    money.captureConnectedPayment.mockResolvedValue({ ok: false, reason: "REQUEST_FAILED", status: 400, message: "authorization expired" });
    money.fetchConnectedPayment.mockResolvedValue({
      ok: true,
      value: { id: "pay_X1", orderId: "order_X1", amountPaise: 50_000, status: "authorized", method: "upi", feePaise: null },
    });
    const res = await partnerPost(req(authorized()));
    expect(res.status).toBe(200);
    // recordIssue() is the real one here; its only write is this updateMany.
    expect(db.connectionUpdateMany).not.toHaveBeenCalled();
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("an order that is no longer PENDING is not captured", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A, { status: "CANCELLED" }));
    await partnerPost(req(authorized()));
    expect(money.captureConnectedPayment).not.toHaveBeenCalled();
  });
});

describe("a captured payment always reaches markOrderPaid as CAPTURED, on both scopes (finding 2)", () => {
  it("account scope passes paymentCaptured, so a cancelled order escalates instead of dropping the money", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    await partnerPost(req(captured(ACC_A)));
    expect(money.markOrderPaid).toHaveBeenCalledWith(expect.objectContaining({ paymentCaptured: true }));
  });

  it("platform scope passes it too", async () => {
    db.orderFindUnique.mockResolvedValue({ ...connectedOrder(null), paymentModeSnapshot: "GATEWAY" });
    await platformPost(req(captured(null), { secret: PLATFORM_SECRET }) as unknown as NextRequest);
    expect(money.markOrderPaid).toHaveBeenCalledWith(expect.objectContaining({ paymentCaptured: true }));
  });

  it("an escalation that could not be WRITTEN is a 500, so Razorpay retries", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A, { status: "FAILED" }));
    money.markOrderPaid.mockResolvedValue({
      ok: false,
      reason: "ORDER_NOT_PAYABLE",
      message: "closed",
      escalation: { orderId: "ord_1", cause: "ORDER_NOT_PAYABLE", recorded: false, refundId: null, writeFailed: true },
    });
    expect((await partnerPost(req(captured(ACC_A)))).status).toBe(500);
  });

  it("a recorded escalation is a 200: the refund is queued, nothing to retry", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A, { status: "FAILED" }));
    money.markOrderPaid.mockResolvedValue({
      ok: false,
      reason: "ORDER_NOT_PAYABLE",
      message: "closed",
      escalation: { orderId: "ord_1", cause: "ORDER_NOT_PAYABLE", recorded: true, refundId: "rf_1" },
    });
    expect((await partnerPost(req(captured(ACC_A)))).status).toBe(200);
  });
});

describe("partner webhook: refunds are confined to the account", () => {
  const refundEvent = JSON.stringify({
    event: "refund.processed",
    account_id: ACC_A,
    payload: { refund: { entity: { id: "rfnd_1", payment_id: "pay_X1", amount: 50_000 } } },
  });

  it("settles a refund on an order of that account", async () => {
    db.refundFindUnique.mockResolvedValue({ order: { paymentModeSnapshot: "RAZORPAY_CONNECT", razorpayAccountId: ACC_A } });
    money.settleRefund.mockResolvedValue({ found: true, changed: true, refundId: "r1", orderId: "o1" });
    const res = await partnerPost(req(refundEvent));
    expect(res.status).toBe(200);
    expect(money.settleRefund).toHaveBeenCalledWith(expect.objectContaining({ razorpayRefundId: "rfnd_1", outcome: "PROCESSED" }));
  });

  it("does not settle a refund that belongs to another account, or to the platform", async () => {
    db.refundFindUnique.mockResolvedValue({ order: { paymentModeSnapshot: "RAZORPAY_CONNECT", razorpayAccountId: ACC_B } });
    await partnerPost(req(refundEvent));
    db.refundFindUnique.mockResolvedValue({ order: { paymentModeSnapshot: "GATEWAY", razorpayAccountId: null } });
    await partnerPost(req(refundEvent));
    expect(money.settleRefund).not.toHaveBeenCalled();
  });
});

describe("platform webhook: can never mark a connected order paid", () => {
  const platformReq = (body: string) =>
    req(body, { secret: PLATFORM_SECRET }) as unknown as NextRequest;

  it("a captured payment for a RAZORPAY_CONNECT order is acknowledged and not applied", async () => {
    db.orderFindUnique.mockResolvedValue(connectedOrder(ACC_A));
    const res = await platformPost(platformReq(captured(null)));
    expect(res.status).toBe(200);
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("a captured payment for a GATEWAY order still mints, exactly as before", async () => {
    db.orderFindUnique.mockResolvedValue({ ...connectedOrder(null), paymentModeSnapshot: "GATEWAY" });
    const res = await platformPost(platformReq(captured(null)));
    expect(res.status).toBe(200);
    expect(money.markOrderPaid).toHaveBeenCalledTimes(1);
  });

  it("an unmatched payment still retries briefly then acknowledges with 200", async () => {
    db.orderFindUnique.mockResolvedValue(null);
    const res = await platformPost(platformReq(captured(null, "order_missing")));
    expect(res.status).toBe(200);
    expect(db.orderFindUnique).toHaveBeenCalledTimes(4); // 1 + the three bounded retries
    expect(money.markOrderPaid).not.toHaveBeenCalled();
  });

  it("the platform route keeps its own contract: no signature 401, unset secret 503, bad HMAC 401", async () => {
    expect((await platformPost(req(captured(null), { secret: null }))).status).toBe(401);
    expect((await platformPost(req(captured(null), { secret: "wrong" }))).status).toBe(401);
    vi.stubEnv("RAZORPAY_WEBHOOK_SECRET", "");
    expect((await platformPost(req(captured(null), { secret: PLATFORM_SECRET }))).status).toBe(503);
    for (const fn of allDbFns()) expect(fn).not.toHaveBeenCalled();
  });

  it("a refund on a connected order is not settled by the platform webhook", async () => {
    db.refundFindUnique.mockResolvedValue({ order: { paymentModeSnapshot: "RAZORPAY_CONNECT", razorpayAccountId: ACC_A } });
    const body = JSON.stringify({
      event: "refund.processed",
      payload: { refund: { entity: { id: "rfnd_1", payment_id: "pay_X1", amount: 100 } } },
    });
    await platformPost(platformReq(body));
    expect(money.settleRefund).not.toHaveBeenCalled();
  });
});
