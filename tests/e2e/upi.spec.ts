import { expect, test, type APIRequestContext } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg } from "./helpers";

/**
 * The direct-UPI rail, end to end.
 *
 * This is the rail with no callback. There is no webhook to verify and no signature to check:
 * the buyer pays the organizer's own VPA from their own app, types back the twelve digits their
 * app gave them, and a human reads a bank statement and approves it. `tests/unit/upi.test.ts`
 * (139) and `upi-hold-ttl.test.ts` (15) cover the arithmetic and the TTL; both run with
 * `takeHold` mocked or with no database at all. Until this file the rail had **no e2e coverage
 * whatsoever**, which is the row CLAUDE.md's own gap table records.
 *
 * What only this layer can prove, and why each is here:
 *
 *   - **A claim is not a payment.** `claimUpiPayment()` writes two columns and mints nothing.
 *     Asserting that over HTTP — order still PENDING, zero tickets, counters untouched — is the
 *     guard against the whole rail degrading into *type twelve digits, get in free*.
 *   - **`Order_org_utr_unique` is a partial index in Postgres.** A unit test with a mocked
 *     client cannot observe it, and it is what makes a reference single-use per org — and what
 *     burns that reference for ever if a rejection leaves it in place.
 *   - **The hold is bounded by `endsAt`, never `startsAt`.** On 2026-08-18 a buyer bought eight
 *     minutes into a five-day event, was given the gateway rail's ten minutes, paid real money,
 *     and the reaper took the seats back three seconds after expiry. The arithmetic was always
 *     right; the defect was which field the call site passed, and the parameters are positionally
 *     identical. The assertion that catches it is on the TTL a real hold actually gets, which is
 *     what this file measures.
 *   - **Reject racing verify.** Both applied once, leaving a PAID order with a ticket, no payment
 *     reference, and a note saying the claim was rejected. The fix is one conjunct on the claim
 *     UPDATE (`requirePaymentClaim`); the sequential halves of that interleave are assertable
 *     here, and are.
 *
 * Nothing in this file needs Razorpay, which is rather the point: `playwright.config.ts`
 * withholds those credentials and this rail never wanted them.
 */

const TAG = `upi-${Date.now().toString(36)}`;
const PRICE = 50_000; // ₹500 — a round figure, so `am=500.00` is readable in a failure message.

const COLLECTION_VPA = "fixture.events@okhdfcbank";
const COLLECTION_NAME = "Fixture Events";

let orgId = "";
let ownerId = "";
let scannerId = "";
let upiEventId = "";
let upiTierId = "";
let upiSlug = "";
let freeTierId = "";
let gatewayEventId = "";
let gatewayTierId = "";

/**
 * A second org, deliberately with **no** `collectionVpa`, plus its own OWNER for the
 * cross-tenant assertions. Its slug starts with `TAG`, so `purge(TAG)` removes it too.
 */
let strandedEventId = "";
let strandedTierId = "";
let outsiderId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/**
 * A distinct client address per request.
 *
 * `/api/checkout/hold` allows 6 per IP per minute and `/api/checkout/claim` 10, and every
 * request in this file otherwise arrives from the same loopback address. Same device
 * `checkout.spec.ts` uses and for the same reason — without it, *which* test fails depends on
 * the order they ran in.
 */
let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `198.51.100.${100 + (ipCounter % 150)}` };
}

/**
 * A 12-digit reference, unique within this run.
 *
 * Uniqueness matters: `Order_org_utr_unique` spans every non-NULL row in the org regardless of
 * status, so a reused literal would make an unrelated test fail with `UTR_ALREADY_USED` — a real
 * refusal, which would read like a real bug. The org is created fresh per run, so a counter is
 * enough.
 */
let utrCounter = 0;
function nextUtr(): string {
  utrCounter += 1;
  return String(100_000_000_000 + utrCounter);
}

let buyerCounter = 0;
function buyer() {
  buyerCounter += 1;
  return {
    name: `UPI Buyer ${buyerCounter}`,
    email: `buyer-${buyerCounter}@${TAG}.test`.toLowerCase(),
    phone: `+9198${String(10_000_000 + buyerCounter)}`,
  };
}

