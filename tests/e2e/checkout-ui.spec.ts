import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * Checkout, driven through the browser.
 *
 * The API spec (checkout.spec.ts) proves the routes are correct. This proves a *person* can
 * reach them: that the button is live, the form collects what the server needs, and a free
 * purchase ends with a ticket in the database and a confirmation on screen.
 *
 * The paid path is not driven here and cannot be: `playwright.config.ts` withholds the Razorpay
 * credentials (a live key would create real orders on a real merchant account), and Razorpay's
 * modal is a third-party iframe that Playwright has no business automating. What *is* asserted
 * about the paid path is the branch that matters — that an unreachable gateway refuses instead
 * of handing out a free ticket.
 */

const TAG = `ui-checkout-${Date.now()}`;

let freeSlug: string;
let paidSlug: string;
let formSlug: string;
let freeEventId: string;
let formEventId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/**
 * Its own rate-limit bucket.
 *
 * `/api/checkout/hold` allows 6 requests per IP per minute, and every browser test in the
 * suite otherwise arrives from the same loopback address — so under parallel workers this
 * spec's holds competed with checkout.spec.ts's and whichever ran later got a 429. It failed
 * exactly that way once the full suite ran together, having passed in isolation.
 *
 * `extraHTTPHeaders` covers the page's own `fetch()` calls, not just navigations, which is
 * what checkout actually uses. In production the platform header wins and this cannot be used
 * to escape the limit (src/lib/rate-limit.ts).
 */
test.use({ extraHTTPHeaders: { "x-forwarded-for": "198.51.100.7" } });

test.beforeAll(async () => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Checkout UI Org ${TAG}`,
    events: [
      {
        slug: "free",
        title: `Free Meetup ${TAG}`,
        tiers: [{ name: "Community", pricePaise: 0, quantityTotal: 30, maxPerOrder: 4 }],
      },
      {
        slug: "paid",
        title: `Paid Workshop ${TAG}`,
        // The gateway rail on purpose — "refuses cleanly when the gateway is unreachable" is
        // meaningless on an event that never reaches the gateway. See helpers.ts.
        paymentMode: "GATEWAY",
        tiers: [{ name: "Regular", pricePaise: 250000, quantityTotal: 30 }],
      },
      {
        slug: "form",
        title: `Form Event ${TAG}`,
        tiers: [{ name: "Entry", pricePaise: 0, quantityTotal: 30 }],
      },
    ],
  });

  freeSlug = `${TAG}-free`;
  paidSlug = `${TAG}-paid`;
  formSlug = `${TAG}-form`;
  freeEventId = seeded.eventIds.free;
  formEventId = seeded.eventIds.form;

  // One required per-order question and one per-ticket question, so the form covers both
  // scopes and the answers have to land in the right place.
  await db().registrationField.createMany({
    data: [
      {
        eventId: formEventId,
        label: "Company",
        type: "TEXT",
        scope: "PER_ORDER",
        required: true,
        sortOrder: 0,
      },
      {
        eventId: formEventId,
        label: "T-shirt size",
        type: "SELECT",
        scope: "PER_TICKET",
        required: true,
        sortOrder: 1,
        options: ["S", "M", "L"],
      },
    ],
  });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

test("a visitor can buy a free ticket end to end", async ({ page }) => {
  test.setTimeout(180_000);

  await page.goto(`/e/${freeSlug}`);

  // The button is live now — this is the assertion that would have failed for the whole of
  // phases 5 and 6, when it was hardcoded `disabled`.
  const start = page.getByRole("button", { name: "Get tickets" });
  await expect(start).toBeEnabled();
  await start.click();

  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible();

  await form.getByLabel("Full name", { exact: false }).fill("Asha Rao");
  await form.getByLabel("Email", { exact: false }).fill(`asha@${TAG}.test`);

  await form.getByRole("button", { name: /confirm and pay/i }).click();

  // Success is stated in the buyer's terms, and names where the ticket went.
  await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(`asha@${TAG}.test`)).toBeVisible();
  await expect(page.getByText(/Order reference/i)).toBeVisible();

  // And the database agrees: a PAID order, one ticket, seats consumed not merely held.
  const order = await db().order.findFirstOrThrow({
    where: { eventId: freeEventId, buyerEmail: `asha@${TAG}.test` },
    select: { id: true, status: true, totalPaise: true },
  });
  expect(order.status).toBe("PAID");
  expect(order.totalPaise).toBe(0);
  expect(await db().ticket.count({ where: { orderId: order.id } })).toBe(1);

  const tier = await db().ticketType.findFirstOrThrow({
    where: { eventId: freeEventId },
    select: { quantitySold: true, quantityHeld: true },
  });
  expect(tier.quantitySold).toBe(1);
  expect(tier.quantityHeld).toBe(0);
});

test("the issued ticket is immediately viewable at its wallet page", async ({ page }) => {
  // The purchase above is only real if the buyer can actually open what they bought.
  const ticket = await db().ticket.findFirstOrThrow({
    where: { eventId: freeEventId },
    select: { token: true, code: true },
  });

  await page.goto(`/t/${ticket.token}`);
  await expect(page.getByRole("heading", { name: `Free Meetup ${TAG}` })).toBeVisible();
  await expect(page.getByText(ticket.code)).toBeVisible();
  await expect(page.getByRole("img", { name: /Entry code/i })).toBeVisible();
});

test("registration questions are collected and stored against the order", async ({ page }) => {
  test.setTimeout(180_000);

  await page.goto(`/e/${formSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  const form = page.getByRole("form", { name: "Checkout" });
  await form.getByLabel("Full name", { exact: false }).fill("Ravi Kumar");
  await form.getByLabel("Email", { exact: false }).fill(`ravi@${TAG}.test`);

  // Both scopes render: one order-level question and one per attendee.
  await form.getByLabel("Company", { exact: false }).fill("Acme Pvt Ltd");
  await form.getByLabel("T-shirt size", { exact: false }).selectOption("L");

  await form.getByRole("button", { name: /confirm and pay/i }).click();
  await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 60_000 });

  // The answers reached the server, not just the browser.
  const order = await db().order.findFirstOrThrow({
    where: { eventId: formEventId, buyerEmail: `ravi@${TAG}.test` },
    select: { id: true, formSnapshot: true },
  });
  const snapshot = JSON.stringify(order.formSnapshot);
  expect(snapshot).toContain("Company");
  expect(snapshot).toContain("T-shirt size");

  // PER_ORDER answers hang off the order; PER_TICKET answers off each ticket. Both scopes have
  // to have landed, which is the whole point of asking them separately.
  const answers = await db().registrationAnswer.findMany({
    where: { OR: [{ orderId: order.id }, { ticket: { orderId: order.id } }] },
    select: { value: true, orderId: true, ticketId: true },
  });
  const values = answers.map((a) => a.value);
  expect(values).toContain("Acme Pvt Ltd");
  expect(values).toContain("L");
  expect(answers.some((a) => a.orderId && a.value === "Acme Pvt Ltd")).toBe(true);
  expect(answers.some((a) => a.ticketId && a.value === "L")).toBe(true);
});

