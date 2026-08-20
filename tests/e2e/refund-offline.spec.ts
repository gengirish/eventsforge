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
 * Returning money that never went through the gateway.
 *
 * An order settled outside Razorpay — the direct-UPI rail, or cash at the door — carries a
 * synthesized `manual_…` reference, so `isGatewayRefundable()` refuses it and the refund is
 * recorded as an **offline liability**: terminal, not retryable, telling a human to pay the buyer
 * back through the channel that collected it. Three functions make that answerable and **none of
 * them moves money**: the organizer asks, the *buyer* answers, the organizer records the transfer
 * they made by hand.
 *
 * Two rows of CLAUDE.md's gap table meet here and neither had an e2e spec: the
 * `GATEWAY_UNREFUNDABLE` acknowledgement, and the offline destination rail itself.
 *
 * What only this layer reaches:
 *
 *   - **`/api/refund-claim` is public and `/api/refunds/*` is not.** Attendees have no accounts.
 *     The buyer's endpoint lives outside the `/api/refunds(.*)` prefix precisely so it can be
 *     reached without one, and the drift worth catching is that exception widening until an
 *     organizer's refund endpoint is public.
 *   - **Submit-once is a conditional UPDATE, not component state.** The link decides where a
 *     payment lands, which makes it a higher-value bearer credential than a ticket token. A
 *     replay has to be refused by Postgres, and a replay is an HTTP request.
 *   - **The four-state page.** Form → answered → expired → unknown are four different things to
 *     the person holding the link, and three of them are server-rendered branches.
 *   - **Recording a destination is not a refund.** Nothing here may touch `status`,
 *     `processedAt`, `Order.refundedPaise` or a ticket. That is the mirror of the collection
 *     side's rule that a claim mints nothing, and it is asserted the same way: by reading the
 *     whole row before and after.
 */

const TAG = `refoff-${Date.now().toString(36)}`;
const PRICE = 40_000; // ₹400

let orgId = "";
let ownerId = "";
let managerId = "";
let eventId = "";
let tierId = "";
let outsiderId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/** `/api/refund-claim` allows 8 per IP per 10 minutes — tight on purpose, because a guessed token
 *  redirects money rather than admitting one person. A distinct address per submit keeps the
 *  limiter out of the way of the assertions. */
let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `203.0.113.${150 + (ipCounter % 100)}` };
}

test.beforeAll(async ({ request }) => {
  // **A hook gets the test timeout, not its own**, and the default 30s does not cover four
  // cold Turbopack route compiles plus the seed. `test.setTimeout()` inside `beforeAll` raises
  // the hook's budget; without it this file failed at the hook and took every test in it with it,
  // which is the serial-mode cascade that makes one slow compile look like a broken feature.
  test.setTimeout(180_000);

  if (!hasDatabase) return;

  // `next dev` answers 404 for a route it has not compiled yet, not 500 — so a cold first hit
  // reads as a routing miss where this file expects an authorization result. Same warm-up
  // `refunds.spec.ts` does, for the same reason.
  await Promise.allSettled([
    request.post("/api/refunds", { data: {} }),
    request.post("/api/refund-claim", { data: {} }),
    request.post("/api/refunds/warm/request-vpa", { data: {} }),
    request.post("/api/refunds/warm/payout", { data: {} }),
  ]);

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Offline Refund Org ${TAG}`,
    collectionVpa: "offline.fixture@okaxis",
    collectionVpaName: "Offline Fixture",
    events: [
      {
        slug: "ev",
        title: `Offline Refund Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: PRICE, quantityTotal: 80 }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds.ev;
  tierId = (
    await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })
  ).id;

  // Asking for a destination is OWNER-only, so the interesting refusal is a legitimate colleague
  // being turned away, not an anonymous request.
  managerId = await seedAdmin({ tag: TAG, orgId, role: "MANAGER" });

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

/**
 * A PAID order settled **outside** the gateway, the way a verified UPI order is: a synthesized
 * `manual_…` reference. That single column is what routes the whole refund down this rail.
 */
async function offlineOrder(suffix: string) {
  seq += 1;
  const t = await seedTicket({
    tag: TAG,
    orgId,
    eventId,
    ticketTypeId: tierId,
    attendeeName: `Holder ${suffix}`,
    suffix: `${suffix}${seq}`,
    totalPaise: PRICE,
    paymentModeSnapshot: "UPI_VPA",
    razorpayPaymentId: `manual_${TAG}_${seq}`,
  });
  await db().ticketType.update({ where: { id: tierId }, data: { quantitySold: { increment: 1 } } });
  return t;
}