test.beforeAll(async () => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `UPI Org ${TAG}`,
    collectionVpa: COLLECTION_VPA,
    collectionVpaName: COLLECTION_NAME,
    events: [
      {
        slug: "upi",
        title: `UPI Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [
          { name: "Regular", pricePaise: PRICE, quantityTotal: 60, maxPerOrder: 4 },
          { name: "Free", pricePaise: 0, quantityTotal: 20, sortOrder: 1 },
        ],
      },
      {
        slug: "gateway",
        title: `Gateway Event ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "Regular", pricePaise: PRICE, quantityTotal: 20 }],
      },
    ],
  });

  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  upiEventId = seeded.eventIds.upi;
  upiSlug = `${TAG}-upi`;
  gatewayEventId = seeded.eventIds.gateway;

  const tiers = await db().ticketType.findMany({
    where: { eventId: { in: [upiEventId, gatewayEventId] } },
    select: { id: true, eventId: true, pricePaise: true },
  });
  upiTierId = tiers.find((t) => t.eventId === upiEventId && t.pricePaise === PRICE)!.id;
  freeTierId = tiers.find((t) => t.eventId === upiEventId && t.pricePaise === 0)!.id;
  gatewayTierId = tiers.find((t) => t.eventId === gatewayEventId)!.id;

  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  // The organizer who never filled in a collection VPA — the state an org is in the moment
  // before it can sell on this rail at all.
  const stranded = await seedOrg({
    tag: `${TAG}-other`,
    orgName: `Stranded Org ${TAG}`,
    events: [
      {
        slug: "upi",
        title: `Stranded Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "Regular", pricePaise: PRICE, quantityTotal: 20 }],
      },
    ],
  });
  outsiderId = stranded.clerkUserId;
  strandedEventId = stranded.eventIds.upi;
  strandedTierId = (
    await db().ticketType.findFirstOrThrow({
      where: { eventId: strandedEventId },
      select: { id: true },
    })
  ).id;
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(`${TAG}-other`);
    await purge(TAG);
  }
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

type HoldData = {
  orderId: string;
  reference: string;
  expiresAt: string;
  requiresPayment: boolean;
  money: { totalPaise: number };
  razorpay: unknown;
  upi: {
    intentUri: string;
    vpa: string;
    payeeName: string;
    organizerName: string;
    amountPaise: number;
    reference: string;
  } | null;
};

/** A PENDING UPI order with seats held, taken the way a real buyer takes one. */
async function takeUpiHold(
  request: APIRequestContext,
  opts: { tierId?: string; quantity?: number } = {}
): Promise<HoldData> {
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId: upiEventId,
      buyer: buyer(),
      items: [{ ticketTypeId: opts.tierId ?? upiTierId, quantity: opts.quantity ?? 1 }],
    },
  });
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()).data as HoldData;
}

function claim(request: APIRequestContext, orderId: string, utr: string) {
  return request.post("/api/checkout/claim", { headers: fromIp(), data: { orderId, utr } });
}

function verify(request: APIRequestContext, orderId: string, who = ownerId, note?: string) {
  return request.post(`/api/orders/${orderId}/verify-payment`, {
    headers: identity(who),
    data: note ? { note } : {},
  });
}

function reject(request: APIRequestContext, orderId: string, who = ownerId, note?: string) {
  return request.post(`/api/orders/${orderId}/reject-payment`, {
    headers: identity(who),
    data: note ? { note } : {},
  });
}

const orderRow = (id: string) =>
  db().order.findUniqueOrThrow({
    where: { id },
    select: {
      status: true,
      upiUtr: true,
      paymentClaimedAt: true,
      verifiedAt: true,
      verifiedByAdminId: true,
      verificationNote: true,
      razorpayPaymentId: true,
      razorpayOrderId: true,
      paymentModeSnapshot: true,
    },
  });

const tierRow = (id = upiTierId) =>
  db().ticketType.findUniqueOrThrow({
    where: { id },
    select: { quantityHeld: true, quantitySold: true },
  });

// ─────────────────────────────────────────────────────────────────────────────
// The hold, and the instruction the buyer is given
// ─────────────────────────────────────────────────────────────────────────────

test("a UPI hold returns a payable intent, never a gateway handoff", async ({ request }) => {
  test.setTimeout(120_000);

  const hold = await takeUpiHold(request);

  expect(hold.requiresPayment).toBe(true);
  // Exactly one rail is offered. Both being non-null would mean an order payable twice, through
  // two systems that know nothing about each other.
  expect(hold.razorpay).toBeNull();
  expect(hold.upi).not.toBeNull();

  const upi = hold.upi!;
  expect(upi.vpa).toBe(COLLECTION_VPA);
  expect(upi.payeeName).toBe(COLLECTION_NAME);
  // U8: the page headline is the organization the buyer bought from, not the account holder.
  expect(upi.organizerName).toBe(`UPI Org ${TAG}`);
  expect(upi.amountPaise).toBe(PRICE);
  expect(upi.amountPaise).toBe(hold.money.totalPaise);
  expect(upi.reference).toBe(hold.reference);

  // The intent URI is the one artefact here that debits a real bank account, and it is assembled
  // from strings an organizer controls. Parse it rather than pattern-matching the whole string: a
  // `&` smuggled through `pn` would surface here as a wrong `am`, which is exactly the attack
  // `buildUpiIntentUri()`'s percent-encoding exists to stop.
  expect(upi.intentUri.startsWith("upi://pay?")).toBe(true);
  const params = new URLSearchParams(upi.intentUri.slice("upi://pay?".length));
  expect(params.get("pa")).toBe(COLLECTION_VPA);
  expect(params.get("pn")).toBe(COLLECTION_NAME);
  // Rupees with two decimals, from exact integer arithmetic on paise. ₹500 — not ₹50, not ₹5,000.
  expect(params.get("am")).toBe("500.00");
  expect(params.get("cu")).toBe("INR");
  expect(params.get("tr")).toBe(hold.reference);

  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PENDING");
  expect(order.paymentModeSnapshot).toBe("UPI_VPA");
  // Nothing was created on the merchant account. That is the whole promise of the rail: the money
  // goes buyer → organizer and IntelliForge is never in the path.
  expect(order.razorpayOrderId).toBeNull();
  expect(order.razorpayPaymentId).toBeNull();
});

test("the hold runs to the UPI TTL, not the gateway's ten minutes", async ({ request }) => {
  const hold = await takeUpiHold(request);

  const minutes = (new Date(hold.expiresAt).getTime() - Date.now()) / 60_000;

  // `VPA_HOLD_TTL_MINUTES` is 180, clamped down to the time left before the event *ends* and
  // floored at `HOLD_TTL_MINUTES`. The fixture event is three weeks out and runs eight hours, so
  // nothing clamps and the full window applies.
  //
  // **This is the assertion for the 2026-08-18 incident.** `upiHoldTtlMinutes()` was always
  // correct; the call site passed `startsAt` where it meant `endsAt`, and the two parameters are
  // positionally identical. A buyer eight minutes into a live event got ten minutes, paid, and
  // the reaper returned the seats three seconds after expiry — leaving money against an order
  // that could never mint. Asserting on the TTL a real hold receives is what closes that, because
  // the arithmetic under test was never the broken part.
  expect(minutes).toBeGreaterThan(170);
  expect(minutes).toBeLessThanOrEqual(181);

  const row = await db().hold.findFirstOrThrow({
    where: { orderId: hold.orderId },
    select: { status: true, expiresAt: true },
  });
  expect(row.status).toBe("ACTIVE");
  // The response is not telling the buyer a different deadline from the one the reaper enforces.
  expect(Math.abs(row.expiresAt.getTime() - new Date(hold.expiresAt).getTime())).toBeLessThan(2_000);
});

test("a UPI event whose organizer set no collection VPA refuses the cart, and holds nothing", async ({
  request,
}) => {
  const before = await tierRow(strandedTierId);

  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId: strandedEventId,
      buyer: buyer(),
      items: [{ ticketTypeId: strandedTierId, quantity: 1 }],
    },
  });

  // 409, not 400: the cart is well formed, the configuration on the other side is missing.
  expect(res.status()).toBe(409);
  const body = await res.json();
  expect(body.success).toBe(false);
  expect(body.reason).toBe("UPI_NOT_CONFIGURED");

  // Refused *before* an order exists — no half-made order sits in the queue with nowhere for its
  // money to go.
  expect(await db().order.count({ where: { eventId: strandedEventId } })).toBe(0);
  expect(await tierRow(strandedTierId)).toEqual(before);
});

test("a UPI event cannot be published while its organizer has no collection VPA", async ({
  request,
}) => {
  // The stranded org's event, put back into DRAFT so it can be asked to publish.
  await db().event.update({
    where: { id: strandedEventId },
    data: { status: "DRAFT", publishedAt: null },
  });

  const res = await request.patch(`/api/events/${strandedEventId}`, {
    headers: identity(outsiderId),
    data: { status: "PUBLISHED" },
  });

  // A cross-table invariant — `Event.paymentMode` and `Organization.collectionVpa` live on
  // different tables, and Postgres has no cross-row CHECK short of a trigger — so it is enforced
  // in the route, which makes it exactly the kind of rule that only an HTTP test observes.
  //
  // It is also the *right* place to stop this. Publishing is the moment the event becomes
  // buyable; letting it through would put a live listing in front of buyers whose every cart is
  // then refused `UPI_NOT_CONFIGURED` at checkout, which reads to them as a broken site rather
  // than as a setting the organizer has not filled in.
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toMatch(/upi/i);

  const after = await db().event.findUniqueOrThrow({
    where: { id: strandedEventId },
    select: { status: true, publishedAt: true },
  });
  expect(after.status).toBe("DRAFT");
  expect(after.publishedAt).toBeNull();
});

test("a free ticket on a UPI event skips the rail entirely", async ({ request }) => {
  const hold = await takeUpiHold(request, { tierId: freeTierId });

  expect(hold.requiresPayment).toBe(false);
  expect(hold.upi).toBeNull();
  expect(hold.razorpay).toBeNull();

  // And there is nothing to claim: putting a ₹0 order into the verification queue would put an
  // organizer in front of a decision about money that was never owed.
  const res = await claim(request, hold.orderId, nextUtr());
  expect(res.status()).toBe(409);
  expect((await res.json()).reason).toBe("FREE_ORDER");
});

// ─────────────────────────────────────────────────────────────────────────────
// The claim — the buyer's assertion, and nothing more
// ─────────────────────────────────────────────────────────────────────────────

test("a claim records a reference and mints absolutely nothing", async ({ request }) => {
  const hold = await takeUpiHold(request);
  const before = await tierRow();
  const utr = nextUtr();

  const res = await claim(request, hold.orderId, utr);
  expect(res.status(), await res.text()).toBe(200);
  const body = await res.json();
  expect(body.success).toBe(true);
  expect(body.data.utr).toBe(utr);
  expect(body.data.alreadyClaimed).toBe(false);

  // **The invariant this whole file exists for.** A claim is twelve digits typed by an untrusted
  // party. If any of the following moved, the rail would be an admission mechanism.
  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PENDING");
  expect(order.upiUtr).toBe(utr);
  expect(order.paymentClaimedAt).not.toBeNull();
  expect(order.verifiedAt).toBeNull();
  expect(await db().ticket.count({ where: { orderId: hold.orderId } })).toBe(0);

  // The counters are exactly where the hold left them — a claim does not convert a held seat, and
  // it does not extend the hold either. An unverified assertion must not be able to take an
  // inventory lock that anybody can take by typing twelve digits.
  expect(await tierRow()).toEqual(before);
  const held = await db().hold.findFirstOrThrow({
    where: { orderId: hold.orderId },
    select: { status: true },
  });
  expect(held.status).toBe("ACTIVE");
});

test("a reference is taken as typed — spacing forgiven, everything else refused", async ({
  request,
}) => {
  const hold = await takeUpiHold(request);
  const utr = nextUtr();

  // Buyers copy this out of an app, an SMS or a screenshot. Spaces come with it.
  const spaced = await claim(request, hold.orderId, ` ${utr.slice(0, 4)} ${utr.slice(4)} `);
  expect(spaced.status(), await spaced.text()).toBe(200);
  expect((await spaced.json()).data.utr).toBe(utr);
  expect((await orderRow(hold.orderId)).upiUtr).toBe(utr);

  // Nothing else is guessed at. This string is compared against a bank statement character by
  // character, so a normalisation that invents digits puts an unmatchable reference in a ledger.
  const other = await takeUpiHold(request);
  for (const bad of ["12345", "12345678901a", "UTR:123456789012", "1234-5678-9012"]) {
    const res = await claim(request, other.orderId, bad);
    expect(res.status(), `${bad} should be refused`).toBe(400);
    expect((await res.json()).reason).toBe("INVALID_UTR");
  }
  // Not one of them reached the column.
  expect((await orderRow(other.orderId)).upiUtr).toBeNull();
});

test("the same reference twice is a resubmit; a different one is refused, not swapped", async ({
  request,
}) => {
  const hold = await takeUpiHold(request);
  const first = nextUtr();

  expect((await claim(request, hold.orderId, first)).status()).toBe(200);

  // A buyer who taps twice, or reloads the confirmation page, is not doing anything wrong.
  const again = await claim(request, hold.orderId, first);
  expect(again.status()).toBe(200);
  const body = await again.json();
  expect(body.data.alreadyClaimed).toBe(true);
  expect(body.data.utr).toBe(first);

  // A *different* reference is refused rather than overwritten: the first may already be under a
  // human's eye, and silently swapping it under them is how the wrong payment gets approved.
  const second = await claim(request, hold.orderId, nextUtr());
  expect(second.status()).toBe(409);
  const refused = await second.json();
  expect(refused.reason).toBe("ALREADY_CLAIMED");
  // The message names the reference on file, so the buyer can tell which of their payments it is.
  expect(refused.error).toContain(first);
  expect((await orderRow(hold.orderId)).upiUtr).toBe(first);
});

test("one bank credit cannot be claimed by two orders in the same org", async ({ request }) => {
  const a = await takeUpiHold(request);
  const b = await takeUpiHold(request);
  const utr = nextUtr();

  expect((await claim(request, a.orderId, utr)).status()).toBe(200);

  // `Order_org_utr_unique` — a partial unique index over every non-NULL row in the org. Only a
  // real Postgres decides this, which is precisely why it cannot be a unit test.
  const res = await claim(request, b.orderId, utr);
  expect(res.status()).toBe(409);
  expect((await res.json()).reason).toBe("UTR_ALREADY_USED");
  expect((await orderRow(b.orderId)).upiUtr).toBeNull();
});

test("a gateway order cannot be claimed on the UPI rail", async ({ request }) => {
  const b = buyer();
  // The gateway is unconfigured for this run, so the handshake fails — but the order row is
  // written before that step, which is exactly the row this test needs.
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: { eventId: gatewayEventId, buyer: b, items: [{ ticketTypeId: gatewayTierId, quantity: 1 }] },
  });
  expect(res.status()).toBe(503);

  const order = await db().order.findFirstOrThrow({
    where: { eventId: gatewayEventId, buyerEmail: b.email },
    select: { id: true, paymentModeSnapshot: true },
  });
  expect(order.paymentModeSnapshot).toBe("GATEWAY");

  // `paymentModeSnapshot` is the only legitimate discriminator, and it refuses here. Accepting a
  // UTR against a gateway order would make that order payable through two unconnected systems.
  const claimed = await claim(request, order.id, nextUtr());
  expect(claimed.status()).toBe(409);
  expect((await claimed.json()).reason).toBe("NOT_UPI_ORDER");
});

// ─────────────────────────────────────────────────────────────────────────────
// Verification — the only path from a claim to a ticket
// ─────────────────────────────────────────────────────────────────────────────

test("verifying an order nobody has claimed mints nothing", async ({ request }) => {
  const hold = await takeUpiHold(request);
  const before = await tierRow();

  // The organizer's mis-click on the wrong row. There is no reference, no assertion, nobody
  // claiming to have paid — marking it paid would be a mint with no evidence at all.
  const res = await verify(request, hold.orderId);
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toMatch(/no upi payment has been reported/i);

  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PENDING");
  expect(await db().ticket.count({ where: { orderId: hold.orderId } })).toBe(0);
  expect(await tierRow()).toEqual(before);
});

test("verifying a claim mints the ticket, converts the hold, and is idempotent", async ({
  request,
}) => {
  test.setTimeout(120_000);

  const hold = await takeUpiHold(request, { quantity: 2 });
  const before = await tierRow();
  const utr = nextUtr();
  expect((await claim(request, hold.orderId, utr)).status()).toBe(200);

  const res = await verify(request, hold.orderId, ownerId, "Seen in the bank app");
  expect(res.status(), await res.text()).toBe(200);
  const data = (await res.json()).data;
  expect(data.status).toBe("PAID");
  expect(data.ticketCount).toBe(2);
  expect(data.verifiedAt).toBeTruthy();

  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PAID");
  expect(order.verifiedAt).not.toBeNull();
  expect(order.verifiedByAdminId).not.toBeNull();
  expect(order.verificationNote).toBe("Seen in the bank app");
  // The reference survives the mint. An order that admits someone and no longer records what paid
  // for it is unauditable.
  expect(order.upiUtr).toBe(utr);

  // Settled outside Razorpay, and the payment reference says so. This is what keeps
  // `isGatewayRefundable()` correctly refusing to send this money back through a gateway that has
  // never heard of it.
  expect(order.razorpayPaymentId?.startsWith("manual_")).toBe(true);

  expect(await db().ticket.count({ where: { orderId: hold.orderId, status: "ISSUED" } })).toBe(2);

  // The seats moved from held to sold — `consumeHold()` ran, and ran last.
  const after = await tierRow();
  expect(after.quantitySold).toBe(before.quantitySold + 2);
  expect(after.quantityHeld).toBe(before.quantityHeld - 2);
  expect(
    (await db().hold.findFirstOrThrow({ where: { orderId: hold.orderId }, select: { status: true } }))
      .status
  ).toBe("CONSUMED");

  // Two organizers hitting Approve at the same moment is the webhook-versus-fallback race this
  // codebase has always handled: one wins the conditional claim, the other is told it is done,
  // and exactly one batch of tickets exists.
  const twice = await verify(request, hold.orderId);
  expect(twice.ok(), await twice.text()).toBe(true);
  expect(await db().ticket.count({ where: { orderId: hold.orderId } })).toBe(2);
  expect((await tierRow()).quantitySold).toBe(after.quantitySold);
});

// ─────────────────────────────────────────────────────────────────────────────
// Rejection, and the two interleaves that cost money
// ─────────────────────────────────────────────────────────────────────────────

test("rejecting clears the reference and leaves the seats where they are", async ({ request }) => {
  const hold = await takeUpiHold(request);
  const before = await tierRow();
  const utr = nextUtr();
  expect((await claim(request, hold.orderId, utr)).status()).toBe(200);

  const res = await reject(request, hold.orderId, ownerId, "Nothing in the statement");
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).data.clearedUtr).toBe(utr);

  const order = await orderRow(hold.orderId);
  // **Both columns, not merely the timestamp.** Clearing only `paymentClaimedAt` would be legal —
  // the CHECK only forbids the other direction — and would leave the reference burned.
  expect(order.upiUtr).toBeNull();
  expect(order.paymentClaimedAt).toBeNull();

  // The buyer keeps their seats and their remaining TTL. The common rejection is a fat-fingered
  // digit, and they must be able to correct it without the seats having gone in the meantime.
  expect(order.status).toBe("PENDING");
  expect(await tierRow()).toEqual(before);

  // A rejection with no record of what was rejected is not an audit trail.
  expect(order.verificationNote).toContain("UPI_CLAIM_REJECTED");
  expect(order.verificationNote).toContain(utr);

  // A second rejection finds nothing to clear.
  const twice = await reject(request, hold.orderId);
  expect(twice.status()).toBe(409);
});

test("a rejected reference is freed, so the payment that really made it can still be claimed", async ({
  request,
}) => {
  const mistyped = await takeUpiHold(request);
  const utr = nextUtr();

  expect((await claim(request, mistyped.orderId, utr)).status()).toBe(200);
  expect((await reject(request, mistyped.orderId)).status()).toBe(200);

  // The scenario: a buyer typed *someone else's* reference by mistake. Because
  // `Order_org_utr_unique` covers every non-NULL row whatever its status, leaving it in place
  // would burn those twelve digits for the whole organization for ever — and the buyer who
  // actually made that payment would be told, on every order they ever tried, that their own
  // reference is already in use.
  const rightful = await takeUpiHold(request);
  const res = await claim(request, rightful.orderId, utr);
  expect(res.status(), await res.text()).toBe(200);
  expect((await orderRow(rightful.orderId)).upiUtr).toBe(utr);
});

test("a rejected claim cannot then be approved", async ({ request }) => {
  const hold = await takeUpiHold(request);
  const before = await tierRow();
  expect((await claim(request, hold.orderId, nextUtr())).status()).toBe(200);
  expect((await reject(request, hold.orderId)).status()).toBe(200);

  // This is the double-spend, sequentially. `rejectUpiClaim()` leaves the order PENDING on
  // purpose, so `status = 'PENDING'` alone does not exclude a verification — and without
  // `requirePaymentClaim` adding `AND "paymentClaimedAt" IS NOT NULL` to the claim UPDATE, both
  // operations applied: a PAID order with a ticket, no payment reference, and a note saying the
  // claim was rejected.
  const res = await verify(request, hold.orderId);
  expect(res.status()).toBe(409);

  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PENDING");
  expect(await db().ticket.count({ where: { orderId: hold.orderId } })).toBe(0);
  expect(await tierRow()).toEqual(before);
});

test("an approved payment cannot then be rejected, and keeps its reference", async ({ request }) => {
  test.setTimeout(120_000);

  const hold = await takeUpiHold(request);
  const utr = nextUtr();
  expect((await claim(request, hold.orderId, utr)).status()).toBe(200);
  expect((await verify(request, hold.orderId)).status()).toBe(200);

  // The reverse interleave. Stripping the reference off a paid order would make it unauditable,
  // and — because the unique index is partial — would free those digits for a *second* order to
  // be paid by the same bank credit. The `status = 'PENDING'` conjunct decides it in Postgres.
  const res = await reject(request, hold.orderId);
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toMatch(/already paid|already resolved/i);

  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PAID");
  expect(order.upiUtr).toBe(utr);
  expect(await db().ticket.count({ where: { orderId: hold.orderId } })).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// Who may work the queue
// ─────────────────────────────────────────────────────────────────────────────

test("the verification queue is MANAGER-gated and org-scoped", async ({ request }) => {
  const hold = await takeUpiHold(request);
  expect((await claim(request, hold.orderId, nextUtr())).status()).toBe(200);

  for (const path of ["verify-payment", "reject-payment"]) {
    const url = `/api/orders/${hold.orderId}/${path}`;

    // Anonymous: refused at the edge, in the same JSON envelope as every other error.
    const anon = await request.post(url, { data: {} });
    expect(anon.status(), path).toBe(401);
    expect((await anon.json()).success).toBe(false);

    // A SCANNER is a real admin in the right org and is still outranked. Approving money is not a
    // door job.
    const scanner = await request.post(url, { headers: identity(scannerId), data: {} });
    expect(scanner.status(), path).toBe(403);

    // Another org's OWNER gets 404, not 403 — confirming the order exists would be an enumeration
    // oracle across tenants.
    const outsider = await request.post(url, { headers: identity(outsiderId), data: {} });
    expect(outsider.status(), path).toBe(404);
  }

  // None of those refusals touched anything.
  const order = await orderRow(hold.orderId);
  expect(order.status).toBe("PENDING");
  expect(order.upiUtr).not.toBeNull();
  expect(await db().ticket.count({ where: { orderId: hold.orderId } })).toBe(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// The buyer's own screen
// ─────────────────────────────────────────────────────────────────────────────

test("the buyer is shown a payment QR and told, in as many words, that they have no ticket yet", async ({
  page,
}) => {
  test.setTimeout(180_000);

  await page.goto(`/e/${upiSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible();
  const email = `panel@${TAG}.test`;
  await form.getByLabel("Full name", { exact: false }).fill("Panel Buyer");
  await form.getByLabel("Email", { exact: false }).fill(email);
  await form.getByRole("button", { name: /confirm and pay/i }).click();

  // The payment surface: a QR generated in the browser from the intent URI, plus the same facts as
  // copyable text, because a desktop browser cannot open a `upi://` intent at all.
  const qr = page.getByTestId("upi-qr");
  await expect(qr).toBeVisible({ timeout: 60_000 });
  await expect(qr.locator("img")).toBeVisible();
  await expect(page.getByText(COLLECTION_VPA)).toBeVisible();

  const order = await db().order.findFirstOrThrow({
    where: { eventId: upiEventId, buyerEmail: email },
    select: { id: true, reference: true },
  });

  const utr = nextUtr();
  await page.getByTestId("upi-utr-input").fill(utr);
  await page.getByTestId("upi-claim-submit").click();

  // **The screen must not read like success.** The buyer has paid a stranger's handle on the
  // strength of a QR and is now waiting on a human with a bank app open; getting this copy wrong
  // ends with somebody at a door holding nothing.
  const pending = page.getByTestId("upi-claim-pending");
  await expect(pending).toBeVisible({ timeout: 30_000 });
  await expect(pending).toContainText(/not confirmed yet/i);
  await expect(pending).toContainText(/do not have a ticket yet/i);
  // Both of the things they will be asked to quote later.
  await expect(pending).toContainText(order.reference);
  await expect(pending).toContainText(utr);

  // And the database agrees with the screen, which is the half a component test cannot check.
  const after = await orderRow(order.id);
  expect(after.status).toBe("PENDING");
  expect(after.upiUtr).toBe(utr);
  expect(await db().ticket.count({ where: { orderId: order.id } })).toBe(0);
});
