import { createServer, type Server } from "node:http";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * Phase 5 WhatsApp UI — every state the organiser and the buyer can see, walked in a browser and
 * screenshotted into `docs/screenshots/whatsapp-phase5/` (kept; the Phase 5 report links them).
 *
 * Omnly is mocked. Two ways, and the spec refuses to run any third:
 *
 *   - **Switch off (default).** `WHATSAPP_NOTIFICATIONS_ENABLED` unset: nothing can send. The
 *     Resend button then shows its "switched off" refusal, and that state is what gets captured.
 *   - **Switch on, loopback mock.** Run with
 *
 *       E2E_OMNLY_MOCK_PORT=3199 WHATSAPP_NOTIFICATIONS_ENABLED=true \
 *       OMNLY_BASE_URL=http://127.0.0.1:3199 OMNLY_AUTHKEY=e2e-fake-omnly-key \
 *       OMNLY_WID_BOOKING_CONFIRMED=101 OMNLY_WID_EVENT_REMINDER=102 OMNLY_WID_EVENT_UPDATED=103 \
 *       OMNLY_WID_EVENT_CANCELLED=104 OMNLY_WID_ORGANISER_NEW_BOOKING=105  *       NEXT_PUBLIC_APP_URL=https://e2e.eventsforge.invalid \
 *       DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/ef_whatsapp DIRECT_URL=$DATABASE_URL \
 *       npx playwright test tests/e2e/whatsapp-ui.spec.ts --workers=1
 *
 *     and this spec starts an HTTP server on that port that answers like Omnly. The dev server
 *     inherits the same env, so every send lands here. `NEXT_PUBLIC_APP_URL` must be a public-looking
 *     origin (`.invalid` resolves nowhere): delivery and Resend both refuse a localhost origin,
 *     because a ticket button carrying a token no live site can serve is a dead link.
 *
 * **If the switch is on and `OMNLY_BASE_URL` is anything but loopback, the spec throws before it
 * seeds anything** — a real authkey plus a real base URL is a billed message to a real phone, and
 * the seeded numbers below are invented.
 *
 * The badge rows are seeded directly into `NotificationLog`: the states are produced by the
 * dispatcher and the receipt webhook, both covered against Postgres in
 * `tests/unit/whatsapp-outbox.test.ts` and `omnly-webhook-routes.test.ts`. This spec is about how
 * they read.
 */

const TAG = `wa-ui-${Date.now()}`;
const SHOTS = resolve(process.cwd(), "docs/screenshots/whatsapp-phase5");

const sendingOn = process.env.WHATSAPP_NOTIFICATIONS_ENABLED === "true";
const mockPort = Number(process.env.E2E_OMNLY_MOCK_PORT ?? "0");
if (sendingOn) {
  const base = process.env.OMNLY_BASE_URL ?? "";
  if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(base) || !mockPort) {
    throw new Error(
      "[whatsapp-ui] WHATSAPP_NOTIFICATIONS_ENABLED=true needs OMNLY_BASE_URL on loopback and " +
        "E2E_OMNLY_MOCK_PORT set — refusing to run against anything that could reach the real Omnly."
    );
  }
}

/** Invented +91 9xxxxxxxxx numbers, unique per run, never a real person's. */
let phoneSeq = 0;
const phones: string[] = [];
function fakePhone(): string {
  phoneSeq += 1;
  const tail = `${Date.now() % 1_000_000}`.padStart(6, "0").slice(-6);
  const phone = `+9190000${tail.slice(0, 3)}${String(phoneSeq).padStart(2, "0")}`.slice(0, 13);
  phones.push(phone);
  return phone;
}

let server: Server | null = null;
const mockSends: { mobile?: string; wid?: string }[] = [];
let orgId = "";
let eventId = "";
let tierId = "";
let slug = "";
let ownerId = "";
const orders: Record<string, string> = {};

async function shot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: resolve(SHOTS, `${name}.png`), fullPage: true });
}

type Row = {
  status: "QUEUED" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "SKIPPED_NO_CONSENT" | "SKIPPED_DISABLED";
  type?: "TICKET_ISSUED" | "EVENT_REMINDER_24H" | "ORGANIZER_NEW_ORDER";
  error?: string;
  attempts?: number;
};

