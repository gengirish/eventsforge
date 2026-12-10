import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * The order review step — itemised charges and consent before Razorpay opens — and the release
 * route that lets a buyer add or remove tickets from it.
 *
 * Two halves, for the reason checkout-ui.spec.ts gives: this suite withholds the Razorpay keys, so
 * a real paid hold always stops at `NOT_CONFIGURED` and the review step is unreachable for real.
 *
 *   - **The UI half mocks `/hold`, `/release` and `/confirm`** with `page.route`, and stubs
 *     `window.Razorpay` so Checkout "opens" without the third-party iframe. What it proves is the
 *     browser's behaviour: every amount on screen is one the hold returned, Pay is unreachable
 *     until consent is ticked, a quantity change releases the old order *with both ids* before
 *     holding again, consent clears when the total moves, and Razorpay is handed the server's
 *     order id and amount.
 *   - **The API half runs the real `/api/checkout/release`** against the database: the binding
 *     (both ids, exact match), the seats and promo coming back, and the refusals.
 */

const TAG = `checkout-review-${Date.now()}`;

let paidSlug: string;
let paidEventId: string;
let paidTierId: string;
let formSlug: string;

test.describe.configure({ mode: "serial", timeout: 120_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `198.51.100.${150 + ipCounter}` };
}

test.beforeAll(async () => {
  if (!hasDatabase) return;
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Review Org ${TAG}`,
    events: [
      {
        slug: "paid",
        title: `Paid Review ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "Regular", pricePaise: 50_000, quantityTotal: 30, maxPerOrder: 5 }],
      },
      {
        slug: "form",
        title: `Form Review ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "Entry", pricePaise: 50_000, quantityTotal: 30, maxPerOrder: 5 }],
      },
    ],
  });
  paidSlug = `${TAG}-paid`;
  formSlug = `${TAG}-form`;
  paidEventId = seeded.eventIds.paid;
  paidTierId = (
    await db().ticketType.findFirstOrThrow({ where: { eventId: paidEventId }, select: { id: true } })
  ).id;

  await db().registrationField.create({
    data: {
      eventId: seeded.eventIds.form,
      label: "T-shirt size",
      type: "SELECT",
      scope: "PER_TICKET",
      required: true,
      sortOrder: 0,
      options: ["S", "M", "L"],
    },
  });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// UI — mocked money, real component
// ─────────────────────────────────────────────────────────────────────────────

/** A hold response for `qty` tickets at ₹500, a ₹100 promo, and a buyer-borne fee. */
function holdFor(qty: number, n: number) {
  const subtotal = qty * 50_000;
  const discount = 10_000;
  const fee = 1_000 + qty * 300;
  return {
    success: true,
    data: {
      orderId: `order-cuid-${n}`,
      reference: `EF-TEST${n}`,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      money: {
        subtotalPaise: subtotal,
        discountPaise: discount,
        platformFeePaise: fee,
        gatewayFeePaise: 0,
        totalPaise: subtotal - discount + fee,
        feeBearerSnapshot: "BUYER",
        platformFeeBpsSnapshot: 300,
        platformFeeFlatPaise: qty * 300,
        paidTicketCount: qty,
        ticketCount: qty,
      },
      ticketCount: qty,
      requiresPayment: true,
      paymentMode: "GATEWAY",
      promo: { code: "SAVE100", discountPaise: discount },
      razorpay: { orderId: `order_rzp${n}`, amountPaise: subtotal - discount + fee, keyId: "rzp_test_stub" },
      upi: null,
    },
  };
}

type Calls = { holds: { quantity: number }[]; releases: Record<string, unknown>[]; razorpay: Record<string, unknown>[] };

async function mockCheckout(page: Page): Promise<Calls> {
  const calls: Calls = { holds: [], releases: [], razorpay: [] };

  await page.route("**/api/checkout/hold", async (route: Route) => {
    const body = route.request().postDataJSON() as { items: { quantity: number }[] };
    calls.holds.push({ quantity: body.items[0].quantity });
    await route.fulfill({ status: 201, json: holdFor(body.items[0].quantity, calls.holds.length) });
  });
  await page.route("**/api/checkout/release", async (route: Route) => {
    calls.releases.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({ status: 200, json: { success: true, data: { released: true } } });
  });
  await page.route("**/api/checkout/confirm", async (route: Route) => {
    await route.fulfill({
      status: 200,
      json: { success: true, data: { status: "PAID", alreadyPaid: false, delivered: true, tickets: [] } },
    });
  });

  // `loadScript()` short-circuits on an existing `window.Razorpay`, so the real script is never
  // fetched. The stub records its options and "pays" on open.
  await page.exposeFunction("__recordRazorpay", (opts: Record<string, unknown>) => {
    calls.razorpay.push(opts);
  });
  await page.addInitScript(() => {
    class StubRazorpay {
      private opts: Record<string, unknown> & { handler: (r: unknown) => void };
      constructor(opts: Record<string, unknown> & { handler: (r: unknown) => void }) {
        this.opts = opts;
      }
      on() {}
      open() {
        const { handler, order_id, amount, key, currency } = this.opts;
        const rest = { order_id, amount, key, currency };
        void (window as unknown as { __recordRazorpay: (o: unknown) => Promise<void> })
          .__recordRazorpay(rest)
          .then(() =>
            handler({
              razorpay_order_id: rest.order_id,
              razorpay_payment_id: "pay_stub",
              razorpay_signature: "sig",
            })
          );
      }
    }
    (window as unknown as { Razorpay: unknown }).Razorpay = StubRazorpay;
  });

  return calls;
}

async function openCheckout(page: Page, slug: string) {
  await page.goto(`/e/${slug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();
  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible();
  await form.getByLabel("Full name", { exact: false }).fill("Meera Iyer");
  await form.getByLabel("Email", { exact: false }).fill(`meera@${TAG}.test`);
  return form;
}

test("the review lists every charge from the hold, and Pay needs consent", async ({ page }) => {
  const calls = await mockCheckout(page);
  const form = await openCheckout(page, paidSlug);

  // Add a ticket on the details step, then review.
  await form.getByRole("button", { name: "Add a ticket" }).click();
  await expect(form.getByLabel("Number of Regular tickets")).toHaveValue("2");
  await form.getByRole("button", { name: /review order/i }).click();

  const review = page.getByRole("region", { name: "Review your order" });
  await expect(review).toBeVisible();
  expect(calls.holds).toEqual([{ quantity: 2 }]);
  expect(calls.razorpay).toHaveLength(0);

  // The categories, each with the hold's own number: 2 × ₹500, −₹100, +₹16 fee, ₹916 total.
  await expect(review.getByText(/2\s*×\s*Regular/)).toBeVisible();
  await expect(review.getByText("₹1,000.00")).toBeVisible();
  await expect(review.getByText("SAVE100")).toBeVisible();
  await expect(review.getByText("− ₹100.00")).toBeVisible();
  await expect(review.getByText("Booking fee")).toBeVisible();
  await expect(review.getByText("3.00% + ₹6.00 for 2 tickets")).toBeVisible();
  await expect(review.getByText("+ ₹16.00")).toBeVisible();
  await expect(review.getByText("Total to pay")).toBeVisible();
  await expect(review.getByText(`meera@${TAG}.test`)).toBeVisible();

  const pay = review.getByRole("button", { name: /pay ₹916\.00/i });
  await expect(pay).toBeDisabled();
  await review.getByRole("checkbox", { name: /agree to pay ₹916\.00/i }).check();
  await expect(pay).toBeEnabled();
  await pay.click();

  await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 30_000 });
  // Razorpay was opened once, with the server's order and amount — never a browser total.
  expect(calls.razorpay).toHaveLength(1);
  expect(calls.razorpay[0]).toMatchObject({ order_id: "order_rzp1", amount: 91_600, key: "rzp_test_stub" });
});

