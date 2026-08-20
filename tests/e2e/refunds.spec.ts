import { test, expect } from "@playwright/test";
import {
  db,
  disconnect,
  hasDatabase,
  identity,
  loadEnvLocal,
  purge,
  seedAdmin,
  seedOrg,
  seedTicket,
  type SeededTicket,
} from "./helpers";

/**
 * `/api/refunds` over HTTP, and the invariants the engine promises.
 *
 * `tests/unit/refunds.test.ts` already proves the concurrency properties against a real
 * Postgres. This covers what a unit test cannot: that the route is OWNER-guarded, that the
 * request shape is validated before anything is written, and that the three-way `ticketIds`
 * switch behaves at the HTTP boundary.
 *
 * Two behaviours here are deliberate product decisions rather than bugs, and both are pinned
 * so a future "fix" has to argue with a failing test:
 *
 *   - a **checked-in ticket cannot be voided** (RESOLVED decision 2), and comes back as
 *     `CHECKED_IN` — distinct from `ALREADY_VOIDED`, because they are different facts to a
 *     human standing at a door;
 *   - a **money-only refund for the full total strands the seats** — the order reads REFUNDED
 *     while every ticket stays ISSUED and `quantitySold` never moves. The dashboard guards
 *     this with confirmation copy; the API does not, and that asymmetry is intentional.
 */

const TAG = `refund-${Date.now().toString(36)}`;
const PRICE = 40_000; // ₹400, matching the real tier this was exercised against

let orgId = "";
let eventId = "";
let tierId = "";
let ownerId = "";
let managerId = "";

test.describe.configure({ mode: "serial" });

/** Its own rate-limit bucket, distinct from scanner.spec.ts — see the note there. */
test.use({ extraHTTPHeaders: { "x-forwarded-for": "203.0.113.91" } });

test.beforeAll(async ({ request }) => {
  loadEnvLocal();
  test.skip(!hasDatabase, "needs DATABASE_URL");

  // Warm the routes this spec borrows from the scanner.
  //
  // `next dev` compiles a route the first time it is hit, and `scanner.spec.ts` is compiling
  // these same three in a sibling worker. Paying that cost inside a 30s test made
  // "a refunded ticket then fails check-in" fail in the full suite while passing alone —
  // a measurement artifact, not a defect, and exactly the kind of flake that gets a real
  // failure dismissed later. The responses are ignored; only the compile matters.
  await Promise.allSettled([
    request.get("/api/events/warm/manifest"),
    request.post("/api/scan/warm/auth", { data: { pin: "0000" } }),
    request.post("/api/tickets/warm/checkin", { data: { eventId: "warm", code: "warm" } }),
    // And this file's own route. `next dev` answers **404** for a route it has not compiled yet,
    // not a 500 — so the first test in the file, which asserts an anonymous caller gets 401, was
    // reading a routing miss as an authorization result. It passed alone and failed in the full
    // file, which is the signature of a cold compile rather than a defect.
    request.post("/api/refunds", { data: {} }),
  ]);

  const seeded = await seedOrg({
    tag: TAG,
    events: [
      {
        slug: "ref",
        title: "Refundable Event",
        tiers: [{ name: "GA", pricePaise: PRICE, quantityTotal: 50, quantitySold: 0 }],
      },
    ],
  });

  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds.ref;
  tierId = (await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })).id;

  // A MANAGER in the same org — refunds are OWNER-only, and the interesting failure is a
  // legitimate colleague being refused, not an anonymous request.
  managerId = await seedAdmin({ tag: TAG, orgId, role: "MANAGER" });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/**
 * A paid order whose tier counter reflects the sale, so ledger assertions mean something.
 *
 * **Settled through the gateway, stated rather than implied.** Every test in this file is about
 * the refund engine's own behaviour — voiding, seat return, idempotency, the over-refund guard —
 * and each assumes the money *can* go back the way it came. `seedTicket` used to leave
 * `razorpayPaymentId` null, which `isGatewayRefundable()` reads as an offline settlement; once
 * the `GATEWAY_UNREFUNDABLE` acknowledgement guard landed, every refund in this file started
 * being refused 409 before it voided anything, and because the file runs serially the first
 * failure took the other six tests with it. The rail an offline order actually takes is covered
 * by `refund-offline.spec.ts`; here it is the gateway one, and it says so.
 */
async function paidTicket(suffix: string, opts: { checkedIn?: boolean } = {}): Promise<SeededTicket> {
  const t = await seedTicket({
    tag: TAG,
    orgId,
    eventId,
    ticketTypeId: tierId,
    attendeeName: `Holder ${suffix}`,
    suffix,
    totalPaise: PRICE,
    razorpayPaymentId: `pay_${TAG}${suffix}`.slice(0, 40),
    checkedInAt: opts.checkedIn ? new Date() : undefined,
  });
  await db().ticketType.update({ where: { id: tierId }, data: { quantitySold: { increment: 1 } } });
  return t;
}

const soldNow = async () =>
  (await db().ticketType.findUniqueOrThrow({ where: { id: tierId }, select: { quantitySold: true } }))
    .quantitySold;

// ─────────────────────────────────────────────────────────────────────────────
// Authorization
// ─────────────────────────────────────────────────────────────────────────────

test("refunds are OWNER-only, and anonymous callers never reach the handler", async ({ request }) => {
  const anon = await request.post("/api/refunds", { data: { orderId: "x" } });
  expect(anon.status()).toBe(401);

  const t = await paidTicket("authz");
  const asManager = await request.post("/api/refunds", {
    headers: identity(managerId),
    data: { orderId: t.orderId, requestKey: `${TAG}-authz` },
  });
  expect(asManager.status()).toBe(403);

  // Nothing was written on the refused attempt.
  expect(await db().refund.count({ where: { orderId: t.orderId } })).toBe(0);
  expect(
    (await db().ticket.findUniqueOrThrow({ where: { id: t.ticketId }, select: { status: true } })).status
  ).toBe("ISSUED");
});

