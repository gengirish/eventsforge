import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { startOmnlyMock, type OmnlyMock } from "../mocks/omnly-mock";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * Phase 6 — the whole WhatsApp path, end to end, against the loopback Omnly mock
 * (`tests/mocks/omnly-mock.ts`):
 *
 *   book a ticket → the dispatcher sends the confirmation → the mock posts Delivered then Read to
 *   `/api/webhooks/omnly/status` → the row moves SENT → DELIVERED → READ → the organiser's badge
 *   reads "Read".
 *
 * Nothing in it is seeded into `NotificationLog`: every row is written by the app's own enqueue,
 * dispatcher and receipt webhook, which is what separates this spec from `whatsapp-ui.spec.ts`.
 *
 * It needs the dev server to start with sending switched on and pointed at the mock, so run it as
 *
 *   WHATSAPP_NOTIFICATIONS_ENABLED=true OMNLY_BASE_URL=http://127.0.0.1:3199 \
 *   OMNLY_AUTHKEY=e2e-fake-omnly-key OMNLY_WEBHOOK_TOKEN=e2e-webhook-token-0123456789abcdef \
 *   OMNLY_WID_BOOKING_CONFIRMED=101 OMNLY_WID_EVENT_REMINDER=102 OMNLY_WID_EVENT_UPDATED=103 \
 *   OMNLY_WID_EVENT_CANCELLED=104 OMNLY_WID_ORGANISER_NEW_BOOKING=105 \
 *   NEXT_PUBLIC_APP_URL=https://e2e.eventsforge.invalid \
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/ef_whatsapp DIRECT_URL=$DATABASE_URL \
 *   npx playwright test tests/e2e/whatsapp-omnly-flow.spec.ts --workers=1
 *
 * With the switch off it skips (there is nothing to observe). With the switch on and
 * `OMNLY_BASE_URL` anywhere but loopback it **throws before seeding anything**: a real authkey
 * against the real panel is a billed message to a phone, and the numbers below are invented.
 *
 * `NEXT_PUBLIC_APP_URL` must be a public-looking origin (`.invalid` resolves nowhere). Delivery
 * refuses to queue a ticket button whose link points at localhost, so with the default nothing
 * is enqueued and the spec would wait for rows that never appear.
 */

const TAG = `wa-flow-${Date.now()}`;
const SHOTS = resolve(process.cwd(), "docs/screenshots/whatsapp-phase6");
const APP = `http://localhost:${process.env.E2E_PORT || "3100"}`;

const sendingOn = process.env.WHATSAPP_NOTIFICATIONS_ENABLED === "true";
const base = process.env.OMNLY_BASE_URL ?? "";
const authKey = process.env.OMNLY_AUTHKEY ?? "";
const webhookToken = process.env.OMNLY_WEBHOOK_TOKEN ?? "";
const loopback = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)\/?$/.exec(base);
if (sendingOn && !loopback) {
  throw new Error(
    "[whatsapp-omnly-flow] WHATSAPP_NOTIFICATIONS_ENABLED=true needs OMNLY_BASE_URL=http://127.0.0.1:<port> — " +
      "refusing to run against anything that could reach the real Omnly."
  );
}

/** Invented +91 90000xxxxx numbers, unique per run, never a real person's. */
let phoneSeq = 0;
const phones: string[] = [];
function fakePhone(): string {
  phoneSeq += 1;
  const stamp = `${Date.now() % 100_000}`.padStart(5, "0");
  const phone = `+9190${stamp}${String(phoneSeq).padStart(3, "0")}`;
  phones.push(phone);
  return phone;
}
const national = (e164: string) => e164.slice(3);

const ORGANISER = fakePhone();
const REFUSED = fakePhone();

let mock: OmnlyMock;
let orgId = "";
let eventId = "";
let slug = "";
let freeTierId = "";
let paidTierId = "";
const orders: Record<string, string> = {};

let ipSeq = 0;
const fromIp = () => ({ "x-forwarded-for": `198.51.100.${170 + (ipSeq++ % 60)}` });

async function shot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: true });
}

/** The WhatsApp rows of one type on one order, statuses only, in a stable order. */
async function statuses(orderId: string, type: "TICKET_ISSUED" | "ORGANIZER_NEW_ORDER") {
  const rows = await db().notificationLog.findMany({
    where: { orderId, type, channel: "WHATSAPP" },
    orderBy: { createdAt: "asc" },
    select: { status: true },
  });
  return rows.map((r) => r.status);
}

