import { expect, test, request as playwrightRequest, type APIRequestContext, type Page } from "@playwright/test";
import { db, disconnect, expectStreamed, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The order detail screen after a mutation (QA P1-3 and P2-4).
 *
 *   P1-3 — a note typed into "Note (optional)" and a Verify / Reject click left no trace anywhere.
 *          `OrderVerificationEvent` now records who, when, which action and the note, and the
 *          verification panel lists them.
 *   P2-4 — after Verify the header still said PENDING, "Paid" said "Not paid" and the buttons
 *          stayed until a manual reload; after setting a door PIN the "No PIN set" warning
 *          outlived the "Door PIN set" toast.
 *
 * **Root cause of P2-4, as measured here.** The components did call `router.refresh()` and the
 * refresh did fire and did land — but they derived the post-mutation view *only* from server
 * props, so everything read stale for as long as the refresh took. Under `next dev` against a
 * local database that is a fraction of a second; production runs its functions in iad1 against a
 * database in Singapore, ~2 s a round trip with several sequential queries on this page. The
 * tests below therefore run the key assertions with every RSC refresh request **held back 3 s**
 * and assert the view is already correct *before* it is released.
 *
 * Every assertion that matters is made without a reload.
 */

const TAG = `ovr-${Date.now().toString(36)}`;
const PRICE = 50_000;
/** How long a held-back refresh is delayed — production latency, modelled. */
const REFRESH_DELAY_MS = 3_000;

let ownerId = "";
let eventId = "";
let tierId = "";

test.describe.configure({ mode: "serial", timeout: 180_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

let ipCounter = 0;
function fromIp(): { "x-forwarded-for": string } {
  ipCounter += 1;
  return { "x-forwarded-for": `198.51.100.${20 + (ipCounter % 150)}` };
}

let utrCounter = 0;
function nextUtr(): string {
  utrCounter += 1;
  return String(400_000_000_000 + utrCounter);
}

let buyerCounter = 0;

/** A PENDING UPI order with a claim on file, made the way a real buyer makes one. */
async function claimedOrder(request: APIRequestContext): Promise<{ orderId: string; utr: string }> {
  buyerCounter += 1;
  // One retry on a dropped socket: the first request after a long warm-up can land while `next dev`
  // is still recompiling, and a hang-up there says nothing about the product.
  const send = () => request.post("/api/checkout/hold", {
    headers: fromIp(),
    data: {
      eventId,
      buyer: {
        name: `Verify Buyer ${buyerCounter}`,
        email: `buyer-${buyerCounter}@${TAG}.test`,
        phone: `+9198${String(20_000_000 + buyerCounter)}`,
      },
      items: [{ ticketTypeId: tierId, quantity: 1 }],
    },
  });
  const hold = await send().catch(() => send());
  expect(hold.status(), await hold.text()).toBe(201);
  const orderId = ((await hold.json()).data as { orderId: string }).orderId;
  const utr = nextUtr();
  const res = await request.post("/api/checkout/claim", { headers: fromIp(), data: { orderId, utr } });
  expect(res.status(), await res.text()).toBe(200);
  return { orderId, utr };
}

/**
 * Retry until a path answers with a JSON envelope. A cold route under `next dev` answers Next's
 * own HTML 404 — which silently satisfies a "refused" assertion — and `Promise.all` warm-up does
 * not help because the warm-up request is itself served that 404. Sequential, until JSON.
 */
async function warmRoutes(baseURL: string, adminHeaders: Record<string, string>): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.19" },
  });
  async function apiIsRouted(label: string, send: () => Promise<{ headers(): Record<string, string> }>) {
    for (let attempt = 0; attempt < 240; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }
  try {
    await apiIsRouted("POST /api/checkout/hold", () => ctx.post("/api/checkout/hold", { data: {} }));
    await apiIsRouted("POST /api/checkout/claim", () => ctx.post("/api/checkout/claim", { data: {} }));
    await apiIsRouted("POST /api/orders/[id]/verify-payment", () =>
      ctx.post("/api/orders/warm-up/verify-payment", { data: {} })
    );
    await apiIsRouted("POST /api/orders/[id]/reject-payment", () =>
      ctx.post("/api/orders/warm-up/reject-payment", { data: {} })
    );
    await apiIsRouted("PUT /api/events/[id]/scanner-pin", () =>
      ctx.put("/api/events/warm-up/scanner-pin", { data: {} })
    );
    // Pages: compile time only, and as the admin — an anonymous hit never reaches the page body, so
    // it would leave the heavy dashboard modules to be compiled inside the first test's budget.
    await ctx
      .get("/dashboard/orders/warm-up-not-an-order", { headers: adminHeaders, timeout: 120_000 })
      .catch(() => null);
    await ctx
      .get(`/dashboard/events/${eventId}`, { headers: adminHeaders, timeout: 120_000 })
      .catch(() => null);
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({}, testInfo) => {
  if (!hasDatabase) return;
  // The first hit on each route compiles it under `next dev`; the warm-up below is what takes time.
  testInfo.setTimeout(300_000);
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Verify Org ${TAG}`,
    collectionVpa: "fixture.events@okhdfcbank",
    collectionVpaName: "Fixture Events",
    events: [
      {
        slug: "upi",
        title: `Verify Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "Regular", pricePaise: PRICE, quantityTotal: 40, maxPerOrder: 4 }],
      },
    ],
  });
  ownerId = seeded.clerkUserId;
  eventId = seeded.eventIds.upi;
  tierId = (await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } })).id;
  await warmRoutes(String(testInfo.project.use.baseURL), identity(ownerId));
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/** Hold every RSC refresh request back, and count how many were issued. */
async function delayRefreshes(page: Page, ms: number): Promise<{ count: () => number }> {
  let n = 0;
  await page.route(
    (url) => url.searchParams.has("_rsc"),
    async (route) => {
      n += 1;
      await new Promise((r) => setTimeout(r, ms));
      await route.continue().catch(() => undefined);
    }
  );
  return { count: () => n };
}