// ─────────────────────────────────────────────────────────────────────────────
// The money path
// ─────────────────────────────────────────────────────────────────────────────

test("a full refund voids the ticket and returns the seat", async ({ request }) => {
  const t = await paidTicket("full");
  const before = await soldNow();

  const res = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: { orderId: t.orderId, reason: "e2e full refund" },
  });
  expect([200, 201]).toContain(res.status());

  const order = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { status: true, refundedPaise: true },
  });
  expect(order.status).toBe("REFUNDED");
  expect(order.refundedPaise).toBe(PRICE);

  const ticket = await db().ticket.findUniqueOrThrow({
    where: { id: t.ticketId },
    select: { status: true },
  });
  expect(ticket.status).toBe("REFUNDED");
  expect(await soldNow(), "the seat goes back on sale").toBe(before - 1);
});

test("the same requestKey twice produces one refund, not two", async ({ request }) => {
  const t = await paidTicket("idem");
  const before = await soldNow();
  const key = `${TAG}-idem-fixed`;

  const first = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: { orderId: t.orderId, idempotencyKey: key },
  });
  expect([200, 201]).toContain(first.status());

  const second = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: { orderId: t.orderId, idempotencyKey: key },
  });
  // A repeat is not an error — the caller asked for a state that already holds.
  expect([200, 201, 409]).toContain(second.status());

  expect(await db().refund.count({ where: { orderId: t.orderId } })).toBe(1);
  expect(await soldNow(), "the seat is returned once, not twice").toBe(before - 1);
});

test("a refunded ticket then fails check-in", async ({ request }) => {
  const t = await paidTicket("thenscan");
  await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: { orderId: t.orderId },
  });

  await db().event.update({ where: { id: eventId }, data: { scannerPinHash: null } });
  const pinRes = await request.put(`/api/events/${eventId}/scanner-pin`, {
    headers: identity(ownerId),
    data: { pin: "778899" },
  });
  expect(pinRes.status()).toBe(200);

  const auth = await request.post(`/api/scan/${eventId}/auth`, { data: { pin: "778899" } });
  const token = (await auth.json()).data.token as string;

  const { signQr } = await import("./helpers");
  const scan = await request.post(`/api/tickets/${t.ticketId}/checkin`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { eventId, qr: signQr(t.ticketId) },
  });
  expect(scan.status()).toBe(403);
  expect((await scan.json()).reason).toBe("REFUNDED");
});

// ─────────────────────────────────────────────────────────────────────────────
// The two decisions that look like bugs
// ─────────────────────────────────────────────────────────────────────────────

test("a checked-in ticket is never voided, and says CHECKED_IN rather than a bare count", async ({
  request,
}) => {
  const t = await paidTicket("scanned", { checkedIn: true });
  const before = await soldNow();

  const res = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: { orderId: t.orderId, ticketIds: [t.ticketId] },
  });

  const body = await res.json();
  const ticket = await db().ticket.findUniqueOrThrow({
    where: { id: t.ticketId },
    select: { status: true },
  });

  expect(ticket.status, "someone who walked through the door keeps their seat").toBe("ISSUED");
  expect(await soldNow()).toBe(before);
  // Whether this is a refusal or a success carrying skips, the reason must be legible.
  expect(JSON.stringify(body)).toContain("CHECKED_IN");
});

test("a money-only refund returns money and strands the seat, by design", async ({ request }) => {
  const t = await paidTicket("goodwill");
  const before = await soldNow();

  const res = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: {
      orderId: t.orderId,
      ticketIds: [],
      amountPaise: PRICE,
      idempotencyKey: `${TAG}-goodwill`,
      reason: "e2e goodwill",
    },
  });
  expect([200, 201]).toContain(res.status());

  const order = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { status: true, refundedPaise: true },
  });
  const ticket = await db().ticket.findUniqueOrThrow({
    where: { id: t.ticketId },
    select: { status: true },
  });

  expect(order.refundedPaise).toBe(PRICE);
  expect(order.status).toBe("REFUNDED");
  // The hazard the dashboard warns about: money back, ticket still valid, seat never returned.
  expect(ticket.status).toBe("ISSUED");
  expect(await soldNow(), "the seat is NOT recovered — this is the documented trap").toBe(before);
});

test("an over-refund is refused by the application, never by the CHECK constraint", async ({ request }) => {
  const t = await paidTicket("over");

  const res = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: {
      orderId: t.orderId,
      ticketIds: [],
      amountPaise: PRICE * 3,
      idempotencyKey: `${TAG}-over`,
    },
  });
  expect(res.status()).toBeGreaterThanOrEqual(400);
  // A 500 here would mean Order_refunded_check fired — the backstop, not the guard.
  expect(res.status(), "the application must refuse before Postgres has to").toBeLessThan(500);

  const order = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { refundedPaise: true },
  });
  expect(order.refundedPaise).toBe(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Dashboard
// ─────────────────────────────────────────────────────────────────────────────

test("the orders dashboard is Clerk-gated and lists a seeded order", async ({ page, request }) => {
  const anon = await request.get("/dashboard/orders", { maxRedirects: 0 });
  expect([302, 307]).toContain(anon.status());

  const t = await paidTicket("dash");
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto(`/dashboard/orders/${t.orderId}`);
  await expect(page.getByText(t.orderRef, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
});