/** A ₹0 booking over HTTP, exactly as the checkout page makes one: hold, then confirm. */
async function freeBooking(request: APIRequestContext, buyer: { name: string; phone: string }, optIn: boolean) {
  const hold = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId,
      buyer: { name: buyer.name, email: `${phoneSeq}-${Date.now()}@${TAG}.test`, phone: buyer.phone },
      items: [{ ticketTypeId: freeTierId, quantity: 1 }],
      whatsappOptIn: optIn,
    },
  });
  expect(hold.status(), await hold.text()).toBe(201);
  const { orderId } = (await hold.json()).data as { orderId: string };
  const confirm = await request.post("/api/checkout/confirm", { headers: fromIp(), data: { orderId } });
  expect(confirm.status(), await confirm.text()).toBe(200);
  return orderId;
}

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "needs a local DATABASE_URL");
test.skip(!sendingOn, "WHATSAPP_NOTIFICATIONS_ENABLED is off — see the header for how to run this spec");

test.beforeAll(async () => {
  test.setTimeout(120_000);
  expect(authKey.length, "OMNLY_AUTHKEY (a fake one) must be set for the dev server").toBeGreaterThanOrEqual(8);
  expect(webhookToken.length, "OMNLY_WEBHOOK_TOKEN must be set for the dev server").toBeGreaterThanOrEqual(32);

  mock = await startOmnlyMock({
    port: Number(loopback![2]),
    authKey,
    reply: (send) =>
      send.mobile === national(REFUSED)
        ? { kind: "http", status: 400, message: "Recipient is not a valid WhatsApp user (mock)" }
        : { kind: "success" },
    // A real gap, so the app has recorded SENT before the first receipt lands — the common order.
    // The reverse order is covered by `adoptOrphanReceipts()` in the unit suite.
    receipts: {
      webhookUrl: `${APP}/api/webhooks/omnly/status?token=${encodeURIComponent(webhookToken)}`,
      sequence: ["Delivered", "Read"],
      delayMs: 1_500,
    },
  });

  const seeded = await seedOrg({
    tag: TAG,
    orgName: "Hyderabad Runners",
    collectionVpa: "runners@okhdfcbank",
    collectionVpaName: "Hyderabad Runners",
    events: [
      {
        slug: "10k",
        title: "Necklace Road 10K",
        paymentMode: "UPI_VPA",
        startsInDays: 12,
        tiers: [
          { name: "Fun Run", pricePaise: 0, quantityTotal: 400, maxPerOrder: 4 },
          { name: "Timed 10K", pricePaise: 149_900, quantityTotal: 400, maxPerOrder: 4 },
        ],
      },
    ],
  });
  orgId = seeded.orgId;
  eventId = seeded.eventIds["10k"];
  slug = `${TAG}-10k`;
  const tiers = await db().ticketType.findMany({ where: { eventId }, select: { id: true, pricePaise: true } });
  freeTierId = tiers.find((t) => t.pricePaise === 0)!.id;
  paidTierId = tiers.find((t) => t.pricePaise > 0)!.id;
  await db().organization.update({ where: { id: orgId }, data: { notificationPhone: ORGANISER } });
});

test.afterAll(async () => {
  if (hasDatabase && sendingOn && process.env.E2E_KEEP !== "1") {
    await purge(TAG);
    await db().notificationPreference.deleteMany({ where: { phone: { in: phones } } });
  }
  await disconnect();
  if (mock) await mock.close();
});