/** A PAID booking with one ticket per `rows` entry and those WhatsApp rows against it. */
async function booking(opts: {
  key: string;
  buyerName: string;
  phone: string | null;
  optIn: boolean;
  rows: Row[];
  extra?: Row[];
}) {
  const prisma = db();
  const reference = `${TAG}-${opts.key}`.toUpperCase().slice(0, 40);
  const now = Date.now();
  const order = await prisma.order.create({
    data: {
      orgId,
      eventId,
      reference,
      status: "PAID",
      paidAt: new Date(now - 30 * 60_000),
      buyerName: opts.buyerName,
      buyerEmail: `${opts.key}@${TAG}.test`,
      buyerPhone: opts.phone,
      subtotalPaise: 49_900 * Math.max(1, opts.rows.length),
      totalPaise: 49_900 * Math.max(1, opts.rows.length),
      paymentModeSnapshot: "UPI_VPA",
      ...(opts.optIn ? { whatsappOptIn: true, whatsappOptInAt: new Date(now - 31 * 60_000) } : {}),
    },
    select: { id: true },
  });
  orders[opts.key] = order.id;
  if (opts.optIn && opts.phone) {
    await prisma.notificationPreference.upsert({
      where: { phone: opts.phone },
      create: { phone: opts.phone, whatsappOptIn: true, whatsappOptInAt: new Date(now - 31 * 60_000) },
      update: { whatsappOptIn: true, whatsappOptInAt: new Date(now - 31 * 60_000), whatsappOptOutAt: null },
    });
  }
  const count = Math.max(1, opts.rows.length);
  for (let i = 0; i < count; i++) {
    const ticket = await prisma.ticket.create({
      data: {
        orgId,
        eventId,
        orderId: order.id,
        ticketTypeId: tierId,
        token: randomBytes(32).toString("base64url"),
        code: `${reference}-${String(i + 1).padStart(2, "0")}`,
        attendeeName: opts.buyerName,
        status: "ISSUED",
      },
      select: { id: true },
    });
    const row = opts.rows[i];
    if (row && opts.phone) await logRow(order.id, ticket.id, opts.phone, row, now - (count - i) * 60_000);
  }
  for (const [i, row] of (opts.extra ?? []).entries()) {
    const to = row.type === "ORGANIZER_NEW_ORDER" ? "+919000000999" : opts.phone;
    if (to) await logRow(order.id, null, to, row, now - 20 * 60_000 + i * 1000);
  }
}

async function logRow(orderId: string, ticketId: string | null, toPhone: string, row: Row, at: number) {
  const t = (offset: number) => new Date(at + offset);
  const future = new Date(Date.now() + 3 * 86_400_000);
  const progressed = ["SENT", "DELIVERED", "READ"].includes(row.status);
  await db().notificationLog.create({
    data: {
      orgId,
      channel: "WHATSAPP",
      type: row.type ?? "TICKET_ISSUED",
      status: row.status,
      recipientRole: row.type === "ORGANIZER_NEW_ORDER" ? "ORGANIZER" : "ATTENDEE",
      toPhone,
      orderId,
      ticketId,
      eventId,
      idempotencyKey: `${TAG}:${orderId}:${ticketId ?? row.type}:${Math.random().toString(36).slice(2, 8)}`,
      // A queued row is scheduled well ahead, so a dispatch started by this spec never claims it.
      scheduledFor: row.status === "QUEUED" ? future : t(0),
      attempts: row.attempts ?? (row.status === "QUEUED" || row.status.startsWith("SKIPPED") ? 0 : 1),
      error: row.error ?? null,
      providerMessageId: progressed || row.status === "FAILED" ? `L-${TAG}-${Math.random().toString(36).slice(2, 8)}` : null,
      sentAt: progressed ? t(2_000) : null,
      deliveredAt: row.status === "DELIVERED" || row.status === "READ" ? t(5_000) : null,
      readAt: row.status === "READ" ? t(60_000) : null,
      createdAt: t(0),
    },
  });
}

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "needs a local DATABASE_URL");