/** The same, settled through Razorpay — the rail that needs no UPI address at all. */
async function gatewayOrder(suffix: string) {
  seq += 1;
  const t = await seedTicket({
    tag: TAG,
    orgId,
    eventId,
    ticketTypeId: tierId,
    attendeeName: `Holder ${suffix}`,
    suffix: `${suffix}${seq}`,
    totalPaise: PRICE,
    razorpayPaymentId: `pay_${TAG}${seq}`.slice(0, 40),
  });
  await db().ticketType.update({ where: { id: tierId }, data: { quantitySold: { increment: 1 } } });
  return t;
}

/** Queue a refund and return its id. `acknowledgeOfflineRefund` is the caller's choice, because
 *  whether it is required is itself under test. */
async function queueRefund(
  request: APIRequestContext,
  orderId: string,
  opts: { acknowledge?: boolean } = {}
) {
  const res = await request.post("/api/refunds", {
    headers: identity(ownerId),
    data: {
      orderId,
      reason: "e2e offline refund",
      ...(opts.acknowledge ? { acknowledgeOfflineRefund: true } : {}),
    },
  });
  return res;
}

async function refundIdFor(orderId: string): Promise<string> {
  return (await db().refund.findFirstOrThrow({ where: { orderId }, select: { id: true } })).id;
}

const refundRow = (id: string) =>
  db().refund.findUniqueOrThrow({
    where: { id },
    select: {
      status: true,
      processedAt: true,
      amountPaise: true,
      buyerVpa: true,
      buyerVpaCollectedAt: true,
      vpaClaimToken: true,
      vpaClaimExpiresAt: true,
      payoutReference: true,
      payoutMarkedAt: true,
      payoutMarkedByAdminId: true,
    },
  });

function requestVpa(
  request: APIRequestContext,
  refundId: string,
  opts: { who?: string; replace?: boolean } = {}
) {
  return request.post(`/api/refunds/${refundId}/request-vpa`, {
    headers: identity(opts.who ?? ownerId),
    data: opts.replace ? { replace: true } : {},
  });
}

function submitVpa(request: APIRequestContext, claimToken: string, vpa: string) {
  return request.post("/api/refund-claim", { headers: fromIp(), data: { claimToken, vpa } });
}

function payout(
  request: APIRequestContext,
  refundId: string,
  payoutReference: string,
  who = ownerId
) {
  return request.post(`/api/refunds/${refundId}/payout`, {
    headers: identity(who),
    data: { payoutReference },
  });
}

/** `/refund/<token>` from the `claimPath` the request returns. */
async function mintLink(request: APIRequestContext, refundId: string): Promise<string> {
  const res = await requestVpa(request, refundId);
  expect(res.status(), await res.text()).toBe(200);
  const path: string = (await res.json()).data.claimPath;
  return path.slice("/refund/".length);
}

// ─────────────────────────────────────────────────────────────────────────────
// The acknowledgement — asked before the void, not after
// ─────────────────────────────────────────────────────────────────────────────

test("an offline order refuses a refund until the organizer accepts they must send it by hand", async ({
  request,
}) => {
  const t = await offlineOrder("ack");
  const sold = await db().ticketType.findUniqueOrThrow({
    where: { id: tierId },
    select: { quantitySold: true },
  });

  const refused = await queueRefund(request, t.orderId);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).reason).toBe("GATEWAY_UNREFUNDABLE");

  // **Refused before the void, which is the irreversible half.** Asking afterwards is what once
  // left a real attendee with no ticket, no money, and an order reading REFUNDED.
  const ticket = await db().ticket.findUniqueOrThrow({
    where: { id: t.ticketId },
    select: { status: true },
  });
  expect(ticket.status).toBe("ISSUED");
  expect(await db().refund.count({ where: { orderId: t.orderId } })).toBe(0);
  expect(
    (await db().ticketType.findUniqueOrThrow({ where: { id: tierId }, select: { quantitySold: true } }))
      .quantitySold
  ).toBe(sold.quantitySold);

  // Acknowledged, it proceeds exactly like any other refund: the ticket dies and the seat goes
  // back. The acknowledgement is about who sends the money, not about whether the void happens.
  const accepted = await queueRefund(request, t.orderId, { acknowledge: true });
  expect([200, 201]).toContain(accepted.status());
  expect(
    (await db().ticket.findUniqueOrThrow({ where: { id: t.ticketId }, select: { status: true } }))
      .status
  ).toBe("REFUNDED");
  expect(
    (await db().order.findUniqueOrThrow({ where: { id: t.orderId }, select: { refundedPaise: true } }))
      .refundedPaise
  ).toBe(PRICE);
});