async function openOrder(page: Page, orderId: string): Promise<void> {
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto(`/dashboard/orders/${orderId}`);
  await expectStreamed(page, "UPI payment verification", { exact: true });
}

test("verify with a note updates the whole screen with no reload, even while the refresh is slow", async ({
  page,
  request,
}) => {
  const { orderId, utr } = await claimedOrder(request);
  await openOrder(page, orderId);

  await expect(page.getByTestId("order-status")).toHaveText("Pending");
  await expect(page.getByTestId("order-paid-at")).toHaveText("Not paid");

  const refreshes = await delayRefreshes(page, REFRESH_DELAY_MS);
  await page.getByLabel("Note (optional)").fill("Matched HDFC statement 06/12");
  await page.getByTestId("upi-verify").click();
  // The first real verify under `next dev` compiles the mint path, so wait for the API answer
  // itself; the clock that matters starts there, because that is when the held-back refresh does.
  const answered = page.waitForResponse(
    (r) => r.url().includes("/verify-payment") && r.request().method() === "POST",
    { timeout: 120_000 }
  );
  await page.getByRole("button", { name: /I've seen this payment/ }).click();
  await answered;

  // The refresh is parked for 3 s. Everything below must already be true.
  await expect(page.getByRole("main").getByText(/Verified — 1 ticket issued/)).toBeVisible({ timeout: 2_000 });
  await expect(page.getByTestId("order-status")).toHaveText("Paid", { timeout: 2_000 });
  await expect(page.getByTestId("order-paid-at")).not.toHaveText("Not paid");
  await expect(page.getByTestId("upi-verify")).toHaveCount(0);
  await expect(page.getByTestId("upi-reject")).toHaveCount(0);
  await expect(page.getByTestId("upi-refreshing")).toBeVisible();

  const line = page.getByTestId("upi-verification-entry");
  await expect(line).toHaveCount(1);
  await expect(line).toContainText("Verified");
  await expect(line).toContainText("Matched HDFC statement 06/12");
  await expect(line).toContainText("by You"); // the local entry, until the server's replaces it
  expect(refreshes.count(), "a refresh must actually be issued after the mutation").toBeGreaterThan(0);

  // Then the refresh lands: attendees appear, "Updating" goes, and the history is still one line
  // (the local entry is replaced by the server's, not duplicated).
  await expect(page.getByRole("cell", { name: "Regular" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("upi-refreshing")).toHaveCount(0);
  await expect(page.getByTestId("upi-verification-entry")).toHaveCount(1);
  await expect(page.getByTestId("upi-verification-entry")).toContainText("by Fixture Owner");

  // Persisted: a reload shows the same line, from the table.
  await page.reload();
  await expectStreamed(page, "UPI payment verification", { exact: true, timeout: 30_000 });
  await expect(page.getByTestId("upi-verification-entry")).toHaveCount(1);
  await expect(page.getByTestId("upi-verification-entry")).toContainText("Matched HDFC statement 06/12");

  const rows = await db().orderVerificationEvent.findMany({ where: { orderId } });
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ action: "VERIFIED", note: "Matched HDFC statement 06/12", utr });
});

test("reject with a note shows a Rejected line, and the history survives a reload", async ({
  page,
  request,
}) => {
  const { orderId, utr } = await claimedOrder(request);
  await openOrder(page, orderId);

  await page.getByLabel("Note (optional)").fill("Amount did not match");
  await page.getByTestId("upi-reject").click();
  const answered = page.waitForResponse(
    (r) => r.url().includes("/reject-payment") && r.request().method() === "POST",
    { timeout: 120_000 }
  );
  await page.getByRole("button", { name: "Reject and clear reference" }).click();
  await answered;

  await expect(page.getByRole("main").getByText("Claim rejected", { exact: true })).toBeVisible({
    timeout: 5_000,
  });
  await expect(page.getByTestId("upi-verify")).toHaveCount(0);
  const line = page.getByTestId("upi-verification-entry");
  await expect(line).toHaveCount(1);
  await expect(line).toContainText("Rejected");
  await expect(line).toContainText("Amount did not match");
  await expect(line).toContainText(`UTR ${utr}`);

  // After a reload `upiUtr` is NULL — the panel used to vanish with the history inside it.
  await page.reload();
  await expectStreamed(page, "UPI payment verification", { exact: true, timeout: 30_000 });
  await expect(page.getByTestId("upi-verification-entry")).toHaveCount(1);
  await expect(page.getByTestId("upi-verification-entry")).toContainText("Amount did not match");
  await expect(page.getByTestId("upi-verify")).toHaveCount(0);
});

test("setting a door PIN clears 'No PIN set' without a reload, even while the refresh is slow", async ({
  page,
}) => {
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto(`/dashboard/events/${eventId}`);
  await expectStreamed(page, { testId: "pin-state" });
  await expect(page.getByTestId("pin-state")).toContainText("No PIN set");

  const refreshes = await delayRefreshes(page, REFRESH_DELAY_MS);
  await page.getByLabel("Set a PIN").fill("482913");
  const answered = page.waitForResponse(
    (r) => r.url().includes("/scanner-pin") && r.request().method() === "PUT",
    { timeout: 120_000 }
  );
  await page.getByRole("button", { name: "Set PIN" }).click();
  await answered;

  await expect(page.getByText("Write this down now")).toBeVisible({ timeout: 2_000 });
  await expect(page.getByTestId("pin-state")).toContainText("A PIN is set", { timeout: 2_000 });
  await expect(page.getByTestId("pin-state")).not.toContainText("No PIN set");
  expect(refreshes.count()).toBeGreaterThan(0);

  // Once the refresh lands the server's answer agrees, and the control is now "Replace".
  await expect(page.getByRole("button", { name: "Replace PIN" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("pin-state")).toContainText("A PIN is set");
});