test.beforeAll(async () => {
  test.setTimeout(120_000);

  if (sendingOn) {
    let n = 0;
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        try {
          mockSends.push(JSON.parse(raw));
        } catch {
          mockSends.push({});
        }
        n += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "success", logid: `L-mock-${TAG}-${n}` }));
      });
    });
    await new Promise<void>((r) => server!.listen(mockPort, "127.0.0.1", r));
  }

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
        tiers: [{ name: "10K", pricePaise: 0, quantityTotal: 400, maxPerOrder: 4 }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds["10k"];
  slug = `${TAG}-10k`;
  tierId = (await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })).id;

  // Settings: the organiser's number replied STOP.
  const organiser = "+919000000999";
  await db().organization.update({ where: { id: orgId }, data: { notificationPhone: organiser } });
  await db().notificationPreference.upsert({
    where: { phone: organiser },
    create: {
      phone: organiser,
      whatsappOptIn: false,
      whatsappOptOutAt: new Date("2026-12-05T13:12:00.000Z"),
    },
    update: { whatsappOptIn: false, whatsappOptInAt: null, whatsappOptOutAt: new Date("2026-12-05T13:12:00.000Z") },
  });

  // One booking per badge state, oldest first so the list reads top-down newest.
  await booking({ key: "none", buyerName: "Kiran (no phone)", phone: null, optIn: false, rows: [] });
  await booking({
    key: "noconsent",
    buyerName: "Farah Sheikh",
    phone: fakePhone(),
    optIn: false,
    rows: [{ status: "SKIPPED_NO_CONSENT", error: "The buyer did not tick WhatsApp on this booking" }],
  });
  await booking({
    key: "failed",
    buyerName: "Ravi Teja",
    phone: fakePhone(),
    optIn: true,
    rows: [
      { status: "DELIVERED" },
      { status: "FAILED", attempts: 5, error: "PROVIDER_ERROR: 1013 Recipient is not a valid WhatsApp user" },
    ],
  });
  await booking({ key: "read", buyerName: "Meena Iyer", phone: fakePhone(), optIn: true, rows: [{ status: "READ" }] });
  await booking({ key: "sent", buyerName: "Arjun Rao", phone: fakePhone(), optIn: true, rows: [{ status: "SENT" }] });
  await booking({ key: "queued", buyerName: "Lakshmi P", phone: fakePhone(), optIn: true, rows: [{ status: "QUEUED" }] });
  await booking({
    key: "delivered",
    buyerName: "Asha Reddy",
    phone: fakePhone(),
    optIn: true,
    rows: [{ status: "DELIVERED" }, { status: "DELIVERED" }],
    extra: [
      { type: "ORGANIZER_NEW_ORDER", status: "SKIPPED_NO_CONSENT", error: "The organiser's number replied STOP" },
      { type: "EVENT_REMINDER_24H", status: "QUEUED" },
    ],
  });
});

test.afterAll(async () => {
  // E2E_KEEP=1 leaves the rows in place for inspection (local database only; purge by tag later).
  if (hasDatabase && process.env.E2E_KEEP !== "1") {
    await purge(TAG);
    await db().notificationPreference.deleteMany({ where: { phone: { in: [...phones, "+919000000999"] } } });
  }
  await disconnect();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
});

