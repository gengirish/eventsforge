import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg } from "./helpers";

/**
 * Comp invites over HTTP — `POST /api/events/[id]/invites`, and the public checkout's refusal
 * of an `inviteOnly` tier.
 *
 * `tests/unit/invites.test.ts` already drives `inviteAttendee()` against a real Postgres and
 * asserts the counters, the duplicate rule and every override. What that cannot reach is this
 * layer, and three properties live only here:
 *
 *   - **The role floor.** `requireRole("MANAGER")` is a line in a handler; whether it is
 *     actually on this handler is decidable only by calling it as a SCANNER.
 *   - **The tenant scope over the wire.** An organizer naming another org's event must get 404,
 *     not 403 — confirming the record exists is the leak.
 *   - **That public checkout really cannot buy a crew tier.** The unit suite proves `takeHold()`
 *     refuses it. This proves nothing above `takeHold()` quietly routes around it, which is the
 *     shape of every "the guard was there, the caller wasn't" bug in this codebase.
 *
 * ── There is no successful-email assertion, deliberately ─────────────────────
 *
 * `NEXT_PUBLIC_APP_URL` is unset for this run, so `unusableBaseUrl()` refuses the `localhost`
 * origin and delivery fails — the same posture `order-delivery.spec.ts` takes and for the same
 * reason. That makes `delivered: false` the branch this file can pin, and it happens to be the
 * more valuable one: an invite whose ticket minted and whose mail never left must say so, or an
 * organizer marks somebody down as invited and they arrive at a door expecting a list they were
 * never told about.
 */

const TAG = `inv-${Date.now().toString(36)}`;

let orgId = "";
let ownerId = "";
let managerId = "";
let scannerId = "";
let outsiderEventId = "";
let eventId = "";
let draftEventId = "";
let crewTierId = "";
let paidTierId = "";
let draftCrewTierId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async ({ request }) => {
  // A hook gets the test timeout, not its own, and 30s does not cover two cold Turbopack route
  // compiles plus the seed — see `order-delivery.spec.ts`.
  test.setTimeout(180_000);
  if (!hasDatabase) return;

  /*
   * Warm the routes sequentially until each answers JSON.
   *
   * Under `next dev` an uncompiled route does not 404 as itself — Next serves its own not-found
   * page as `text/html`, which satisfies a status assertion without the handler ever running.
   * Every handler is wrapped in `withApiErrors()`, so a JSON body is proof the route compiled;
   * an HTML body proves only that Next answered. `registration-file.spec.ts` carries the full
   * diagnosis.
   */
  for (const path of ["/api/events/warm/invites", "/api/checkout/hold"]) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await request.post(path, { data: {} });
      if ((res.headers()["content-type"] ?? "").includes("application/json")) break;
    }
  }

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Invite Org ${TAG}`,
    events: [
      {
        slug: "ev",
        title: `Invite Event ${TAG}`,
        tiers: [
          { name: "Crew", pricePaise: 0, quantityTotal: 20, inviteOnly: true },
          { name: "GA", pricePaise: 30_000, quantityTotal: 50, inviteOnly: false },
        ],
      },
      {
        slug: "draft",
        title: `Unpublished Event ${TAG}`,
        status: "DRAFT",
        tiers: [{ name: "Crew", pricePaise: 0, quantityTotal: 10, inviteOnly: true }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds.ev;
  draftEventId = seeded.eventIds.draft;

  const tiers = await db().ticketType.findMany({
    where: { eventId },
    select: { id: true, name: true },
  });
  crewTierId = tiers.find((t) => t.name === "Crew")!.id;
  paidTierId = tiers.find((t) => t.name === "GA")!.id;
  draftCrewTierId = (
    await db().ticketType.findFirstOrThrow({
      where: { eventId: draftEventId },
      select: { id: true },
    })
  ).id;

  managerId = await seedAdmin({ tag: TAG, orgId, role: "MANAGER" });
  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  const other = await seedOrg({
    tag: `${TAG}-other`,
    orgName: `Outsider Org ${TAG}`,
    events: [
      {
        slug: "ev",
        title: `Outsider Event ${TAG}`,
        tiers: [{ name: "Crew", pricePaise: 0, quantityTotal: 5, inviteOnly: true }],
      },
    ],
  });
  outsiderEventId = other.eventIds.ev;
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(`${TAG}-other`);
    await purge(TAG);
  }
  await disconnect();
});

let seq = 0;
function guest() {
  seq += 1;
  return { name: `Guest ${seq}`, email: `guest-${seq}-${TAG}@example.test` };
}

// ─────────────────────────────────────────────────────────────────────────────
// Who may call it
// ─────────────────────────────────────────────────────────────────────────────

test("refuses an anonymous caller", async ({ request }) => {
  const res = await request.post(`/api/events/${eventId}/invites`, {
    data: { ticketTypeId: crewTierId, ...guest() },
  });
  expect(res.status()).toBe(401);
  // Proof the handler ran rather than Next answering with its own HTML — see the warm-up above.
  expect(res.headers()["content-type"]).toContain("application/json");
});

test("refuses a SCANNER — the floor is MANAGER", async ({ request }) => {
  const res = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(scannerId),
    data: { ticketTypeId: crewTierId, ...guest() },
  });
  expect(res.status()).toBe(403);
});

test("admits a MANAGER", async ({ request }) => {
  const res = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(managerId),
    data: { ticketTypeId: crewTierId, ...guest() },
  });
  expect(res.status()).toBe(201);
});

test("404s another organization's event without confirming it exists", async ({ request }) => {
  const res = await request.post(`/api/events/${outsiderEventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: crewTierId, ...guest() },
  });
  expect(res.status()).toBe(404);

  // And the outsider's tier is untouched — the refusal happened before any seat was considered.
  const tier = await db().ticketType.findFirstOrThrow({
    where: { eventId: outsiderEventId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier).toEqual({ quantityHeld: 0, quantitySold: 0 });
});