test("changing the quantity on the review releases the old order, re-holds, and clears consent", async ({ page }) => {
  const calls = await mockCheckout(page);
  const form = await openCheckout(page, paidSlug);
  await form.getByRole("button", { name: /review order/i }).click();

  const review = page.getByRole("region", { name: "Review your order" });
  await expect(review.getByRole("button", { name: /pay ₹/i })).toBeVisible();
  await review.getByRole("checkbox", { name: /agree to pay/i }).check();

  // Stepping alone changes nothing on the server, and blocks Pay until the new count is priced.
  await review.getByRole("button", { name: "Add a ticket" }).click();
  await review.getByRole("button", { name: "Add a ticket" }).click();
  await expect(review.getByRole("button", { name: /pay ₹/i })).toBeDisabled();
  expect(calls.holds).toHaveLength(1);

  await review.getByRole("button", { name: "Update total" }).click();
  await expect(review.getByText(/3\s*×\s*Regular/)).toBeVisible();

  // Released with BOTH ids — the binding the route requires — before the second hold.
  expect(calls.releases).toEqual([{ orderId: "order-cuid-1", razorpayOrderId: "order_rzp1" }]);
  expect(calls.holds).toEqual([{ quantity: 1 }, { quantity: 3 }]);

  // A new total is a new consent.
  await expect(review.getByText(/total has changed/i)).toBeVisible();
  await expect(review.getByRole("checkbox", { name: /agree to pay ₹1,419\.00/i })).not.toBeChecked();
  await expect(review.getByRole("button", { name: /pay ₹1,419\.00/i })).toBeDisabled();
});

test("Edit details releases the order and returns to the form", async ({ page }) => {
  const calls = await mockCheckout(page);
  const form = await openCheckout(page, paidSlug);
  await form.getByRole("button", { name: /review order/i }).click();

  const review = page.getByRole("region", { name: "Review your order" });
  await review.getByRole("button", { name: "Edit details" }).click();

  await expect(page.getByRole("form", { name: "Checkout" })).toBeVisible();
  expect(calls.releases).toHaveLength(1);
  // What was typed is still there.
  await expect(form.getByLabel("Full name", { exact: false })).toHaveValue("Meera Iyer");
});

