import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * The checkout spine over HTTP: `/api/checkout/hold`, `/api/checkout/confirm`, and the Razorpay
 * webhook receiver.
 *
 * The unit suite already covers `computeOrderMoney`, the hold arithmetic and the idempotency of
 * `markOrderPaid()` against a real Postgres. What it cannot cover is the thing that actually
 * takes money: the three routes, their guards, and the status codes a browser and a gateway
 * both depend on. That is only provable at the transport.
 *
 * ── The gateway is deliberately unconfigured here ─────────────────────────────
 *
 * `playwright.config.ts` withholds live Razorpay credentials from the dev server. So the paid
 * path cannot reach the Orders API, and the assertions below are about the branches that must
 * fail *closed* — an unverifiable payment mints nothing — plus the free path, which skips the
 * gateway by design (§4.7) and exercises the whole spine end to end: hold → order → confirm →
 * tickets.
 *
 * Signature verification is pure HMAC and needs no network, so the webhook tests sign their own
 * payloads with the same secret the server was given and prove that a forgery is refused.
 */

const TAG = `checkout-${Date.now()}`;
const WEBHOOK_SECRET = "e2e_webhook_secret"; // matches playwright.config.ts

let freeEventId: string;
let paidEventId: string;
let soldOutEventId: string;
let draftEventId: string;
let freeTierId: string;
let paidTierId: string;
let soldOutTierId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

function buyer(suffix = "") {
  return {
    name: `Test Buyer${suffix}`,
    email: `buyer${suffix}@${TAG}.test`.toLowerCase(),
    phone: "+919876543210",
  };
}

/**
 * A distinct client address per test.
 *
 * `/api/checkout/hold` allows 6 requests per IP per minute, and every request in this file
 * otherwise arrives from the same loopback address — so without this the limiter would fire
 * partway through the suite and which test failed would depend on the order they ran in. It
 * did exactly that on the first run.
 *
 * Locally nothing sets `x-vercel-forwarded-for`, so `getClientIp()` falls through to
 * `x-forwarded-for` and each spec gets its own bucket. In production the platform header wins
 * and this one cannot be used to escape the limit — see the note in src/lib/rate-limit.ts.
 */
let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `203.0.113.${ipCounter}` };
}