test.describe("organiser", () => {
  test.use({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });

  test("orders list: one WhatsApp badge per booking", async ({ page }) => {
    test.setTimeout(180_000);
    expect(ownerId).toBe(`${TAG}-owner`);
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(`/dashboard/orders?eventId=${eventId}`);
    const table = page.getByRole("table");
    await expect(table).toBeVisible({ timeout: 60_000 });
    for (const label of ["Queued", "Sent", "Delivered", "Read", "Failed", "No consent"]) {
      await expect(table.getByText(label, { exact: true }).first()).toBeVisible();
    }
    // The two-ticket booking with one failure reads Failed, 1 of 2.
    await expect(table.getByText("1/2")).toBeVisible();
    // The WhatsApp column is the last of ten, past the table's horizontal scroll at laptop width
    // (as "Ticket email" already was). Scroll it into view for the picture.
    await table.evaluate((el) => {
      for (let node = el.parentElement; node; node = node.parentElement) node.scrollLeft = node.scrollWidth;
    });
    await shot(page, "01-orders-list-badges");
  });

  test("order page: badge, consent record, Resend and message history", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto(`/dashboard/orders/${orders.failed}`);
    await expect(page.getByText(/Asked for at checkout, \d\d\/\d\d\/\d{4}, \d\d:\d\d [AP]M IST/)).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.getByText("PROVIDER_ERROR: 1013 Recipient is not a valid WhatsApp user")).toBeVisible();
    await shot(page, "02-order-page-failed");

    await page.goto(`/dashboard/orders/${orders.noconsent}`);
    await expect(page.getByText("Not asked for on this booking")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("button", { name: /Resend the ticket on WhatsApp/ })).toHaveCount(0);
    await shot(page, "03-order-page-no-consent");
  });

  test("Resend ticket: queued, then refused for 10 minutes", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto(`/dashboard/orders/${orders.delivered}`);
    const resend = page.getByRole("button", { name: /Resend the ticket on WhatsApp/ });
    await expect(resend).toBeVisible({ timeout: 60_000 });
    await resend.click();

    if (!sendingOn) {
      await expect(page.getByText("WhatsApp sending is switched off for this site.")).toBeVisible({ timeout: 90_000 });
      await shot(page, "04-resend-switched-off");
      return;
    }

    // The first press compiles the route under `next dev`, which can take well over ten seconds.
    await expect(page.getByText(/Tickets queued on WhatsApp to \+91/)).toBeVisible({ timeout: 90_000 });
    await shot(page, "04-resend-queued");

    // The dispatch runs after the response, against the loopback mock.
    // Poll the rows, not the mock: the mock hears the send before the dispatcher records it.
    await expect
      .poll(
        async () =>
          (
            await db().notificationLog.findMany({
              where: { orderId: orders.delivered, channel: "WHATSAPP", idempotencyKey: { endsWith: ":resend1" } },
              select: { status: true },
            })
          ).map((r) => r.status),
        { timeout: 30_000 }
      )
      .toEqual(["SENT", "SENT"]);
    expect(mockSends.length).toBeGreaterThanOrEqual(2);

    await page.reload();
    await resend.click();
    await expect(page.getByText(/Already resent recently\. Try again in 10 minutes\./)).toBeVisible({ timeout: 30_000 });
    await shot(page, "05-resend-too-soon");
  });

  test("notifications list: filters, failure reasons, IST times", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(`/dashboard/notifications?eventId=${eventId}`);
    await expect(page.getByRole("heading", { name: "WhatsApp messages" })).toBeVisible({ timeout: 60_000 });
    // Desktop renders the table; the stacked mobile list is in the DOM but hidden at this width.
    const table = page.getByRole("table");
    await expect(table.getByText("The organiser's number replied STOP").first()).toBeVisible();
    await expect(table.getByText(/\d\d\/\d\d\/\d{4}, \d\d:\d\d [AP]M IST/).first()).toBeVisible();
    await shot(page, "06-notifications-all");

    await page.getByRole("combobox", { name: "Filter by WhatsApp status" }).click();
    await page.getByRole("option", { name: "Failed" }).click();
    await expect(page).toHaveURL(/state=FAILED/);
    await expect(table.getByText("PROVIDER_ERROR: 1013 Recipient is not a valid WhatsApp user")).toBeVisible();
    await expect(page.getByText(/^1 message matching\.$/)).toBeVisible();
    await shot(page, "07-notifications-failed-filter");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/dashboard/notifications?eventId=${eventId}`);
    await expect(page.getByRole("list", { name: "WhatsApp messages" })).toBeVisible({ timeout: 60_000 });
    await shot(page, "08-notifications-mobile");
  });

  test("a SCANNER is not shown the list", async ({ browser }) => {
    test.setTimeout(120_000);
    await db().admin.create({
      data: { orgId, clerkUserId: `${TAG}-scanner`, email: `scanner@${TAG}.test`, name: "Door", role: "SCANNER" },
    });
    const ctx = await browser.newContext({ extraHTTPHeaders: identity(`${TAG}-scanner`, `scanner@${TAG}.test`) });
    const page = await ctx.newPage();
    await page.goto("/dashboard/notifications");
    await expect(page.getByText("WhatsApp messages are visible to managers and owners.")).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.getByRole("table")).toHaveCount(0);
    await ctx.close();
  });

  test("settings: the alert number, paused because it replied STOP", async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto("/dashboard/settings");
    const box = page.getByLabel("Your WhatsApp number");
    await expect(box).toHaveValue("+919000000999", { timeout: 60_000 });
    await expect(page.getByText(/This number replied STOP on 05\/12\/2026, 06:42 PM IST/)).toBeVisible();
    await box.scrollIntoViewIfNeeded();
    await shot(page, "09-settings-paused");

    // A different number: the notice stands down before Save.
    await box.fill("+919000000998");
    await expect(page.getByText(/This number replied STOP/)).toHaveCount(0);
    await shot(page, "10-settings-new-number");
  });
});

test.describe("buyer", () => {
  test.use({ extraHTTPHeaders: { "x-forwarded-for": "198.51.100.61" } });

  test("checkout: the WhatsApp box is unticked, names the number, and is saved with a time", async ({ page }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/e/${slug}`);
    await page.getByRole("button", { name: "Get tickets" }).click();
    const form = page.getByRole("form", { name: "Checkout" });
    await expect(form).toBeVisible({ timeout: 60_000 });
    await form.getByLabel("Full name", { exact: false }).fill("Sana Khan");
    await form.getByLabel("Email", { exact: false }).fill(`sana@${TAG}.test`);

    const box = form.getByRole("checkbox", { name: /Send my tickets and event updates on WhatsApp/ });
    await expect(box).not.toBeChecked();
    await expect(box).toBeDisabled();
    await expect(form.getByText("Add a phone number above to choose this.")).toBeVisible();
    await box.scrollIntoViewIfNeeded();
    await shot(page, "11-checkout-no-phone");

    const phone = fakePhone();
    await form.getByLabel("Phone", { exact: false }).fill(phone.slice(3));
    await form.getByLabel("Phone", { exact: false }).blur();
    await expect(box).toBeEnabled();
    await expect(box).not.toBeChecked();
    await expect(form.getByText(phone).first()).toBeVisible();
    await shot(page, "12-checkout-phone-unticked");

    await box.check();
    await expect(box).toBeChecked();
    await shot(page, "13-checkout-ticked");

    await form.getByRole("button", { name: /confirm and pay|get tickets|confirm/i }).last().click();
    await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 60_000 });

    const order = await db().order.findFirstOrThrow({
      where: { eventId, buyerEmail: `sana@${TAG}.test` },
      select: { id: true, whatsappOptIn: true, whatsappOptInAt: true, buyerPhone: true },
    });
    expect(order.whatsappOptIn).toBe(true);
    expect(order.whatsappOptInAt).toBeInstanceOf(Date);
    expect(order.buyerPhone).toBe(phone);
    orders.checkout = order.id;
  });

  test("checkout left unticked records no consent", async ({ page }) => {
    test.setTimeout(240_000);
    await page.goto(`/e/${slug}`);
    await page.getByRole("button", { name: "Get tickets" }).click();
    const form = page.getByRole("form", { name: "Checkout" });
    await expect(form).toBeVisible({ timeout: 60_000 });
    await form.getByLabel("Full name", { exact: false }).fill("Vikram S");
    await form.getByLabel("Email", { exact: false }).fill(`vikram@${TAG}.test`);
    await form.getByLabel("Phone", { exact: false }).fill(fakePhone().slice(3));
    await form.getByRole("button", { name: /confirm and pay|get tickets|confirm/i }).last().click();
    await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 60_000 });
    const order = await db().order.findFirstOrThrow({
      where: { eventId, buyerEmail: `vikram@${TAG}.test` },
      select: { whatsappOptIn: true, whatsappOptInAt: true },
    });
    expect(order).toEqual({ whatsappOptIn: false, whatsappOptInAt: null });
  });
});

test.describe("organiser, after the checkout", () => {
  test.use({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });

  test("the order a buyer ticked shows the consent and its messages", async ({ page }) => {
    test.setTimeout(180_000);
    test.skip(!orders.checkout, "the checkout test did not run");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/dashboard/orders/${orders.checkout}`);
    await expect(page.getByText(/Asked for at checkout/)).toBeVisible({ timeout: 60_000 });
    await shot(page, "14-order-page-from-checkout-mobile");
    if (sendingOn) {
      await expect
        .poll(async () =>
          (
            await db().notificationLog.findMany({
              where: { orderId: orders.checkout, type: "TICKET_ISSUED", channel: "WHATSAPP" },
              select: { status: true },
            })
          ).map((r) => r.status)
        , { timeout: 30_000 })
        .toEqual(["SENT"]);
    }
  });
});