test("adding a ticket where each attendee is asked questions goes back to the form for them", async ({ page }) => {
  const calls = await mockCheckout(page);
  const form = await openCheckout(page, formSlug);
  await form.getByLabel("T-shirt size", { exact: false }).selectOption("M");
  await form.getByRole("button", { name: /review order/i }).click();

  const review = page.getByRole("region", { name: "Review your order" });
  await review.getByRole("button", { name: "Add a ticket" }).click();
  await review.getByRole("button", { name: "Update total" }).click();

  const back = page.getByRole("form", { name: "Checkout" });
  await expect(back).toBeVisible();
  await expect(back.getByText(/details for the new attendee/i)).toBeVisible();
  await expect(back.getByText("Attendee 2 of 2")).toBeVisible();
  // Attendee 1's answer survived; the old order was released; no hold was taken for 2 yet.
  await expect(back.getByLabel("T-shirt size", { exact: false }).first()).toHaveValue("M");
  expect(calls.releases).toHaveLength(1);
  expect(calls.holds).toEqual([{ quantity: 1 }]);
});

// ─────────────────────────────────────────────────────────────────────────────
// API — the real release route
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A cold route under `next dev` answers Next's HTML 404, which would satisfy a 404 assertion
 * without the handler ever running (CLAUDE.md, "A cold route answers 404 in HTML"). Retry until
 * the response is JSON — proof `withApiErrors()` ran.
 */
async function warm(request: APIRequestContext, path: string) {
  for (let i = 0; i < 60; i++) {
    const res = await request.post(path, { data: {}, headers: fromIp() });
    if ((res.headers()["content-type"] ?? "").includes("application/json")) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${path} never answered JSON`);
}

/** A real PENDING gateway order holding seats. The hold itself fails at the gateway (no keys);
 *  the order and its seats exist by then, and the Razorpay id is attached here instead. */
async function pendingOrder(request: APIRequestContext, email: string, quantity: number) {
  const res = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId: paidEventId,
      buyer: { name: "Release Test", email },
      items: [{ ticketTypeId: paidTierId, quantity }],
    },
  });
  // 503 NOT_CONFIGURED is the expected shape in this suite; a configured run would give 201.
  expect([201, 503]).toContain(res.status());
  const order = await db().order.findFirstOrThrow({
    where: { buyerEmail: email, status: "PENDING" },
    select: { id: true },
  });
  const razorpayOrderId = `order_rel${Date.now()}${quantity}`;
  await db().order.update({ where: { id: order.id }, data: { razorpayOrderId } });
  return { orderId: order.id, razorpayOrderId };
}

async function heldSeats(): Promise<number> {
  const tier = await db().ticketType.findUniqueOrThrow({
    where: { id: paidTierId },
    select: { quantityHeld: true },
  });
  return tier.quantityHeld;
}

test("release refuses a wrong pair, frees the seats on the right one, and refuses a replay", async ({ request }) => {
  await warm(request, "/api/checkout/hold");
  await warm(request, "/api/checkout/release");

  const before = await heldSeats();
  const { orderId, razorpayOrderId } = await pendingOrder(request, `release-a@${TAG}.test`, 2);
  expect(await heldSeats()).toBe(before + 2);

  // The cuid alone, with somebody else's Razorpay id, is not enough — and says nothing more.
  const wrong = await request.post("/api/checkout/release", {
    headers: fromIp(),
    data: { orderId, razorpayOrderId: "order_notthisone" },
  });
  expect(wrong.status()).toBe(404);
  expect((await wrong.json()).reason).toBe("NOT_FOUND");
  expect(await heldSeats()).toBe(before + 2);

  const ok = await request.post("/api/checkout/release", { headers: fromIp(), data: { orderId, razorpayOrderId } });
  expect(ok.status()).toBe(200);
  expect((await ok.json()).data).toEqual({ released: true });
  expect(await heldSeats()).toBe(before);
  const row = await db().order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
  expect(row.status).toBe("CANCELLED");

  const replay = await request.post("/api/checkout/release", { headers: fromIp(), data: { orderId, razorpayOrderId } });
  expect(replay.status()).toBe(409);
  expect((await replay.json()).reason).toBe("NOT_PENDING");
  expect(await heldSeats()).toBe(before);
});

test("release never touches a paid order", async ({ request }) => {
  const { orderId, razorpayOrderId } = await pendingOrder(request, `release-b@${TAG}.test`, 1);
  // Simulate the webhook winning the race. Only the status matters to the guard.
  await db().order.update({ where: { id: orderId }, data: { status: "PAID" } });

  const res = await request.post("/api/checkout/release", { headers: fromIp(), data: { orderId, razorpayOrderId } });
  expect(res.status()).toBe(409);
  expect((await res.json()).reason).toBe("ALREADY_PAID");
  const row = await db().order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
  expect(row.status).toBe("PAID");
});
