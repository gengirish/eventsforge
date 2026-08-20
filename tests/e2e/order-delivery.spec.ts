import { expect, test, type APIRequestContext } from "@playwright/test";
import {
  db,
  disconnect,
  hasDatabase,
  identity,
  purge,
  seedAdmin,
  seedOrg,
  seedTicket,
} from "./helpers";

/**
 * Getting a ticket to its holder a second time — `POST /api/orders/[id]/resend` and
 * `GET /api/orders/[id]/whatsapp-forward`. Both had unit tests and no spec.
 *
 * ── What this file deliberately does not do ──────────────────────────────────
 *
 * **There is no successful-send assertion here, and adding one would be a mistake.**
 * `NEXT_PUBLIC_APP_URL` is unset for this run, so `siteUrl()` is `http://localhost:3000` and
 * `unusableBaseUrl()` refuses it. That is not a limitation being worked around — it is the single
 * most valuable branch either endpoint has. A ticket email's entire value is a link, and a dead
 * link is indistinguishable from a live one until the buyer taps it; a manual `fulfillOrder()`
 * retry once mailed a real buyer a `http://localhost:3000/t/…` link and nothing in the system
 * objected, because from its point of view the send had succeeded. The guard is deliberately not
 * gated on `NODE_ENV` — the machine that made that mistake was in development and the recipient
 * was not — which is exactly why it is reachable from here.
 *
 * Same posture `uploads.spec.ts` takes toward the unconfigured Blob token, and for the same
 * reason: the degraded path is what CI's *bare* job runs, and it is the behaviour worth pinning.
 * A green send would need a public origin and a live AgentMail key, and would mail fixture
 * addresses on domains that do not exist — every one a hard bounce against the sending domain.
 *
 * So what is covered is the half that a unit test cannot reach: the role floor, the tenant scope,
 * the refusals, the rate limit's *key*, and the fact that a failed send leaves the order visibly
 * undelivered rather than quietly marked done.
 */

const TAG = `deliv-${Date.now().toString(36)}`;
const PRICE = 30_000;