// ─────────────────────────────────────────────────────────────────────────────
// Who may ask, and for which refunds
// ─────────────────────────────────────────────────────────────────────────────

test("asking the buyer for a destination is OWNER-only and org-scoped", async ({ request }) => {
  const t = await offlineOrder("authz");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);

  const anon = await request.post(`/api/refunds/${refundId}/request-vpa`, { data: {} });
  expect(anon.status()).toBe(401);
  expect((await anon.json()).success).toBe(false);

  // A MANAGER may work the order queue and verify UPI payments; deciding where the organization's
  // money is sent is the OWNER's, matching `POST /api/refunds` itself.
  expect((await requestVpa(request, refundId, { who: managerId })).status()).toBe(403);

  // Another org's OWNER gets 404 rather than 403 — the id is scoped in the query, so a foreign
  // refund simply does not exist.
  expect((await requestVpa(request, refundId, { who: outsiderId })).status()).toBe(404);

  // Nothing was minted by any of them.
  expect((await refundRow(refundId)).vpaClaimToken).toBeNull();
});

test("a refund Razorpay will return on its own is never asked for a UPI address", async ({
  request,
}) => {
  const t = await gatewayOrder("gw");
  // No acknowledgement needed — this one *can* go back the way it came.
  expect([200, 201]).toContain((await queueRefund(request, t.orderId)).status());
  const refundId = await refundIdFor(t.orderId);

  const res = await requestVpa(request, refundId);
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toMatch(/razorpay/i);

  // Asking anyway would generate a support conversation about money already on its way, and it
  // trains people to type payment details into links they were sent.
  expect((await refundRow(refundId)).vpaClaimToken).toBeNull();
});

// ─────────────────────────────────────────────────────────────────────────────
// The buyer's endpoint is public; the organizer's is not
// ─────────────────────────────────────────────────────────────────────────────

test("the buyer's route takes an anonymous caller and the organizer's refuses one", async ({
  request,
}) => {
  const t = await offlineOrder("public");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);

  // Attendees have no accounts (BLUEPRINT §2), so this must reach its handler with no session at
  // all. A well-formed but unknown token proves it got there: 404 is the handler's answer, while
  // 401 would mean it never ran.
  const unknown = await request.post("/api/refund-claim", {
    headers: fromIp(),
    data: { claimToken: "x".repeat(43), vpa: "someone@okicici" },
  });
  expect(unknown.status()).toBe(404);
  expect((await unknown.json()).success).toBe(false);

  // The organizer's half of the same rail, one path segment away, refuses the same caller.
  expect(
    (await request.post(`/api/refunds/${refundId}/request-vpa`, { data: {} })).status()
  ).toBe(401);
  expect((await request.post(`/api/refunds/${refundId}/payout`, { data: {} })).status()).toBe(401);

  // Note what this does and does not pin. Under `E2E_BYPASS_CLERK=1` the middleware is a
  // pass-through, so the 401s above come from `requireRole()` in the handler, not from
  // `src/middleware.ts`. What is proved here is the handler-side half — the buyer's route carries
  // no role guard and the organizer's carry one — which is the half that decides whether an
  // attendee can answer at all. The path-prefix half is `src/middleware.ts`'s
  // `"/api/refunds(.*)"`, and the reason `refund-claim` sits outside that prefix rather than
  // behind a negative lookahead in the matcher is that a drifting exception there fails in the
  // dangerous direction.
});

// ─────────────────────────────────────────────────────────────────────────────
// The claim page, all four of its states
// ─────────────────────────────────────────────────────────────────────────────

