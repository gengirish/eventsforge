import { expect, test, type Page } from "@playwright/test";
import {
  db,
  disconnect,
  expectStreamed,
  hasDatabase,
  identity,
  purge,
  seedOrg,
} from "./helpers";

/**
 * Order attribution end to end — PLAN-ORDER-ATTRIBUTION.md.
 *
 * A buyer lands on a tagged link, wanders to the organizer page and back **without the query
 * string**, buys a free ticket, and the organizer sees where they came from: on the order, in the
 * orders CSV and in the event's "Bookings by source" card. That is the whole feature, and the
 * middle step is the one only a browser can prove — `sessionStorage` surviving two navigations
 * (D4) on pages that are statically rendered, so the server could never have read the query (D3).
 *
 * The event is free on purpose. A ₹0 cart skips Razorpay entirely and goes straight to a PAID
 * order, so this needs no gateway and no credential this suite withholds. The rail is still
 * stated (`paymentMode`) and so is the plan, per the fixture rule: a default that later moves
 * must not quietly reroute what this file thinks it is testing.
 */

const TAG = `attr-${Date.now().toString(36)}`;

let orgId = "";
let orgSlug = "";
let ownerId = "";
let taggedEventId = "";
let taggedSlug = "";
let untaggedSlug = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/**
 * Its own rate-limit bucket. `/api/checkout/hold` allows a handful of requests per IP per minute
 * and every browser test otherwise arrives from the same loopback address. See `checkout-ui.spec.ts`.
 */
const BUYER_HEADERS = { "x-forwarded-for": "198.51.100.23" };
test.use({ extraHTTPHeaders: BUYER_HEADERS });