test("book on the page with WhatsApp ticked → sent → Delivered → Read → the organiser's badge reads Read", async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);
  const phone = fakePhone();

  // 1. The buyer, on the public event page.
  await page.setExtraHTTPHeaders(fromIp());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/e/${slug}`);
  await page.getByRole("button", { name: "Get tickets" }).click();
  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible({ timeout: 90_000 });
  await form.getByLabel("Full name", { exact: false }).fill("Asha Reddy");
  await form.getByLabel("Email", { exact: false }).fill(`asha@${TAG}.test`);
  await form.getByLabel("Phone", { exact: false }).fill(national(phone));
  await form.getByLabel("Phone", { exact: false }).blur();
  await form.getByRole("checkbox", { name: /Send my tickets and event updates on WhatsApp/ }).check();
  await form.getByRole("button", { name: /confirm and pay|get tickets|confirm/i }).last().click();
  await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 90_000 });

  const order = await db().order.findFirstOrThrow({
    where: { eventId, buyerEmail: `asha@${TAG}.test` },
    select: { id: true, reference: true },
  });
  orders.ui = order.id;

  // 2. The confirmation leaves for the mock and the receipts come back through the real webhook.
  await expect.poll(() => statuses(order.id, "TICKET_ISSUED"), { timeout: 60_000 }).toEqual(["READ"]);
  const row = await db().notificationLog.findFirstOrThrow({
    where: { orderId: order.id, type: "TICKET_ISSUED", channel: "WHATSAPP" },
    select: { id: true, providerMessageId: true, sentAt: true, deliveredAt: true, readAt: true, templateWid: true },
  });
  expect(row.templateWid).toBe(process.env.OMNLY_WID_BOOKING_CONFIRMED ?? "101");
  expect(row.sentAt && row.deliveredAt && row.readAt).toBeTruthy();
  expect(row.sentAt!.getTime()).toBeLessThanOrEqual(row.deliveredAt!.getTime());

  // What actually crossed the wire, in the appendix's variable order.
  const sent = mock.sends.find((s) => s.logId === row.providerMessageId);
  expect(sent, "the mock should have accepted the confirmation").toBeTruthy();
  expect(sent).toMatchObject({ countryCode: "91", mobile: national(phone), type: "text" });
  expect(sent!.bodyValues).toMatchObject({
    "1": "Asha Reddy",
    "2": "Necklace Road 10K",
    "6": expect.stringContaining("Fun Run"),
    "7": order.reference,
    "8": "Free",
  });
  expect(sent!.bodyValues["3"]).toMatch(/^\d\d\/\d\d\/\d{4}$/);
  expect(sent!.bodyValues["4"]).toMatch(/^\d\d:\d\d [AP]M IST$/);
  expect(sent!.buttonParamValue).toMatch(/^[A-Za-z0-9_-]{20,}$/);

  // Each receipt is kept as an audit row against the notification.
  const events = await db().notificationEvent.findMany({
    where: { notificationId: row.id },
    orderBy: { receivedAt: "asc" },
    select: { providerStatus: true, source: true },
  });
  expect(events.map((e) => e.providerStatus)).toEqual(["Delivered", "Read"]);

  // 3. The organiser's alert went too, and was read.
  await expect.poll(() => statuses(order.id, "ORGANIZER_NEW_ORDER"), { timeout: 60_000 }).toEqual(["READ"]);
  const alert = mock.sends.find((s) => s.mobile === national(ORGANISER) && s.bodyValues["4"] === order.reference);
  expect(alert?.wid).toBe(process.env.OMNLY_WID_ORGANISER_NEW_BOOKING ?? "105");
  expect(alert?.bodyValues).toMatchObject({ "1": "Necklace Road 10K", "3": "Free", "4": order.reference });

  // 4. The organiser sees it.
  const ctx = await browser.newContext({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });
  const organiser = await ctx.newPage();
  await organiser.setViewportSize({ width: 1280, height: 1000 });
  await organiser.goto(`/dashboard/orders/${order.id}`);
  await expect(organiser.getByText("Read", { exact: true }).first()).toBeVisible({ timeout: 90_000 });
  await shot(organiser, "01-order-page-read");

  await organiser.setViewportSize({ width: 1600, height: 1000 });
  await organiser.goto(`/dashboard/orders?eventId=${eventId}`);
  const table = organiser.getByRole("table");
  await expect(table).toBeVisible({ timeout: 60_000 });
  await expect(table.getByText("Read", { exact: true }).first()).toBeVisible();
  await table.evaluate((el) => {
    for (let node = el.parentElement; node; node = node.parentElement) node.scrollLeft = node.scrollWidth;
  });
  await shot(organiser, "02-orders-list-read");
  await ctx.close();
});

test("a paid booking: claim → organiser verifies → confirmation carries the amount in ₹", async ({ request }) => {
  test.setTimeout(180_000);
  const phone = fakePhone();
  const hold = await request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId,
      buyer: { name: "Meena Iyer", email: `meena@${TAG}.test`, phone },
      items: [{ ticketTypeId: paidTierId, quantity: 2 }],
      whatsappOptIn: true,
    },
  });
  expect(hold.status(), await hold.text()).toBe(201);
  const { orderId, reference } = (await hold.json()).data as { orderId: string; reference: string };
  orders.paid = orderId;

  // Nothing goes on a hold or on a claim: a claim is the buyer's word, not a payment.
  const claim = await request.post("/api/checkout/claim", {
    headers: fromIp(),
    data: { orderId, utr: String(400_000_000_000 + (Date.now() % 1_000_000)) },
  });
  expect(claim.status(), await claim.text()).toBe(200);
  expect(await statuses(orderId, "TICKET_ISSUED")).toEqual([]);

  const verify = await request.post(`/api/orders/${orderId}/verify-payment`, {
    headers: identity(`${TAG}-owner`, `owner@${TAG}.test`),
    data: {},
  });
  expect(verify.status(), await verify.text()).toBe(200);

  await expect.poll(() => statuses(orderId, "TICKET_ISSUED"), { timeout: 60_000 }).toEqual(["READ", "READ"]);
  const toBuyer = mock.sends.filter((s) => s.mobile === national(phone));
  expect(toBuyer).toHaveLength(2);
  for (const [i, s] of toBuyer.entries()) {
    expect(s.bodyValues["7"]).toBe(reference);
    expect(s.bodyValues["8"]).toBe("₹2,998.00");
    expect(s.bodyValues["6"]).toContain(`${i + 1} of 2`);
  }
});

test("an unticked booking sends the buyer nothing (the organiser is still told)", async ({ request }) => {
  test.setTimeout(180_000);
  const phone = fakePhone();
  const orderId = await freeBooking(request, { name: "Vikram S", phone }, false);
  orders.unticked = orderId;

  await expect
    .poll(() => statuses(orderId, "TICKET_ISSUED"), { timeout: 30_000 })
    .toEqual(["SKIPPED_NO_CONSENT"]);
  await expect.poll(() => statuses(orderId, "ORGANIZER_NEW_ORDER"), { timeout: 60_000 }).toEqual(["READ"]);
  expect(mock.sends.filter((s) => s.mobile === national(phone))).toEqual([]);
  // No reminders are queued on a channel the buyer never chose.
  expect(
    await db().notificationLog.count({ where: { orderId, channel: "WHATSAPP", type: { in: ["EVENT_REMINDER_24H", "EVENT_REMINDER_2H"] } } })
  ).toBe(0);
});

test("a number Omnly refuses → FAILED, with the reason on the organiser's WhatsApp page", async ({ request, browser }) => {
  test.setTimeout(240_000);
  const orderId = await freeBooking(request, { name: "Ravi Teja", phone: REFUSED }, true);
  orders.refused = orderId;

  await expect.poll(() => statuses(orderId, "TICKET_ISSUED"), { timeout: 60_000 }).toEqual(["FAILED"]);
  const row = await db().notificationLog.findFirstOrThrow({
    where: { orderId, type: "TICKET_ISSUED", channel: "WHATSAPP" },
    select: { attempts: true, error: true },
  });
  // A 4xx is not retried: one attempt, and the provider's words kept for the organiser.
  expect(row.attempts).toBe(1);
  expect(row.error).toContain("Recipient is not a valid WhatsApp user (mock)");
  expect(mock.receipts.filter((r) => r.mobile.endsWith(national(REFUSED)))).toEqual([]);

  const ctx = await browser.newContext({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/dashboard/notifications?eventId=${eventId}&state=FAILED`);
  const table = page.getByRole("table");
  await expect(table.getByText(/Recipient is not a valid WhatsApp user \(mock\)/)).toBeVisible({ timeout: 90_000 });
  // The filter shows the state the URL asked for (its label renders client-side, after hydration).
  await expect(page.getByRole("combobox", { name: "Filter by WhatsApp status" })).toHaveText(/Failed/);
  await expect(page.getByRole("combobox", { name: "Filter by event" })).toHaveText(/Necklace Road 10K/);
  await shot(page, "03-notifications-failed");

  await page.goto(`/dashboard/notifications?eventId=${eventId}`);
  await expect(page.getByRole("table").getByText("Read", { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("combobox", { name: "Filter by WhatsApp status" })).toHaveText(/Any status/);
  await shot(page, "04-notifications-all");
  await ctx.close();
});

test("the authkey never travelled in a URL, and every send was a POST with Basic auth", async () => {
  const sends = mock.requests.filter((r) => r.url.startsWith("/restapi/requestjson"));
  expect(sends.length).toBeGreaterThanOrEqual(6);
  for (const r of mock.requests) expect(r.url).not.toContain(authKey);
  for (const r of sends) {
    expect(r.method).toBe("POST");
    expect(r.authorization).toMatch(/^Basic \S+$/);
  }
  // The receipts the mock posted were all accepted by the webhook.
  expect(mock.receipts.length).toBeGreaterThan(0);
  expect(mock.receipts.every((r) => r.httpStatus === 200)).toBe(true);
});