test.beforeAll(async () => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Checkout Org ${TAG}`,
    events: [
      { slug: "free", title: `Free Event ${TAG}`, tiers: [{ name: "Community", pricePaise: 0, quantityTotal: 25 }] },
      {
        slug: "paid",
        title: `Paid Event ${TAG}`,
        // Stated, because the test below is about the *gateway* refusal. Without it the fixture
        // inherits `Event.paymentMode`'s UPI_VPA default and this event is refused
        // `UPI_NOT_CONFIGURED` one step earlier, which is a different branch wearing the same
        // "no free ticket" outcome. See `SeedEvent.paymentMode` in helpers.ts.
        paymentMode: "GATEWAY",
        tiers: [{ name: "Regular", pricePaise: 150000, quantityTotal: 25 }],
      },
      {
        slug: "soldout",
        title: `Sold Out Event ${TAG}`,
        tiers: [{ name: "Last", pricePaise: 50000, quantityTotal: 5, quantitySold: 5 }],
      },
      {
        slug: "draft",
        title: `Draft Event ${TAG}`,
        status: "DRAFT",
        tiers: [{ name: "GA", pricePaise: 50000, quantityTotal: 10 }],
      },
    ],
  });

  freeEventId = seeded.eventIds.free;
  paidEventId = seeded.eventIds.paid;
  soldOutEventId = seeded.eventIds.soldout;
  draftEventId = seeded.eventIds.draft;

  const tiers = await db().ticketType.findMany({
    where: { eventId: { in: [freeEventId, paidEventId, soldOutEventId] } },
    select: { id: true, eventId: true },
  });
  freeTierId = tiers.find((t) => t.eventId === freeEventId)!.id;
  paidTierId = tiers.find((t) => t.eventId === paidEventId)!.id;
  soldOutTierId = tiers.find((t) => t.eventId === soldOutEventId)!.id;
});

test.afterAll(async () => {
  if (hasDatabase) {
    await db().webhookEvent.deleteMany({ where: { eventId: { startsWith: TAG } } });
    await purge(TAG);
  }
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/checkout/hold
// ─────────────────────────────────────────────────────────────────────────────

test("a hold on a free event opens a PENDING order and skips the gateway", async ({ request }) => {
  test.setTimeout(120_000);

  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: freeEventId, buyer: buyer(), items: [{ ticketTypeId: freeTierId, quantity: 2 }] },
  });

  expect(res.status(), await res.text()).toBe(201);
  const body = await res.json();
  expect(body.success).toBe(true);

  // §4.7: a ₹0 total never touches Razorpay, and nothing about the response pretends otherwise.
  expect(body.data.requiresPayment).toBe(false);
  expect(body.data.razorpay).toBeNull();
  expect(body.data.money.totalPaise).toBe(0);
  expect(body.data.ticketCount).toBe(2);
  expect(body.data.reference).toBeTruthy();
  expect(new Date(body.data.expiresAt).getTime()).toBeGreaterThan(Date.now());

  // The seats are actually off sale — the counter moved, not just the response.
  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: freeTierId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier.quantityHeld).toBe(2);
  expect(tier.quantitySold).toBe(0);
});

test("a sold-out tier is refused with 409 and says what is left", async ({ request }) => {
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: soldOutEventId, buyer: buyer(), items: [{ ticketTypeId: soldOutTierId, quantity: 1 }] },
  });

  // 409, not 400: the request was well formed and a smaller cart might succeed.
  expect(res.status()).toBe(409);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.reason).toBe("SOLD_OUT");
  // The numbers are the useful part — without them the buyer reloads the page to learn them.
  expect(Array.isArray(body.availability)).toBe(true);
  expect(body.availability[0]).toMatchObject({ quantityAvailable: 0 });
});

test("a draft event is a 404, indistinguishable from one that never existed", async ({ request }) => {
  const draftTier = await db().ticketType.findFirstOrThrow({
    where: { eventId: draftEventId },
    select: { id: true },
  });

  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: draftEventId, buyer: buyer(), items: [{ ticketTypeId: draftTier.id, quantity: 1 }] },
  });
  expect(res.status()).toBe(404);

  const unknown = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: `${TAG}-nope`, buyer: buyer(), items: [{ ticketTypeId: draftTier.id, quantity: 1 }] },
  });
  expect(unknown.status()).toBe(404);

  // Neither response may confirm the draft exists.
  expect(await res.text()).not.toContain(`Draft Event ${TAG}`);
});

test("a paid cart fails closed when the gateway is unconfigured", async ({ request }) => {
  // The credentials are withheld from this run on purpose (see the file header). The point of
  // the assertion is that an unreachable gateway produces a refusal, never a free ticket.
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: paidEventId, buyer: buyer(), items: [{ ticketTypeId: paidTierId, quantity: 1 }] },
  });

  expect(res.status()).toBe(503);
  const body = await res.json();
  expect(body.success).toBe(false);

  // The order exists and is PENDING — the hold was taken before the gateway step — but it is
  // emphatically not PAID, and no ticket was minted.
  const paid = await db().order.count({ where: { eventId: paidEventId, status: "PAID" } });
  expect(paid).toBe(0);
  expect(await db().ticket.count({ where: { eventId: paidEventId } })).toBe(0);
});

test("a malformed cart is rejected before any seat moves", async ({ request }) => {
  const before = await db().ticketType.findUniqueOrThrow({
    where: { id: freeTierId },
    select: { quantityHeld: true },
  });

  // One bucket for the whole loop, and five requests — deliberately under the limit of 6, so
  // a 429 here would be a real regression in the schema rather than the limiter firing.
  const ip = fromIp();

  for (const data of [
    {},
    { eventId: freeEventId, buyer: buyer(), items: [] },
    { eventId: freeEventId, buyer: { name: "x", email: "not-an-email" }, items: [{ ticketTypeId: freeTierId, quantity: 1 }] },
    { eventId: freeEventId, buyer: buyer(), items: [{ ticketTypeId: freeTierId, quantity: 0 }] },
    { eventId: freeEventId, buyer: buyer(), items: [{ ticketTypeId: freeTierId, quantity: 9999 }] },
  ]) {
    const res = await request.post("/api/checkout/hold", { headers: ip, data });
    expect(res.status(), JSON.stringify(data)).toBe(400);
  }

  const after = await db().ticketType.findUniqueOrThrow({
    where: { id: freeTierId },
    select: { quantityHeld: true },
  });
  expect(after.quantityHeld).toBe(before.quantityHeld);
});

test("the rate limiter actually stops a burst from one caller", async ({ request }) => {
  // This is the endpoint's primary DoS defence, not a nicety: every accepted request takes
  // real seats off sale for the hold TTL before any money is involved. A limiter that does
  // not fire means one caller can hold an event sold out for the cost of some HTTP.
  const ip = fromIp();
  const send = () =>
    request.post("/api/checkout/hold", {
      headers: ip,
      // Deliberately invalid, so a request that gets *through* still reserves nothing — the
      // assertion is about the limiter, and the test should not depend on inventory.
      data: { eventId: freeEventId, buyer: buyer(), items: [] },
    });

  const statuses: number[] = [];
  for (let i = 0; i < 10; i++) statuses.push((await send()).status());

  expect(statuses.filter((s) => s === 429).length, statuses.join(",")).toBeGreaterThan(0);
  // And the limit binds where it was configured: the first six get through to validation.
  expect(statuses.slice(0, 6).every((s) => s === 400)).toBe(true);

  // A different caller is unaffected — the bucket is per client, not global.
  const other = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: freeEventId, buyer: buyer(), items: [] },
  });
  expect(other.status()).toBe(400);
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/checkout/confirm — the one that must not double-issue
// ─────────────────────────────────────────────────────────────────────────────

test("confirming a free order mints tickets exactly once, however many times it is called", async ({
  request,
}) => {
  test.setTimeout(120_000);

  const held = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: freeEventId, buyer: buyer("-idem"), items: [{ ticketTypeId: freeTierId, quantity: 3 }] },
  });
  expect(held.status()).toBe(201);
  const orderId = (await held.json()).data.orderId as string;

  const first = await request.post("/api/checkout/confirm", { data: { orderId } });
  expect(first.status(), await first.text()).toBe(200);
  const firstBody = await first.json();
  expect(firstBody.data.status).toBe("PAID");
  expect(firstBody.data.alreadyPaid).toBe(false);
  expect(firstBody.data.ticketCount).toBe(3);

  // Three more confirms, two of them concurrent — a double-clicked button and a retry.
  const again = await request.post("/api/checkout/confirm", { data: { orderId } });
  expect(again.status()).toBe(200);
  expect((await again.json()).data.alreadyPaid).toBe(true);

  const [a, b] = await Promise.all([
    request.post("/api/checkout/confirm", { data: { orderId } }),
    request.post("/api/checkout/confirm", { data: { orderId } }),
  ]);
  expect(a.status()).toBe(200);
  expect(b.status()).toBe(200);

  // The assertion the whole spine exists for: one payment, one batch of tickets.
  const tickets = await db().ticket.count({ where: { orderId } });
  expect(tickets, "a confirmed order must never re-issue its tickets").toBe(3);

  // And the hold was converted rather than left holding seats.
  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: freeTierId },
    select: { quantitySold: true },
  });
  expect(tier.quantitySold).toBe(3);
});

test("a paid order cannot be confirmed without a verifiable payment", async ({ request }) => {
  // Seeded directly: /hold cannot open a paid order while the gateway is withheld, and the
  // point here is the confirm guard, not how the row got there.
  const order = await db().order.create({
    data: {
      orgId: (await db().event.findUniqueOrThrow({ where: { id: paidEventId }, select: { orgId: true } })).orgId,
      eventId: paidEventId,
      reference: `${TAG}-UNVERIFIED`,
      status: "PENDING",
      buyerName: "Unverified Buyer",
      buyerEmail: `unverified@${TAG}.test`,
      subtotalPaise: 150000,
      totalPaise: 150000,
      razorpayOrderId: `order_${TAG}_unverified`,
    },
    select: { id: true },
  });

  // No payment reference at all.
  const bare = await request.post("/api/checkout/confirm", { data: { orderId: order.id } });
  expect(bare.status()).toBe(400);

  // A forged signature over a well-formed pair.
  const forged = await request.post("/api/checkout/confirm", {
    data: {
      orderId: order.id,
      razorpay_order_id: `order_${TAG}_unverified`,
      razorpay_payment_id: `pay_${TAG}_forged`,
      razorpay_signature: "deadbeef".repeat(8),
    },
  });
  expect(forged.status()).toBe(400);

  // A genuine-looking payment that belongs to a different gateway order.
  const mismatched = await request.post("/api/checkout/confirm", {
    data: {
      orderId: order.id,
      razorpay_order_id: `order_${TAG}_somebody_else`,
      razorpay_payment_id: `pay_${TAG}_x`,
    },
  });
  expect(mismatched.status()).toBe(409);

  // Nothing moved.
  const after = await db().order.findUniqueOrThrow({
    where: { id: order.id },
    select: { status: true },
  });
  expect(after.status).toBe("PENDING");
  expect(await db().ticket.count({ where: { orderId: order.id } })).toBe(0);
});

test("confirming an unknown order is a 404", async ({ request }) => {
  const res = await request.post("/api/checkout/confirm", { data: { orderId: `${TAG}-missing` } });
  expect(res.status()).toBe(404);
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/webhooks/razorpay
// ─────────────────────────────────────────────────────────────────────────────

function sign(body: string): string {
  return createHmac("sha256", WEBHOOK_SECRET).update(body, "utf8").digest("hex");
}

function capturedEvent(razorpayOrderId: string, paymentId: string, amountPaise: number) {
  return JSON.stringify({
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: razorpayOrderId,
          amount: amountPaise,
          status: "captured",
          method: "upi",
          fee: 300,
        },
      },
    },
  });
}

test("an unsigned or wrongly-signed webhook is refused and never processed", async ({ request }) => {
  const body = capturedEvent(`order_${TAG}_sig`, `pay_${TAG}_sig`, 150000);

  const unsigned = await request.post("/api/webhooks/razorpay", {
    headers: { "content-type": "application/json" },
    data: body,
  });
  expect(unsigned.status()).toBe(401);

  const wrong = await request.post("/api/webhooks/razorpay", {
    headers: { "content-type": "application/json", "x-razorpay-signature": "f".repeat(64) },
    data: body,
  });
  expect(wrong.status()).toBe(401);

  // A signature over a *different* body — the exact shape of a replayed-but-tampered payload.
  const tampered = await request.post("/api/webhooks/razorpay", {
    headers: {
      "content-type": "application/json",
      "x-razorpay-signature": sign(capturedEvent(`order_${TAG}_other`, `pay_${TAG}_other`, 1)),
    },
    data: body,
  });
  expect(tampered.status()).toBe(401);

  // Nothing was recorded: a refused webhook must not even leave a WebhookEvent row, or the
  // insert-first dedupe becomes a way for an attacker to suppress a real event.
  expect(await db().webhookEvent.count({ where: { eventId: { contains: `${TAG}_sig` } } })).toBe(0);
});

test("a payment.captured we can never match is recorded and acknowledged, not retried forever", async ({
  request,
}) => {
  test.setTimeout(60_000);

  // The order row is written at /hold, before the buyer ever reaches the gateway, so by the
  // time a payment is captured it has normally existed for minutes. An unmatched payment is
  // therefore much more likely to be one this system did not sell — a dashboard payment link,
  // another integration on the same merchant account — than a race.
  //
  // The route retries briefly to cover the narrow race, then gives up and answers 200. The
  // earlier behaviour (unconditional 500) turned one unmatched payment into 24 hours of
  // retries and alert emails, burying the single delivery a human needed to look at.
  const body = capturedEvent(`order_${TAG}_orphan`, `pay_${TAG}_orphan`, 150000);
  const res = await request.post("/api/webhooks/razorpay", {
    headers: {
      "content-type": "application/json",
      "x-razorpay-signature": sign(body),
      "x-razorpay-event-id": `${TAG}-orphan-1`,
    },
    data: body,
  });

  expect(res.status()).toBe(200);
  expect((await res.json()).data.processed).toBe(false);

  // Acknowledging is not discarding. The delivery is recorded with its reason and left
  // unprocessed, so reconciliation can find the money that arrived with nothing behind it.
  const row = await db().webhookEvent.findFirstOrThrow({ where: { eventId: `${TAG}-orphan-1` } });
  expect(row.processedAt).toBeNull();
  expect(row.error).toContain("ORDER_NOT_FOUND");
  expect(row.payload).toBeTruthy();
});

test("a replayed webhook is acknowledged once and processed once", async ({ request }) => {
  const eventId = `${TAG}-replay-1`;
  // `payment.failed` for an order we do not have returns early instead of throwing, which is
  // what makes it the right probe for the dedupe: the second delivery has to be refused by
  // the unique index, not by the handler happening to fail the same way twice.
  const body = JSON.stringify({
    event: "payment.failed",
    payload: {
      payment: { entity: { id: `pay_${TAG}_replay`, order_id: `order_${TAG}_replay`, status: "failed" } },
    },
  });
  const headers = {
    "content-type": "application/json",
    "x-razorpay-signature": sign(body),
    "x-razorpay-event-id": eventId,
  };

  const first = await request.post("/api/webhooks/razorpay", { headers, data: body });
  expect(first.status()).toBe(200);
  expect((await first.json()).data.processed).toBe(true);

  const second = await request.post("/api/webhooks/razorpay", { headers, data: body });
  expect(second.status()).toBe(200);
  // 200 so Razorpay stops retrying, `processed: false` because nothing ran a second time.
  expect((await second.json()).data.processed).toBe(false);

  const rows = await db().webhookEvent.count({ where: { eventId } });
  expect(rows, "the unique index is what makes replay a database fact").toBe(1);
});

test("an event type we do not act on is still recorded and acknowledged", async ({ request }) => {
  // A receiver that 4xxs on an unrelated event turns every gateway feature into a retry storm.
  const eventId = `${TAG}-refund-created`;
  const body = JSON.stringify({
    event: "refund.created",
    payload: { payment: { entity: { id: `pay_${TAG}_refund`, order_id: `order_${TAG}_refund` } } },
  });

  const res = await request.post("/api/webhooks/razorpay", {
    headers: {
      "content-type": "application/json",
      "x-razorpay-signature": sign(body),
      "x-razorpay-event-id": eventId,
    },
    data: body,
  });

  expect(res.status()).toBe(200);
  const row = await db().webhookEvent.findFirstOrThrow({ where: { eventId } });
  expect(row.eventType).toBe("refund.created");
  expect(row.processedAt).not.toBeNull();
});

test("a signed payment.captured pays the matching order and mints once", async ({ request }) => {
  test.setTimeout(120_000);

  // Seed a PENDING paid order with a gateway order id, as /hold would have done had the
  // gateway been reachable.
  const { orgId } = await db().event.findUniqueOrThrow({
    where: { id: paidEventId },
    select: { orgId: true },
  });
  const rzpOrderId = `order_${TAG}_webhook`;
  const order = await db().order.create({
    data: {
      orgId,
      eventId: paidEventId,
      reference: `${TAG}-WEBHOOK`,
      status: "PENDING",
      buyerName: "Webhook Buyer",
      buyerEmail: `webhook@${TAG}.test`,
      subtotalPaise: 150000,
      totalPaise: 150000,
      razorpayOrderId: rzpOrderId,
      items: { create: [{ ticketTypeId: paidTierId, quantity: 1, unitPricePaise: 150000, tierNameSnapshot: "Regular" }] },
    },
    select: { id: true },
  });

  // The order needs a live hold, because markOrderPaid consumes one — that is the invariant
  // that stops a payment minting seats nobody reserved.
  const hold = await db().hold.create({
    data: {
      eventId: paidEventId,
      orderId: order.id,
      status: "ACTIVE",
      expiresAt: new Date(Date.now() + 10 * 60_000),
      items: { create: [{ ticketTypeId: paidTierId, quantity: 1 }] },
    },
    select: { id: true },
  });
  await db().ticketType.update({
    where: { id: paidTierId },
    data: { quantityHeld: { increment: 1 } },
  });
  expect(hold.id).toBeTruthy();

  const body = capturedEvent(rzpOrderId, `pay_${TAG}_webhook`, 150000);
  const headers = {
    "content-type": "application/json",
    "x-razorpay-signature": sign(body),
    "x-razorpay-event-id": `${TAG}-captured-1`,
  };

  const res = await request.post("/api/webhooks/razorpay", { headers, data: body });
  expect(res.status(), await res.text()).toBe(200);

  const paidOrder = await db().order.findUniqueOrThrow({
    where: { id: order.id },
    select: { status: true, razorpayPaymentId: true },
  });
  expect(paidOrder.status).toBe("PAID");
  expect(paidOrder.razorpayPaymentId).toBe(`pay_${TAG}_webhook`);
  expect(await db().ticket.count({ where: { orderId: order.id } })).toBe(1);

  // Now the race this whole design exists to survive: the buyer's browser confirms the same
  // payment the webhook just settled. It must report success and issue nothing further.
  const confirm = await request.post("/api/checkout/confirm", { data: { orderId: order.id } });
  expect(confirm.status()).toBe(200);
  expect((await confirm.json()).data.alreadyPaid).toBe(true);
  expect(await db().ticket.count({ where: { orderId: order.id } })).toBe(1);
});