test.beforeAll(async ({ request }) => {
  test.setTimeout(180_000);
  if (!hasDatabase) return;

  // A cold route answers 404 in HTML under `next dev`; warm the two this file leans on with a
  // sequential retry until a JSON body proves the handler ran (see registration-file.spec.ts).
  for (const path of ["/api/orders/export?type=paid"]) {
    for (let i = 0; i < 20; i++) {
      const res = await request.get(path);
      if ((res.headers()["content-type"] ?? "").includes("application/json")) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Attribution Org ${TAG}`,
    plan: "PRO",
    events: [
      {
        slug: "tagged",
        title: `Tagged Meetup ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "Community", pricePaise: 0, quantityTotal: 30, maxPerOrder: 4 }],
      },
      {
        slug: "plain",
        title: `Plain Meetup ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "Community", pricePaise: 0, quantityTotal: 30, maxPerOrder: 4 }],
      },
    ],
  });
  orgId = seeded.orgId;
  orgSlug = seeded.orgSlug;
  ownerId = seeded.clerkUserId;
  taggedEventId = seeded.eventIds.tagged;
  taggedSlug = `${TAG}-tagged`;
  untaggedSlug = `${TAG}-plain`;
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

async function warmEventPage(page: Page, slug: string, title: string): Promise<void> {
  await expect(async () => {
    await page.goto(`/e/${slug}`);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible({ timeout: 10_000 });
  }).toPass({ timeout: 120_000 });
  expect(await page.evaluate(() => window.sessionStorage.getItem("ef:attr"))).toBeNull();
}

async function buyFreeTicket(page: Page, email: string): Promise<void> {
  const start = page.getByRole("button", { name: "Get tickets" });
  await expect(start).toBeEnabled();
  await start.click();

  const form = page.getByRole("form", { name: "Checkout" });
  await expect(form).toBeVisible();
  await form.getByLabel("Full name", { exact: false }).fill("Asha Rao");
  await form.getByLabel("Email", { exact: false }).fill(email);
  await form.getByRole("button", { name: /confirm and pay/i }).click();

  await expect(page.getByText(/You.re going/)).toBeVisible({ timeout: 60_000 });
}

test("a tagged landing survives a detour and is credited on the order, the CSV and the event card", async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  const email = `tagged@${TAG}.test`;

  // 0. Warm the route. On a cold `next dev` the first request for /e/[slug] can be Next's own
  //    not-found page (CLAUDE.md, "A cold route answers 404"), which looks like a missing event.
  //    An untagged visit with no referrer writes nothing to storage, so this does not touch what
  //    the test measures.
  await warmEventPage(page, taggedSlug, `Tagged Meetup ${TAG}`);

  // 1. Land on the tagged link, and wait for the capture to have written storage.
  await page.goto(
    `/e/${taggedSlug}?utm_source=instagram&utm_medium=social&utm_campaign=launch&utm_content=IMG-07`
  );
  await page.waitForFunction(() => window.sessionStorage.getItem("ef:attr") !== null, undefined, {
    timeout: 30_000,
  });

  // 2. Detour to the organizer page and come back with a clean URL — no query string at all.
  await page.goto(`/o/${orgSlug}`);
  await page.goto(`/e/${taggedSlug}`);
  expect(new URL(page.url()).search).toBe("");

  // Storage still holds the first touch; the untagged return did not clear it.
  const stored = await page.evaluate(() => window.sessionStorage.getItem("ef:attr"));
  expect(stored).toContain("IMG-07");

  // 3. Buy.
  await buyFreeTicket(page, email);

  const order = await db().order.findFirstOrThrow({
    where: { eventId: taggedEventId, buyerEmail: email },
    select: {
      id: true,
      reference: true,
      status: true,
      utmSource: true,
      utmMedium: true,
      utmCampaign: true,
      utmContent: true,
    },
  });
  expect(order.status).toBe("PAID");
  expect(order).toMatchObject({
    utmSource: "instagram",
    utmMedium: "social",
    utmCampaign: "launch",
    utmContent: "IMG-07",
  });

  // 4. The organizer's order page says where the buyer came from.
  const owner = identity(ownerId);
  await page.setExtraHTTPHeaders({ ...BUYER_HEADERS, ...owner });
  await page.goto(`/dashboard/orders/${order.id}`);
  await expectStreamed(page, "instagram · social · launch · IMG-07");
  await expect(page.getByText("Came from")).toHaveCount(1);

  // 5. The orders CSV carries the six columns, and this row's content code.
  const csvRes = await request.get("/api/orders/export?type=paid", { headers: owner });
  expect(csvRes.status()).toBe(200);
  const csv = await csvRes.text();
  const [header, ...rows] = csv.split("\r\n").filter(Boolean);
  for (const column of ["UTM source", "UTM medium", "UTM campaign", "UTM content", "UTM term", "Referrer"]) {
    expect(header).toContain(column);
  }
  const line = rows.find((r) => r.includes(order.reference));
  expect(line, "the tagged order is in the export").toBeDefined();
  expect(line).toContain("IMG-07");
  expect(line).toContain("instagram");

  // 6. The event page rolls it up.
  await page.goto(`/dashboard/events/${taggedEventId}`);
  await expectStreamed(page, "Bookings by source");
  // The whole card (`data-slot="card"`), not the innermost div holding the title — that one is
  // the header and does not contain the table.
  const card = page.locator('[data-slot="card"]').filter({ hasText: "Bookings by source" });
  const row = card.getByRole("row", { name: /instagram\s+IMG-07\s+1\s+1/ });
  await expect(row).toBeVisible();
  // The drill-down names the exact group the row counts, and only paid orders (review fix).
  const href = await row.getByRole("link", { name: "instagram" }).getAttribute("href");
  const drill = new URLSearchParams(href!.split("?")[1]);
  expect(drill.get("source")).toBe("instagram");
  expect(drill.get("content")).toBe("IMG-07");
  expect(drill.get("paid")).toBe("1");
});

test("an untagged visit leaves the order with no 'Came from' line", async ({ page }) => {
  test.setTimeout(240_000);
  const email = `plain@${TAG}.test`;

  // A fresh context has an empty sessionStorage, and nothing here carries a utm_* or an external
  // referrer.
  await warmEventPage(page, untaggedSlug, `Plain Meetup ${TAG}`);

  await buyFreeTicket(page, email);

  const order = await db().order.findFirstOrThrow({
    where: { buyerEmail: email, orgId },
    select: {
      id: true,
      reference: true,
      utmSource: true,
      utmMedium: true,
      utmCampaign: true,
      utmContent: true,
      utmTerm: true,
      referrerHost: true,
    },
  });
  expect(order).toMatchObject({
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    utmContent: null,
    utmTerm: null,
    referrerHost: null,
  });

  await page.setExtraHTTPHeaders({ ...BUYER_HEADERS, ...identity(ownerId) });
  await page.goto(`/dashboard/orders/${order.id}`);
  // Wait on something the page always renders, then assert the absence.
  // The bare reference also matches the heading, and "Order <ref>" matches twice too (the
  // document title), so wait on the ticket code cell, exact — rendered in the same server segment
  // as the "Came from" row would be.
  await expect(page.getByRole("heading", { level: 1, name: `Order ${order.reference}` })).toBeVisible();
  await expectStreamed(page, `${order.reference}-01`, { exact: true });
  await expect(page.getByText("Came from")).toHaveCount(0);
});