let orgId = "";
let ownerId = "";
let managerId = "";
let scannerId = "";
let outsiderId = "";
let eventId = "";
let tierId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async ({ request }) => {
  // **A hook gets the test timeout, not its own**, and the default 30s does not cover two
  // cold Turbopack route compiles plus the seed. `test.setTimeout()` inside `beforeAll` raises
  // the hook's budget; without it this file failed at the hook and took every test in it with it,
  // which is the serial-mode cascade that makes one slow compile look like a broken feature.
  test.setTimeout(180_000);

  if (!hasDatabase) return;

  // `next dev` answers 404 for an uncompiled route, which would read as "order not found" here.
  await Promise.allSettled([
    request.post("/api/orders/warm/resend", { data: {} }),
    request.get("/api/orders/warm/whatsapp-forward"),
  ]);

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Delivery Org ${TAG}`,
    events: [
      {
        slug: "ev",
        title: `Delivery Event ${TAG}`,
        tiers: [{ name: "GA", pricePaise: PRICE, quantityTotal: 100 }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds.ev;
  tierId = (
    await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })
  ).id;

  managerId = await seedAdmin({ tag: TAG, orgId, role: "MANAGER" });
  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  const other = await seedOrg({ tag: `${TAG}-other`, orgName: `Outsider Org ${TAG}` });
  outsiderId = other.clerkUserId;
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(`${TAG}-other`);
    await purge(TAG);
  }
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

let seq = 0;

async function paidOrder(suffix: string, opts: { phone?: string } = {}) {
  seq += 1;
  return seedTicket({
    tag: TAG,
    orgId,
    eventId,
    ticketTypeId: tierId,
    attendeeName: `Holder ${suffix}`,
    suffix: `${suffix}${seq}`,
    totalPaise: PRICE,
    buyerPhone: opts.phone ?? "+919876543210",
    attendeePhone: opts.phone ?? "+919876543210",
  });
}

function resend(request: APIRequestContext, orderId: string, who = managerId) {
  return request.post(`/api/orders/${orderId}/resend`, { headers: identity(who) });
}

function forward(request: APIRequestContext, orderId: string, who = managerId) {
  return request.get(`/api/orders/${orderId}/whatsapp-forward`, { headers: identity(who) });
}

// ─────────────────────────────────────────────────────────────────────────────
// Resend
// ─────────────────────────────────────────────────────────────────────────────

test("a resend is MANAGER-gated and org-scoped", async ({ request }) => {
  const t = await paidOrder("authz");

  const anon = await request.post(`/api/orders/${t.orderId}/resend`);
  expect(anon.status()).toBe(401);
  expect((await anon.json()).success).toBe(false);

  // A SCANNER works a door, not an inbox.
  expect((await resend(request, t.orderId, scannerId)).status()).toBe(403);

  // Another org's OWNER outranks a MANAGER everywhere and still gets 404 here: the read is
  // scoped, so a foreign order simply does not exist.
  expect((await resend(request, t.orderId, outsiderId)).status()).toBe(404);
});

test("an order with nothing to send says which of the two reasons applies", async ({ request }) => {
  // Unpaid: no tickets have been minted, so there is no ticket email to repeat.
  const pending = await db().order.create({
    data: {
      orgId,
      eventId,
      reference: `${TAG}-UNPAID`.toUpperCase(),
      status: "PENDING",
      buyerName: "Unpaid Buyer",
      buyerEmail: `unpaid@${TAG}.test`,
      subtotalPaise: PRICE,
      totalPaise: PRICE,
    },
    select: { id: true },
  });
  const unpaid = await resend(request, pending.id);
  expect(unpaid.status()).toBe(409);

  // Paid but ticketless — a money-only refund leaves exactly this shape, so it is a real state
  // rather than a contrived one, and it must not be confused with "not paid".
  const empty = await db().order.create({
    data: {
      orgId,
      eventId,
      reference: `${TAG}-NOTIX`.toUpperCase(),
      status: "PAID",
      buyerName: "Ticketless Buyer",
      buyerEmail: `notix@${TAG}.test`,
      subtotalPaise: PRICE,
      totalPaise: PRICE,
      paidAt: new Date(),
    },
    select: { id: true },
  });
  const noTickets = await resend(request, empty.id);
  expect(noTickets.status()).toBe(409);
  expect((await noTickets.json()).error).not.toBe((await unpaid.json()).error);
});

test("a send that cannot produce a usable link fails loudly and leaves the order undelivered", async ({
  request,
}) => {
  const t = await paidOrder("localhost");

  const res = await resend(request, t.orderId);

  // 502, not 500: the order and its tickets are fine and the request was valid — the send itself
  // could not go. `withApiErrors` would turn a throw into a generic 500 and lose that distinction.
  expect(res.status()).toBe(502);
  const body = await res.json();
  expect(body.success).toBe(false);

  const order = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { deliveredAt: true, deliveryError: true },
  });

  // **The property worth having.** A refused send must not mark the order delivered — the whole
  // failure mode being guarded against is a dead link reported as a live one. The reason is
  // recorded where an organizer will see it.
  expect(order.deliveredAt).toBeNull();
  expect(order.deliveryError).toBeTruthy();
  expect(order.deliveryError).toMatch(/localhost|NEXT_PUBLIC_APP_URL/i);

  // And the tickets are untouched — a failed email never invalidates a ticket that already exists
  // and is already scannable at `/t/[token]`.
  expect(
    (await db().ticket.findUniqueOrThrow({ where: { id: t.ticketId }, select: { status: true } }))
      .status
  ).toBe("ISSUED");
});

test("the rate limit is keyed on the order, not on the admin working through a backlog", async ({
  request,
}) => {
  test.setTimeout(120_000);

  const hammered = await paidOrder("limit");
  const untouched = await paidOrder("other");

  // Three in five minutes on one order.
  for (let i = 0; i < 3; i += 1) {
    const res = await resend(request, hammered.orderId);
    expect([200, 502], `attempt ${i + 1}`).toContain(res.status());
  }

  const fourth = await resend(request, hammered.orderId);
  expect(fourth.status()).toBe(429);
  expect((await fourth.json()).error).toMatch(/wait a few minutes/i);

  // **A different order is unaffected, and that is the whole design.** The harm being bounded is
  // one attendee's inbox filling up, which is a property of the order. A per-IP or per-admin key
  // would throttle an organizer working through a backlog of *different* orders while doing
  // nothing at all about several admins hammering one.
  const neighbour = await resend(request, untouched.orderId);
  expect(neighbour.status()).not.toBe(429);

  // And the same order is still limited for a *different* admin, which per-caller keying would
  // not achieve.
  expect((await resend(request, hammered.orderId, ownerId)).status()).toBe(429);
});

// ─────────────────────────────────────────────────────────────────────────────
// The manual WhatsApp forward
// ─────────────────────────────────────────────────────────────────────────────

test("the forward endpoint is MANAGER-gated, org-scoped, and refuses an order with no tickets", async ({
  request,
}) => {
  const t = await paidOrder("fwauthz");

  expect((await request.get(`/api/orders/${t.orderId}/whatsapp-forward`)).status()).toBe(401);
  expect((await forward(request, t.orderId, scannerId)).status()).toBe(403);
  expect((await forward(request, t.orderId, outsiderId)).status()).toBe(404);

  const pending = await db().order.create({
    data: {
      orgId,
      eventId,
      reference: `${TAG}-FWUNPAID`.toUpperCase(),
      status: "PENDING",
      buyerName: "Unpaid Buyer",
      buyerEmail: `fwunpaid@${TAG}.test`,
      subtotalPaise: PRICE,
      totalPaise: PRICE,
    },
    select: { id: true },
  });
  // Only a paid order has tickets to forward.
  expect((await forward(request, pending.id)).status()).toBe(409);
});

test("the forward refuses to hand over a link the recipient cannot tell is dead", async ({
  request,
}) => {
  const t = await paidOrder("fwlink");

  const res = await forward(request, t.orderId);

  // `unusableBaseUrl()` applies here in full, unlike on the wallet page. There the sender reads
  // the message first, on the device that just loaded the origin being pasted; here the recipient
  // is somebody else and cannot tell a `localhost` link from a live one.
  expect(res.status()).toBe(502);
  expect((await res.json()).error).toMatch(/not configured/i);
});

test("the forward is a read — it sends nothing and writes nothing", async ({ request }) => {
  const t = await paidOrder("fwread");
  const logsBefore = await db().notificationLog.count({ where: { orgId } });

  await forward(request, t.orderId);

  // Nothing is sent by us: the endpoint returns finished `wa.me` URLs for the organizer to open
  // in their own WhatsApp. So there is no `NotificationLog` row, no opt-in check and no approved
  // template — which is exactly why this rail works today while every hub send answers
  // NOT_CONFIGURED.
  expect(await db().notificationLog.count({ where: { orgId } })).toBe(logsBefore);

  const order = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { deliveredAt: true, deliveryError: true },
  });
  expect(order.deliveredAt).toBeNull();
  expect(order.deliveryError).toBeNull();
});