// ─────────────────────────────────────────────────────────────────────────────
// What it produces
// ─────────────────────────────────────────────────────────────────────────────

test("issues a real ticket and reports the failed email separately", async ({ request }) => {
  const person = guest();
  const res = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: crewTierId, ...person, note: "Co-host" },
  });

  expect(res.status()).toBe(201);
  const body = await res.json();
  expect(body.success).toBe(true);
  expect(body.data.ticketCount).toBe(1);
  // The whole point of the DTO carrying both. No public origin is configured for this run, so
  // the mint succeeded and the send could not.
  expect(body.data.delivered).toBe(false);
  expect(body.data.deliveryError).toBeTruthy();

  const order = await db().order.findUniqueOrThrow({
    where: { id: body.data.orderId },
    select: {
      status: true,
      totalPaise: true,
      razorpayPaymentId: true,
      verificationNote: true,
      deliveredAt: true,
      tickets: { select: { status: true, attendeeEmail: true, token: true } },
    },
  });

  expect(order.status).toBe("PAID");
  expect(order.totalPaise).toBe(0);
  // A comp is a free order, not a manually settled one: no `manual_…` reference is synthesized,
  // because no money was collected anywhere.
  expect(order.razorpayPaymentId).toBeNull();
  expect(order.verificationNote).toBe("Co-host");
  // The undelivered order stays visibly undelivered rather than being quietly marked done.
  expect(order.deliveredAt).toBeNull();
  expect(order.tickets).toHaveLength(1);
  expect(order.tickets[0].status).toBe("ISSUED");
  expect(order.tickets[0].attendeeEmail).toBe(person.email);
});

test("the invited person's wallet page works", async ({ request }) => {
  // The end of the chain, and the only assertion that says the comp is a real admission rather
  // than a row. Nothing about the token is invite-specific — which is the property being pinned.
  const person = guest();
  const res = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: crewTierId, ...person },
  });
  expect(res.status()).toBe(201);
  const { data } = await res.json();

  const ticket = await db().ticket.findFirstOrThrow({
    where: { orderId: data.orderId },
    select: { token: true },
  });

  const page = await request.get(`/t/${ticket.token}`);
  expect(page.status()).toBe(200);
  expect(await page.text()).toContain(person.name);
});

test("issues against an unpublished event", async ({ request }) => {
  // The gate the override exists for: crew are invited before the page goes live.
  const res = await request.post(`/api/events/${draftEventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: draftCrewTierId, ...guest() },
  });
  expect(res.status()).toBe(201);
});

// ─────────────────────────────────────────────────────────────────────────────
// What it refuses
// ─────────────────────────────────────────────────────────────────────────────

test("refuses a paid tier, and says why", async ({ request }) => {
  const res = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: paidTierId, ...guest() },
  });

  expect(res.status()).toBe(409);
  const body = await res.json();
  expect(body.reason).toBe("TIER_NOT_FREE");
  // The message is the entire value of a 409 here — the organizer's next action is "make a ₹0
  // tier", and a generic "could not issue" does not carry it.
  expect(body.error).toMatch(/free ticket type/i);

  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: paidTierId },
    select: { quantityHeld: true, quantitySold: true },
  });
  expect(tier).toEqual({ quantityHeld: 0, quantitySold: 0 });
});

test("refuses a second invite to the same person", async ({ request }) => {
  const person = guest();
  const first = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: crewTierId, ...person },
  });
  expect(first.status()).toBe(201);

  const second = await request.post(`/api/events/${eventId}/invites`, {
    headers: identity(ownerId),
    data: { ticketTypeId: crewTierId, ...person },
  });
  expect(second.status()).toBe(409);
  expect((await second.json()).reason).toBe("ALREADY_INVITED");
});

// ─────────────────────────────────────────────────────────────────────────────
// The half that is not about invites at all
// ─────────────────────────────────────────────────────────────────────────────

test("public checkout cannot hold an invite-only tier", async ({ request }) => {
  // A ₹0 crew tier that anybody holding its cuid can claim is a giveaway with an obscurity
  // control in front of it. `hidden` would not have stopped this — it only unlists.
  const res = await request.post("/api/checkout/hold", {
    data: {
      eventId,
      items: [{ ticketTypeId: crewTierId, quantity: 1 }],
      buyer: { name: "Walk In", email: `walkin-${TAG}@example.test` },
    },
  });

  // 404, not a message naming the tier: this endpoint is anonymous, and a precise refusal would
  // make it an oracle for which cuids are live crew tiers.
  expect(res.status()).toBe(404);

  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: crewTierId },
    select: { quantityHeld: true },
  });
  expect(tier.quantityHeld).toBe(0);
});

test("the invite tier is not listed on the public event page", async ({ page }) => {
  const event = await db().event.findUniqueOrThrow({
    where: { id: eventId },
    select: { slug: true },
  });
  await page.goto(`/e/${event.slug}`);

  await expect(page.getByText("GA", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("Crew", { exact: false })).toHaveCount(0);
});