test("the page shows enough to recognise the refund and nothing that rewards guessing", async ({
  page,
  request,
}) => {
  const t = await offlineOrder("view");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);
  const token = await mintLink(request, refundId);

  const order = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { reference: true, buyerEmail: true, buyerName: true },
  });

  await page.goto(`/refund/${token}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(/where should we send/i);

  // Enough for the holder to answer "is this really mine?" — the amount, the event, who is asking.
  const body = await page.locator("body").innerText();
  expect(body).toContain("₹400");
  expect(body).toContain(order.reference);
  expect(body).toContain(`Offline Refund Event ${TAG}`);
  expect(body).toContain(`Offline Refund Org ${TAG}`);

  // And nothing more. The page is reachable by anyone holding the link, so it must not confirm
  // the buyer's identity to someone who guessed one.
  expect(body).not.toContain(order.buyerEmail);
  expect(body).not.toContain(order.buyerName);
  expect(body).not.toContain(t.code);

  // A bearer-credential URL, never indexed — same posture as `/t/[token]`.
  const robots = await page.locator('meta[name="robots"]').getAttribute("content");
  expect(robots).toMatch(/noindex/);
});

test("an unknown link 404s; an expired one explains itself instead", async ({ page, request }) => {
  // Never existed: indistinguishable from any other bad URL.
  const missing = await request.get(`/refund/${"z".repeat(43)}`);
  expect(missing.status()).toBe(404);

  const t = await offlineOrder("expired");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);
  const token = await mintLink(request, refundId);

  await db().refund.update({
    where: { id: refundId },
    data: { vpaClaimExpiresAt: new Date(Date.now() - 60_000) },
  });

  // "This link has expired, ask for a new one" and "this link never existed" are different
  // problems, and a buyer owed money has to be able to tell which one they have.
  await page.goto(`/refund/${token}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText(/expired/i);
  await expect(page.getByText(/has not been cancelled/i)).toBeVisible();

  // The API agrees with the page — 410, not a 404 and not a silent accept.
  const res = await submitVpa(request, token, "late@okhdfcbank");
  expect(res.status()).toBe(410);
  expect((await refundRow(refundId)).buyerVpa).toBeNull();
});

// ─────────────────────────────────────────────────────────────────────────────
// The buyer answers — once
// ─────────────────────────────────────────────────────────────────────────────

test("the buyer names a destination in the browser, and the link will not take a second one", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);

  const t = await offlineOrder("submit");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);
  const token = await mintLink(request, refundId);

  // Everything about the refund as it stands, so "recording a destination is not a refund" can be
  // asserted as an equality rather than as three hand-picked fields.
  const before = await refundRow(refundId);
  const orderBefore = await db().order.findUniqueOrThrow({
    where: { id: t.orderId },
    select: { status: true, refundedPaise: true },
  });

  await page.goto(`/refund/${token}`);
  await page.getByLabel("Your UPI ID").fill("Asha.Rao@OKICICI");
  await page.getByRole("button", { name: /send this to the organizer/i }).click();

  // The form says plainly that it has not moved any money — a page that implies otherwise
  // generates a "where is my refund" message an hour later.
  const done = page.getByRole("status");
  await expect(done).toBeVisible({ timeout: 30_000 });
  await expect(done).toContainText(/thanks/i);
  await expect(done).toContainText(/manual transfer/i);

  const after = await refundRow(refundId);
  // Lower-cased on the way in, the same way `payoutVpa` and `collectionVpa` already are — three
  // places storing a UPI address that disagree about case is one address looking like two.
  expect(after.buyerVpa).toBe("asha.rao@okicici");
  expect(after.buyerVpaCollectedAt).not.toBeNull();

  // **Nothing else moved.** The total was bumped when the refund was queued, in the same
  // transaction as the void, and stays true whether or not anyone ever types a VPA.
  expect(after.status).toBe(before.status);
  expect(after.processedAt).toEqual(before.processedAt);
  expect(after.amountPaise).toBe(before.amountPaise);
  expect(after.payoutMarkedAt).toBeNull();
  expect(
    await db().order.findUniqueOrThrow({
      where: { id: t.orderId },
      select: { status: true, refundedPaise: true },
    })
  ).toEqual(orderBefore);

  // Reloading shows the answer back rather than an empty form — the buyer can check what they
  // sent, and cannot be walked into overwriting it.
  await page.reload();
  await expect(page.getByText("asha.rao@okicici")).toBeVisible();
  await expect(page.getByLabel("Your UPI ID")).toHaveCount(0);

  // And the guarantee is in Postgres, not in that missing form. A leaked link must not be able to
  // replace a destination the buyer has already given — this one decides where a payment lands,
  // which makes it worth more than a ticket token.
  const replay = await submitVpa(request, token, "attacker@okaxis");
  expect(replay.status()).toBe(409);
  expect((await refundRow(refundId)).buyerVpa).toBe("asha.rao@okicici");
});

test("a destination that is not a UPI id is refused before anything is written", async ({
  request,
}) => {
  const t = await offlineOrder("badvpa");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);
  const token = await mintLink(request, refundId);

  for (const bad of ["not-a-vpa", "9876543210", "asha@", "@okicici"]) {
    const res = await submitVpa(request, token, bad);
    expect(res.status(), bad).toBe(400);
  }
  expect((await refundRow(refundId)).buyerVpa).toBeNull();

  // The link still works afterwards — a typo must not consume the one answer the buyer gets.
  expect((await submitVpa(request, token, "asha@okhdfcbank")).status()).toBe(200);
});