test("a required question blocks submission rather than failing at the server", async ({ page }) => {
  await page.goto(`/e/${formSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  const form = page.getByRole("form", { name: "Checkout" });
  await form.getByLabel("Full name", { exact: false }).fill("Incomplete Person");
  await form.getByLabel("Email", { exact: false }).fill(`incomplete@${TAG}.test`);
  // Company and T-shirt size deliberately left blank.

  await form.getByRole("button", { name: /confirm and pay/i }).click();

  // Native constraint validation stops it at the browser, so no seat is ever reserved for a
  // cart that could not have been accepted.
  await expect(page.getByText(/You.re going/)).toBeHidden();
  const orders = await db().order.count({
    where: { eventId: formEventId, buyerEmail: `incomplete@${TAG}.test` },
  });
  expect(orders).toBe(0);
});

test("a paid cart refuses cleanly when the gateway is unreachable", async ({ page }) => {
  test.setTimeout(180_000);

  await page.goto(`/e/${paidSlug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();

  const form = page.getByRole("form", { name: "Checkout" });
  await form.getByLabel("Full name", { exact: false }).fill("Would Be Buyer");
  await form.getByLabel("Email", { exact: false }).fill(`paid@${TAG}.test`);
  // A paid Razorpay cart goes to the order review first; the hold is what fails here.
  await form.getByRole("button", { name: /review order/i }).click();

  // An error the buyer can read, and emphatically not a confirmation.
  //
  // Scoped to the checkout form rather than `getByRole("alert")` at page level: Next renders its
  // own always-present `#__next-route-announcer__` with `role="alert"`, so the bare query matches
  // two nodes and Playwright's strict mode fails on the ambiguity — intermittently, because the
  // announcer only appears after a client-side navigation has happened. Asserting on the alert
  // *inside the form* also says what is meant, which the page-wide query never did.
  await expect(form.getByRole("alert")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/You.re going/)).toBeHidden();

  // Nothing was issued for money that never moved.
  const paid = await db().order.count({
    where: { buyerEmail: `paid@${TAG}.test`, status: "PAID" },
  });
  expect(paid).toBe(0);
});
