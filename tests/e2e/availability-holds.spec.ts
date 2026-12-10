import { expect, request as playwrightRequest, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * "Available" must count active holds on the public event page.
 *
 * QA saw "100 available" on production while a checkout hold was live. The formula already
 * subtracted holds; what was wrong is that `/e/[slug]` is ISR, so a page generated before the
 * hold kept the old number. The fix revalidates the page on demand after every seat change, and
 * reaps expired holds before the loader reads.
 *
 * **Under `next dev` ISR does not cache, so this spec passes even without the revalidation** — it
 * pins the behaviour a visitor sees (hold → 97, lapse → 100) and the shared arithmetic, not the
 * cache. The cache is proven by `scripts/verify-availability-isr.mjs` against `next start`.
 */

const TAG = `avail-${Date.now()}`;
const SEATS = 100;

let slug: string;
let eventId: string;
let tierId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async ({ baseURL }) => {
  if (!hasDatabase) return;
  test.setTimeout(240_000); // cold route compiles under next dev
  const seeded = await seedOrg({
    tag: TAG,
    events: [
      {
        slug: "held",
        title: `Availability ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: SEATS, maxPerOrder: 10 }],
      },
    ],
  });
  eventId = seeded.eventIds.held;
  const event = await db().event.findUniqueOrThrow({
    where: { id: eventId },
    select: { slug: true, ticketTypes: { select: { id: true } } },
  });
  slug = event.slug;
  tierId = event.ticketTypes[0].id;

  // Sequential JSON warm-up (see registration-file.spec.ts): an HTML 404 is "not compiled yet",
  // a JSON answer of any status proves the route handler ran.
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.77" },
  });
  try {
    await ctx.get(`/e/${slug}`).catch(() => null);
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await ctx.post("/api/checkout/hold", { data: {} }).catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  } finally {
    await ctx.dispose();
  }
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

test("a live hold lowers the public count; a lapsed hold gives it back", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);

  await page.goto(`/e/${slug}`);
  await expect(page.getByText(/100\s*available/)).toBeVisible();

  const res = await request.post("/api/checkout/hold", {
    headers: { "x-forwarded-for": "203.0.113.201" },
    data: {
      eventId,
      buyer: { name: "Hold Buyer", email: `hold@${TAG}.test`.toLowerCase() },
      items: [{ ticketTypeId: tierId, quantity: 3 }],
    },
  });
  expect(res.status(), await res.text()).toBe(201);

  await page.reload();
  await expect(page.getByText(/97\s*available/)).toBeVisible();

  // The buyer walks away: the hold lapses and nothing has reaped it. The loader reaps before it
  // reads, so the next render shows the seats again without any cron.
  await db().hold.updateMany({
    where: { eventId, status: "ACTIVE" },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });

  await page.reload();
  await expect(page.getByText(/100\s*available/)).toBeVisible();
});