// ─────────────────────────────────────────────────────────────────────────────
// Re-issuing, and the point after which it is a fiction
// ─────────────────────────────────────────────────────────────────────────────

test("re-issuing needs an explicit replace, and kills the previous link", async ({ request }) => {
  const t = await offlineOrder("replace");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);

  const first = await mintLink(request, refundId);
  expect((await submitVpa(request, first, "wrong@okaxis")).status()).toBe(200);

  // A mis-click must not silently discard an address the buyer has already given.
  const unacknowledged = await requestVpa(request, refundId);
  expect(unacknowledged.status()).toBe(409);
  expect((await refundRow(refundId)).buyerVpa).toBe("wrong@okaxis");

  const res = await requestVpa(request, refundId, { replace: true });
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(body.data.replaced).toBe(true);
  const second: string = body.data.claimPath.slice("/refund/".length);
  expect(second).not.toBe(first);

  // The old destination is cleared with the old token — issuing a fresh link while a stale
  // address sits on the row is how an organizer pays the address the buyer just corrected.
  const row = await refundRow(refundId);
  expect(row.buyerVpa).toBeNull();
  expect(row.buyerVpaCollectedAt).toBeNull();

  // And the old link is dead, not merely superseded.
  expect((await submitVpa(request, first, "wrong@okaxis")).status()).toBe(404);
  expect((await submitVpa(request, second, "right@okicici")).status()).toBe(200);
  expect((await refundRow(refundId)).buyerVpa).toBe("right@okicici");
});

// ─────────────────────────────────────────────────────────────────────────────
// The transfer the organizer actually made
// ─────────────────────────────────────────────────────────────────────────────

test("a payout needs a destination first, records one reference, and cannot be re-pointed after", async ({
  request,
}) => {
  const t = await offlineOrder("payout");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);

  // Nothing to pay to yet. The destination comes from the buyer, so there is no organizer-typed
  // shortcut past this.
  const early = await payout(request, refundId, "N226081234567890");
  expect(early.status()).toBe(409);
  expect((await early.json()).error).toMatch(/no upi address/i);

  const token = await mintLink(request, refundId);
  expect((await submitVpa(request, token, "asha@okhdfcbank")).status()).toBe(200);

  // **Deliberately not validated as a UTR.** `normalizeUtr()` enforces the twelve digits a UPI app
  // returns; an offline refund is often paid by IMPS or NEFT, whose references are neither. A
  // stricter rule pushes organizers into inventing a number to get past the form.
  const before = await refundRow(refundId);

  const res = await payout(request, refundId, " N226081234567890 ");
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).data.payoutReference).toBe("N226081234567890");

  const row = await refundRow(refundId);
  expect(row.payoutReference).toBe("N226081234567890");
  expect(row.payoutMarkedAt).not.toBeNull();
  expect(row.payoutMarkedByAdminId).not.toBeNull();
  // `status` is untouched. An offline refund is terminal at whatever the engine decided, and
  // recording that a human made the transfer does not retroactively make the gateway able to —
  // what changes is that the row can now answer whether the money went.
  expect(row.status).toBe(before.status);
  expect(row.processedAt).toEqual(before.processedAt);

  // Recorded once. A second reference would overwrite the answer to "what did we actually send?".
  const twice = await payout(request, refundId, "N999999999999999");
  expect(twice.status()).toBe(409);
  expect((await refundRow(refundId)).payoutReference).toBe("N226081234567890");

  // And the destination can no longer be changed — re-pointing after the money has gone records a
  // fiction.
  const late = await requestVpa(request, refundId, { replace: true });
  expect(late.status()).toBe(409);
  expect((await late.json()).error).toMatch(/already been paid/i);
  expect((await refundRow(refundId)).buyerVpa).toBe("asha@okhdfcbank");

  const empty = await payout(request, refundId, "   ");
  expect(empty.status()).toBe(400);
});

test("recording a payout is OWNER-only and org-scoped", async ({ request }) => {
  const t = await offlineOrder("payauthz");
  await queueRefund(request, t.orderId, { acknowledge: true });
  const refundId = await refundIdFor(t.orderId);
  const token = await mintLink(request, refundId);
  expect((await submitVpa(request, token, "asha@okhdfcbank")).status()).toBe(200);

  expect((await payout(request, refundId, "REF1", managerId)).status()).toBe(403);
  expect((await payout(request, refundId, "REF1", outsiderId)).status()).toBe(404);
  expect((await refundRow(refundId)).payoutMarkedAt).toBeNull();
});
