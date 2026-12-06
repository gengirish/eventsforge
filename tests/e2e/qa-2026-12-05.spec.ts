import { join, resolve } from "node:path";
import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg, seedTicket } from "./helpers";

/**
 * Regression specs for the QA fix pack of 05/12/2026 (branch `fix/qa-2026-12-05`).
 *
 * One file, one scenario per defect, each on its **own** freshly seeded organization so no list
 * assertion can be satisfied (or broken) by a sibling test's rows:
 *
 *   D1  cancelling an event with paid orders — the dialog names them, the list keeps the real
 *       sold count rather than "0 / 0", and "Refunds not started" leads to those orders.
 *   D2  a PENDING order's money card never claims money "reached your account"; a UPI claim
 *       left unverified for over a week is badged "Awaiting > 7 days".
 *   D4  equal payout and collection UPI ids need an explicit, per-save confirmation.
 *   D7  the New event composer refuses a negative price, a capacity over the FREE seat cap, an
 *       end before the start and a start in the past — inline, and without creating anything.
 *   D8  a PUBLISHED event whose end has passed reads "Ended", filters as ended, and stops
 *       nagging for a door PIN on /dashboard/scan.
 *   D9  an unlisted event is off the organizer profile but its own page still serves, noindex.
 *   D10 an org slug rename leaves a 308 behind, and the retired slug is never reused.
 *   D11 the orders table fits 1024, 1280 and 1536 wide without horizontal scroll.
 *
 * Every fixture states its rail and plan (CLAUDE.md: "a fixture must state anything a product
 * default might later move under it"). Everything is scoped under one TAG and removed by deleting
 * the organizations in `afterAll`.
 *
 * Evidence screenshots land in `docs/qa-2026-12-05/evidence/` and are committed with the fix pack.
 */

const TAG = `qa1205-${Date.now().toString(36)}`;
const EVIDENCE_DIR = resolve(process.cwd(), "docs/qa-2026-12-05/evidence");
const DAY_MS = 86_400_000;

// Not serial: every test seeds its own org, so one failure must not hide the rest.
test.describe.configure({ timeout: 180_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

// ─────────────────────────────────────────────────────────────────────────────
// Harness
// ─────────────────────────────────────────────────────────────────────────────

let warmOwnerId = "";
let warmEventId = "";
let warmEventSlug = "";

/**
 * Sequential warm-up, the shape `registration-file.spec.ts` established. Under `next dev` a route
 * that has not compiled yet answers Next's own **HTML** 404, which would satisfy a status
 * assertion without the handler ever running. Every handler is wrapped in `withApiErrors()`, so a
 * JSON body is proof the route compiled and ran. Pages are warmed one at a time for the same
 * reason: a cold compile can outlast a single request's timeout and the first test then dies on
 * a page that is merely slow the first time.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: identity(warmOwnerId),
  });

  async function apiIsRouted(
    label: string,
    send: () => Promise<{ headers(): Record<string, string> }>
  ): Promise<void> {
    for (let attempt = 0; attempt < 120; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }

  async function pageIsServed(path: string): Promise<void> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = await ctx.get(path, { timeout: 90_000, maxRedirects: 0 }).catch(() => null);
      if (res && res.status() < 500 && res.status() !== 404) return;
      // A 404 here can be Next's cold-compile placeholder; only a page that never settles fails.
      if (res && res.status() === 404 && attempt >= 2) return;
    }
  }

  try {
    for (const path of [
      "/dashboard",
      `/dashboard/events/${warmEventId}`,
      "/dashboard/events/new",
      "/dashboard/orders",
      "/dashboard/orders/warm-up-not-an-order",
      "/dashboard/scan",
      "/dashboard/settings",
      `/o/${TAG}-warm`,
      `/e/${warmEventSlug}`,
    ]) {
      await pageIsServed(path);
    }
    // Anonymous on purpose: `requireRole()` refuses with a JSON 401 before the slug route's
    // per-org rate limiter is touched, so warming spends none of a test org's three renames.
    const anon = await playwrightRequest.newContext({ baseURL });
    try {
      await apiIsRouted("PUT /api/org/slug", () => anon.put("/api/org/slug", { data: {} }));
      await apiIsRouted("PUT /api/org", () => anon.put("/api/org", { data: {} }));
      await apiIsRouted("PATCH /api/events/[id]", () =>
        anon.patch("/api/events/warm-up-not-an-event", { data: {} })
      );
    } finally {
      await anon.dispose();
    }
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  test.setTimeout(600_000);
  if (!hasDatabase) return;

  const warm = await seedOrg({
    tag: `${TAG}-warm`,
    orgName: `QA Warm Org ${TAG}`,
    plan: "PRO",
    collectionVpa: "warm.e2e@okaxis",
    collectionVpaName: "Warm Org",
    events: [
      {
        slug: "ev",
        title: `Warm Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }],
      },
    ],
  });
  warmOwnerId = warm.clerkUserId;
  warmEventId = warm.eventIds.ev;
  warmEventSlug = `${TAG}-warm-ev`;

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

async function signIn(page: Page, clerkUserId: string): Promise<void> {
  // No login step: `E2E_BYPASS_CLERK=1` reads identity from these headers, and the Admin row must
  // already exist, so the bypass grants no role that was not seeded.
  await page.setExtraHTTPHeaders(identity(clerkUserId));
}

async function evidence(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(EVIDENCE_DIR, `${name}.png`), fullPage: true });
}

/** `YYYY-MM-DD` for the calendar day `days` from now in Asia/Kolkata — the composer's zone. */
function istDate(days: number): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(Date.now() + days * DAY_MS));
}

/** A body row of the page's table whose text includes `text`. */
function row(page: Page, text: string) {
  return page.getByRole("row").filter({ hasText: text });
}

// ─────────────────────────────────────────────────────────────────────────────
// D1 — cancelling an event that has paid orders
// ─────────────────────────────────────────────────────────────────────────────

test("D1: cancelling names the paid orders, and the list keeps the sold count and a Refunds not started badge", async ({
  page,
}) => {
  const tag = `${TAG}-d1`;
  const title = `QA D1 Cancelled Meetup ${TAG}`;
  const PRICE = 40_000; // ₹400
  const seeded = await seedOrg({
    tag,
    orgName: `QA D1 Org ${TAG}`,
    plan: "PRO",
    collectionVpa: "d1.e2e@okaxis",
    collectionVpaName: "QA D1",
    events: [
      {
        slug: "ev",
        title,
        paymentMode: "UPI_VPA",
        // The two seats the orders below hold. `seedTicket` moves no counter, so the ledger is
        // stated here — and it is exactly what "0 / 0" used to hide.
        tiers: [{ name: "GA", pricePaise: PRICE, quantityTotal: 50, quantitySold: 2 }],
      },
    ],
  });
  const eventId = seeded.eventIds.ev;
  const tierId = (await db().ticketType.findFirstOrThrow({ where: { eventId } })).id;
  const orders = [];
  for (const n of [1, 2]) {
    orders.push(
      await seedTicket({
        tag,
        orgId: seeded.orgId,
        eventId,
        ticketTypeId: tierId,
        attendeeName: `D1 Holder ${n}`,
        suffix: `o${n}`,
        totalPaise: PRICE,
        paymentModeSnapshot: "UPI_VPA",
        razorpayPaymentId: `manual_${tag}_${n}`,
      })
    );
  }

  await signIn(page, seeded.clerkUserId);
  await page.goto(`/dashboard/events/${eventId}`);
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible({ timeout: 60_000 });

  await page.getByRole("button", { name: "Cancel event", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: `Cancel “${title}”?` })).toBeVisible();
  // The paid orders are named before the click that strands them, with the money still owed.
  const note = dialog.getByRole("note");
  await expect(note).toContainText("2 paid orders · ₹800.00 not yet refunded — refunds are not automatic.");
  await expect(note.getByRole("link", { name: "View these orders" })).toHaveAttribute(
    "href",
    `/dashboard/orders?eventId=${eventId}&refund=outstanding`
  );
  await expect(dialog).toContainText("Nobody is emailed and nothing is refunded.");

  await dialog.getByRole("button", { name: "Cancel the event" }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });
  await expect
    .poll(async () => (await db().event.findUniqueOrThrow({ where: { id: eventId } })).status)
    .toBe("CANCELLED");
  // `router.refresh()` re-renders the server page; on a cold dev server that alone can take a while.
  await expect(page.getByRole("heading", { name: "This event is cancelled" })).toBeVisible({
    timeout: 60_000,
  });

  // The event page's own badge is the link into the filtered orders view. (On the events list the
  // same badge is plain text — `event-table.tsx` renders it as a bare `Badge` — so the list's
  // assertions below check its presence and wording, and the navigation is asserted from here.)
  const pageBadge = page.getByRole("link", { name: "Refunds not started (2)" });
  await expect(pageBadge).toHaveAttribute(
    "href",
    `/dashboard/orders?eventId=${eventId}&refund=outstanding`
  );

  // ── The events list ──────────────────────────────────────────────────────────────────────
  await page.goto("/dashboard");
  const listRow = row(page, title);
  await expect(listRow).toHaveCount(1, { timeout: 30_000 });
  await expect(listRow).toContainText("Cancelled");
  await expect(listRow).toContainText("Refunds not started (2)");
  // The sold count survives the cancel. "0 / 0" is the bug this replaces.
  await expect(listRow).toContainText("2 sold · 2 not refunded");
  await expect(listRow).not.toContainText("0 / 0");
  await evidence(page, "d1-cancelled-event-row-refunds-not-started");

  // ── …and the badge's destination lists exactly those two orders ──────────────────────────
  await page.goto(`/dashboard/events/${eventId}`);
  await page.getByRole("link", { name: "Refunds not started (2)" }).click();
  await expect(page).toHaveURL(
    new RegExp(`/dashboard/orders\\?eventId=${eventId}&refund=outstanding$`),
    { timeout: 30_000 }
  );
  await expect(page.getByRole("status").filter({ hasText: "2 orders matching." })).toBeVisible();
  for (const o of orders) await expect(row(page, o.orderRef)).toHaveCount(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// D2 — the money card on an unpaid order, and the stale-claim badge
// ─────────────────────────────────────────────────────────────────────────────

test("D2: a PENDING UPI order never says money reached the organizer, and a week-old claim is badged", async ({
  page,
}) => {
  const tag = `${TAG}-d2`;
  const seeded = await seedOrg({
    tag,
    orgName: `QA D2 Org ${TAG}`,
    plan: "PRO",
    collectionVpa: "d2.e2e@okaxis",
    collectionVpaName: "QA D2",
    events: [
      {
        slug: "ev",
        title: `QA D2 Workshop ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 200_000, quantityTotal: 20 }],
      },
    ],
  });
  const eventId = seeded.eventIds.ev;

  /** A PENDING direct-UPI order: no payment id, no paidAt, no tickets. */
  async function pendingOrder(suffix: string, claim?: { daysAgo: number; utr: string }) {
    const reference = `${tag}-${suffix}`.toUpperCase();
    const order = await db().order.create({
      data: {
        orgId: seeded.orgId,
        eventId,
        reference,
        status: "PENDING",
        buyerName: `D2 Buyer ${suffix}`,
        buyerEmail: `buyer-${suffix}@${tag}.test`,
        subtotalPaise: 200_000,
        totalPaise: 200_000,
        paymentModeSnapshot: "UPI_VPA",
        platformFeeBpsSnapshot: 0,
        ...(claim
          ? {
              upiUtr: claim.utr,
              paymentClaimedAt: new Date(Date.now() - claim.daysAgo * DAY_MS),
            }
          : {}),
      },
      select: { id: true, reference: true },
    });
    return order;
  }

  const unclaimed = await pendingOrder("open");
  const stale = await pendingOrder("stale", { daysAgo: 8, utr: "512345678901" });
  // The control: claimed six days ago is merely waiting, not stale.
  const fresh = await pendingOrder("fresh", { daysAgo: 6, utr: "512345678902" });

  await signIn(page, seeded.clerkUserId);

  // ── An unpaid, unclaimed order ──────────────────────────────────────────────────────────
  await page.goto(`/dashboard/orders/${unclaimed.id}`);
  await expect(page.getByRole("heading", { name: `Order ${unclaimed.reference}`, level: 1 })).toBeVisible({
    timeout: 60_000,
  });
  // What it says instead of the old "the full ₹2,000.00 reached your account directly".
  await expect(page.getByText("Not paid yet — nothing has reached you.")).toBeVisible();
  await expect(page.getByText(/reached your account/i)).toHaveCount(0);
  // No paid amount: the total is what the buyer *owes*, and the Paid row says so.
  await expect(page.getByText("Buyer owes", { exact: true })).toBeVisible();
  await expect(page.getByText("Buyer paid", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Not paid", { exact: true })).toBeVisible();
  await expect(page.getByText("Awaiting > 7 days")).toHaveCount(0);
  await evidence(page, "d2-pending-order-not-paid");

  // ── A claim nobody has verified for eight days ──────────────────────────────────────────
  await page.goto(`/dashboard/orders/${stale.id}`);
  await expect(page.getByRole("heading", { name: `Order ${stale.reference}`, level: 1 })).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    page.getByText(
      "The buyer says they have paid. Nothing is confirmed until you check your bank or UPI app and verify the payment."
    )
  ).toBeVisible();
  await expect(page.getByText(/reached your account/i)).toHaveCount(0);
  await expect(page.getByText("Buyer paid", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Awaiting > 7 days")).toBeVisible();
  await evidence(page, "d2-pending-order-claim-awaiting-over-7-days");

  // ── The same badge in the list, and only on the stale row ───────────────────────────────
  await page.goto("/dashboard/orders");
  await expect(row(page, stale.reference)).toHaveCount(1, { timeout: 30_000 });
  await expect(row(page, stale.reference)).toContainText("Awaiting verification");
  await expect(row(page, stale.reference)).toContainText("Awaiting > 7 days");
  await expect(row(page, fresh.reference)).toContainText("Awaiting verification");
  await expect(row(page, fresh.reference)).not.toContainText("Awaiting > 7 days");
  await expect(row(page, unclaimed.reference)).not.toContainText("Awaiting");
});

// ─────────────────────────────────────────────────────────────────────────────
// D7 — New event validation
// ─────────────────────────────────────────────────────────────────────────────

test("D7: the composer refuses a negative price, an over-cap capacity, an end before the start and a past start — and creates nothing", async ({
  page,
}) => {
  const tag = `${TAG}-d7`;
  const seeded = await seedOrg({
    tag,
    orgName: `QA D7 Org ${TAG}`,
    // FREE on purpose: the 100-seat cap is the thing under test.
    plan: "FREE",
    defaultPaymentMode: "UPI_VPA",
  });

  let eventPosts = 0;
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/events") eventPosts += 1;
  });

  await signIn(page, seeded.clerkUserId);
  await page.goto("/dashboard/events/new");
  const form = page.getByRole("form", { name: "New event" });
  await expect(form.getByLabel("Title")).toBeVisible({ timeout: 60_000 });
  // Wait for the prefilled window, which an effect writes after mount.
  await expect(form.getByLabel("Start date")).not.toHaveValue("");

  const startDate = form.getByLabel("Start date", { exact: true });
  const endDate = form.getByLabel("End date", { exact: true });
  const price = form.getByLabel("Ticket price");
  const capacity = form.getByLabel("Capacity");

  // The date pickers grey out the past. `min` is the server's "today" in the event's zone; within
  // half an hour after midnight IST it can still read yesterday, so both are accepted.
  const startMin = await startDate.getAttribute("min");
  expect([istDate(0), istDate(-1)]).toContain(startMin);
  // The end box cannot be set before the start's day.
  await expect(endDate).toHaveAttribute("min", (await startDate.inputValue()) || startMin!);

  // ── A negative price, on blur ────────────────────────────────────────────────────────────
  await price.fill("-50");
  await price.blur();
  await expect(price).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByText("Price can't be negative")).toBeVisible();

  // ── Over the FREE plan's 100 seats, on blur ──────────────────────────────────────────────
  await expect(capacity).toHaveAttribute("placeholder", "100");
  await capacity.fill("150");
  await capacity.blur();
  await expect(capacity).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByText("Your plan allows up to 100 seats per event")).toBeVisible();

  // ── A start in the past, on blur ─────────────────────────────────────────────────────────
  await startDate.fill(istDate(-1));
  await startDate.blur();
  await expect(startDate).toHaveAttribute("aria-invalid", "true");
  await expect(startDate).toHaveAccessibleDescription("The event can't start in the past");

  // ── An end before the start, on blur (start moved safely into the future first) ──────────
  await startDate.fill(istDate(10));
  await startDate.blur();
  await expect(form.getByText("The event can't start in the past")).toHaveCount(0);
  await endDate.fill(istDate(9));
  await endDate.blur();
  await expect(endDate).toHaveAttribute("aria-invalid", "true");
  await expect(endDate).toHaveAccessibleDescription("Event must end after it starts");

  // ── Submit with all four wrong at once: every row says why, nothing is sent ───────────────
  await form.getByLabel("Title").fill(`QA D7 Invalid ${TAG}`);
  await startDate.fill(istDate(-1));
  await endDate.fill(istDate(-2));
  await form.getByRole("button", { name: "Create event" }).click();

  await expect(form.getByText("Price can't be negative")).toBeVisible();
  await expect(form.getByText("Your plan allows up to 100 seats per event")).toBeVisible();
  await expect(startDate).toHaveAccessibleDescription("The event can't start in the past");
  await expect(endDate).toHaveAccessibleDescription("Event must end after it starts");
  await expect(page).toHaveURL(/\/dashboard\/events\/new$/);
  await evidence(page, "d7-composer-validation-errors");

  // Nothing reached the API, and nothing reached Postgres.
  await page.waitForTimeout(1_000);
  expect(eventPosts).toBe(0);
  expect(await db().event.count({ where: { orgId: seeded.orgId } })).toBe(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// D8 — Ended, the view filter, and the door-PIN nag
// ─────────────────────────────────────────────────────────────────────────────

test("D8: an event whose end has passed reads Ended, filters as ended, and is not nagged for a door PIN", async ({
  page,
}) => {
  const tag = `${TAG}-d8`;
  const endedTitle = `QA D8 Yesterday Gig ${TAG}`;
  const upcomingTitle = `QA D8 Next Month Gig ${TAG}`;
  const seeded = await seedOrg({
    tag,
    orgName: `QA D8 Org ${TAG}`,
    plan: "PRO",
    collectionVpa: "d8.e2e@okaxis",
    collectionVpaName: "QA D8",
    events: [
      // Started two days ago and ran for a day: ended yesterday, still PUBLISHED in the row.
      {
        slug: "ended",
        title: endedTitle,
        status: "PUBLISHED",
        startsInDays: -2,
        durationHours: 24,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }],
      },
      {
        slug: "upcoming",
        title: upcomingTitle,
        status: "PUBLISHED",
        startsInDays: 30,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }],
      },
    ],
  });
  // The stored status is not touched by anything: Ended is derived for display only.
  expect(
    (await db().event.findUniqueOrThrow({ where: { id: seeded.eventIds.ended } })).status
  ).toBe("PUBLISHED");

  await signIn(page, seeded.clerkUserId);

  // ── All ──────────────────────────────────────────────────────────────────────────────────
  await page.goto("/dashboard");
  await expect(row(page, endedTitle)).toHaveCount(1, { timeout: 30_000 });
  await expect(row(page, endedTitle).getByText("Ended", { exact: true })).toBeVisible();
  await expect(row(page, endedTitle).getByText("Published", { exact: true })).toHaveCount(0);
  await expect(row(page, upcomingTitle).getByText("Published", { exact: true })).toBeVisible();
  await expect(row(page, upcomingTitle).getByText("Ended", { exact: true })).toHaveCount(0);
  await evidence(page, "d8-events-list-ended-badge");

  const views = page.getByRole("navigation", { name: "Filter events" });

  // ── ?view=ended ──────────────────────────────────────────────────────────────────────────
  await page.goto("/dashboard?view=ended");
  await expect(views.getByRole("link", { name: "Ended" })).toHaveAttribute("aria-current", "page");
  await expect(row(page, endedTitle)).toHaveCount(1);
  await expect(row(page, upcomingTitle)).toHaveCount(0);

  // ── ?view=upcoming ───────────────────────────────────────────────────────────────────────
  await page.goto("/dashboard?view=upcoming");
  await expect(views.getByRole("link", { name: "Upcoming" })).toHaveAttribute("aria-current", "page");
  await expect(row(page, upcomingTitle)).toHaveCount(1);
  await expect(row(page, endedTitle)).toHaveCount(0);

  // ── /dashboard/scan ──────────────────────────────────────────────────────────────────────
  await page.goto("/dashboard/scan");
  await expect(page.getByRole("heading", { name: "Scan", level: 1 })).toBeVisible({ timeout: 60_000 });
  const endedCard = page.getByRole("listitem").filter({ hasText: endedTitle });
  const upcomingCard = page.getByRole("listitem").filter({ hasText: upcomingTitle });
  await expect(endedCard).toHaveCount(1);
  await expect(upcomingCard).toHaveCount(1);

  // The finished door is stated plainly, without the orange warning or the call to action.
  await expect(endedCard).toContainText("No PIN set.");
  await expect(endedCard.getByText(/door staff cannot open this scanner yet/)).toHaveCount(0);
  await expect(endedCard.getByRole("link", { name: "Set a door PIN" })).toHaveCount(0);

  // The upcoming one still needs a PIN and still says so.
  await expect(
    upcomingCard.getByText("No PIN set — door staff cannot open this scanner yet.")
  ).toBeVisible();
  await expect(upcomingCard.getByRole("link", { name: "Set a door PIN" })).toBeVisible();
  await evidence(page, "d8-scan-page-ended-no-pin-nag");
});

// ─────────────────────────────────────────────────────────────────────────────
// D4 — equal payout and collection UPI ids
// ─────────────────────────────────────────────────────────────────────────────

test("D4: the same UPI id in payout and collection needs a per-save confirmation that any edit withdraws", async ({
  page,
  request,
}) => {
  const tag = `${TAG}-d4`;
  const seeded = await seedOrg({
    tag,
    orgName: `QA D4 Org ${TAG}`,
    plan: "PRO",
    defaultPaymentMode: "UPI_VPA",
  });
  const orgRow = () =>
    db().organization.findUniqueOrThrow({
      where: { id: seeded.orgId },
      select: { payoutVpa: true, collectionVpa: true },
    });
  const SAME = "same.e2e@okhdfcbank";

  // The server holds the same line without the form's help: no acknowledgement, no write.
  const direct = await request.put("/api/org", {
    headers: identity(seeded.clerkUserId),
    data: { payoutVpa: SAME, collectionVpa: SAME },
  });
  expect(direct.headers()["content-type"]).toContain("application/json");
  expect(direct.status()).toBe(409);
  expect((await direct.json()).code).toBe("SAME_VPA");
  expect(await orgRow()).toEqual({ payoutVpa: null, collectionVpa: null });

  let orgPuts = 0;
  page.on("request", (req) => {
    if (req.method() === "PUT" && new URL(req.url()).pathname === "/api/org") orgPuts += 1;
  });

  await signIn(page, seeded.clerkUserId);
  await page.goto("/dashboard/settings");
  const form = page.getByRole("form", { name: "Organization settings" });
  const payout = form.getByLabel("UPI id (VPA)", { exact: true });
  const collection = form.getByLabel("Collection UPI id (VPA)", { exact: true });
  const ack = form.getByRole("checkbox", { name: "Yes, these are intentionally the same" });
  const save = form.getByRole("button", { name: "Save organization" });
  await expect(payout).toBeVisible({ timeout: 60_000 });

  await payout.fill(SAME);
  await expect(ack).toHaveCount(0);
  await collection.fill(SAME);

  // ── The warning appears, unticked ────────────────────────────────────────────────────────
  await expect(form.getByText("This is the same UPI id as your payout account under Fees and payouts.")).toBeVisible();
  await expect(ack).toBeVisible();
  await expect(ack).not.toBeChecked();

  // ── Save without ticking: refused in the form, nothing sent, nothing written ──────────────
  await save.click();
  const refusal = form.getByText(
    "Your payout UPI id and your collection UPI id are the same. Tick “Yes, these are intentionally the same” to save, or change one of them."
  );
  await expect(refusal).toBeVisible();
  await expect(ack).toHaveAttribute("aria-invalid", "true");
  await evidence(page, "d4-settings-same-vpa-warning");
  await page.waitForTimeout(1_000);
  expect(orgPuts).toBe(0);
  expect(await orgRow()).toEqual({ payoutVpa: null, collectionVpa: null });

  // ── A tick confirms the pair as it was; editing either side withdraws it ──────────────────
  await ack.click();
  await expect(ack).toBeChecked();
  await payout.press("End");
  await payout.pressSequentially("x");
  await expect(ack).toHaveCount(0); // different now, so no question to answer
  await payout.press("Backspace");
  await expect(payout).toHaveValue(SAME);
  await expect(ack).not.toBeChecked();

  await ack.click();
  await expect(ack).toBeChecked();
  await collection.press("End");
  await collection.pressSequentially("x");
  await collection.press("Backspace");
  await expect(collection).toHaveValue(SAME);
  await expect(ack).not.toBeChecked();

  // ── Ticked, saved ────────────────────────────────────────────────────────────────────────
  await ack.click();
  await expect(ack).toBeChecked();
  await save.click();
  await expect(page.getByText("Organization updated")).toBeVisible({ timeout: 30_000 });
  await expect.poll(orgRow).toEqual({ payoutVpa: SAME, collectionVpa: SAME });
  expect(orgPuts).toBe(1);
  // The confirmation covered that save only; the next save asks again.
  await expect(ack).not.toBeChecked();
});

// ─────────────────────────────────────────────────────────────────────────────
// D9 — an unlisted event
// ─────────────────────────────────────────────────────────────────────────────

test("D9: an unlisted event is off the organizer page, while its own page still serves with noindex", async ({
  page,
}) => {
  const tag = `${TAG}-d9`;
  const listedTitle = `QA D9 Listed Talk ${TAG}`;
  const hiddenTitle = `QA D9 Unlisted Talk ${TAG}`;
  const seeded = await seedOrg({
    tag,
    orgName: `QA D9 Org ${TAG}`,
    plan: "PRO",
    collectionVpa: "d9.e2e@okaxis",
    collectionVpaName: "QA D9",
    events: [
      {
        slug: "listed",
        title: listedTitle,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }],
      },
      {
        slug: "hidden",
        title: hiddenTitle,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }],
      },
    ],
  });
  // Raw SQL rather than `event.update({ data: { hiddenFromPublic } })`: the column is new on this
  // branch, and a generated client from another checkout must not be able to break the fixture.
  await db().$executeRaw`UPDATE "Event" SET "hiddenFromPublic" = true WHERE id = ${seeded.eventIds.hidden}`;

  // ── The organizer profile lists the control and not the unlisted one ────────────────────
  const profile = await page.goto(`/o/${seeded.orgSlug}`);
  expect(profile?.status()).toBe(200);
  await expect(page.getByText(listedTitle).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(hiddenTitle)).toHaveCount(0);

  // ── The unlisted event's own page is live for whoever has the link, and asks not to be indexed
  const hidden = await page.goto(`/e/${tag}-hidden`);
  expect(hidden?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: hiddenTitle })).toBeVisible();
  const robots = () =>
    page.locator('meta[name="robots"]').evaluateAll((els) => els.map((e) => e.getAttribute("content") ?? ""));
  await expect.poll(robots).toContainEqual(expect.stringMatching(/noindex/));

  // The control: a listed event carries no noindex.
  const listed = await page.goto(`/e/${tag}-listed`);
  expect(listed?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: listedTitle })).toBeVisible();
  expect((await robots()).some((c) => /noindex/.test(c))).toBe(false);
});

// ─────────────────────────────────────────────────────────────────────────────
// D10 — renaming an org's public address
//
// `PUT /api/org/slug` is rate-limited to 3 renames per org per 24h (in-memory without Upstash),
// so every test below uses its own organization.
// ─────────────────────────────────────────────────────────────────────────────

test("D10: after a rename the old /o/ address answers a 308 to the new one", async ({ request }) => {
  const tag = `${TAG}-d10a`;
  const seeded = await seedOrg({ tag, orgName: `QA D10a Org ${TAG}`, plan: "PRO" });
  const next = `${tag}-renamed`;

  const res = await request.put("/api/org/slug", {
    headers: identity(seeded.clerkUserId),
    data: { slug: next },
  });
  expect(res.status(), await res.text()).toBe(200);
  expect((await res.json()).data).toMatchObject({ slug: next, previousSlug: tag, changed: true });

  const old = await request.get(`/o/${tag}`, { maxRedirects: 0 });
  expect(old.status()).toBe(308);
  expect(new URL(old.headers()["location"], "http://x").pathname).toBe(`/o/${next}`);

  const current = await request.get(`/o/${next}`, { maxRedirects: 0 });
  expect(current.status()).toBe(200);
});

test("D10: a second organization cannot take a retired slug", async ({ request }) => {
  const tag = `${TAG}-d10b`;
  const first = await seedOrg({ tag, orgName: `QA D10b Org ${TAG}`, plan: "PRO" });
  const second = await seedOrg({ tag: `${tag}-other`, orgName: `QA D10b Other ${TAG}`, plan: "PRO" });

  const rename = await request.put("/api/org/slug", {
    headers: identity(first.clerkUserId),
    data: { slug: `${tag}-renamed` },
  });
  expect(rename.status(), await rename.text()).toBe(200);

  const grab = await request.put("/api/org/slug", {
    headers: identity(second.clerkUserId),
    data: { slug: tag },
  });
  expect(grab.headers()["content-type"]).toContain("application/json");
  expect(grab.status()).toBe(409);
  expect((await grab.json()).code).toBe("SLUG_RESERVED");
  // Nothing moved: the second org keeps its own slug.
  expect(
    (await db().organization.findUniqueOrThrow({ where: { id: second.orgId } })).slug
  ).toBe(`${tag}-other`);
});

test("D10: an organization cannot switch back to its own retired slug", async ({ request }) => {
  const tag = `${TAG}-d10c`;
  const seeded = await seedOrg({ tag, orgName: `QA D10c Org ${TAG}`, plan: "PRO" });
  const next = `${tag}-renamed`;

  const rename = await request.put("/api/org/slug", {
    headers: identity(seeded.clerkUserId),
    data: { slug: next },
  });
  expect(rename.status(), await rename.text()).toBe(200);

  const back = await request.put("/api/org/slug", {
    headers: identity(seeded.clerkUserId),
    data: { slug: tag },
  });
  expect(back.headers()["content-type"]).toContain("application/json");
  expect(back.status()).toBe(409);
  expect((await back.json()).code).toBe("SLUG_RESERVED");
  expect((await db().organization.findUniqueOrThrow({ where: { id: seeded.orgId } })).slug).toBe(next);
});

// ─────────────────────────────────────────────────────────────────────────────
// D11 — the orders table at laptop widths
// ─────────────────────────────────────────────────────────────────────────────

/** Seed an org whose orders page shows six realistic rows, and return its owner's identity. */
async function seedOrdersTable(tag: string): Promise<string> {
  const seeded = await seedOrg({
    tag,
    orgName: `QA D11 Org ${TAG}`,
    plan: "PRO",
    collectionVpa: "d11.e2e@okaxis",
    collectionVpaName: "QA D11",
    events: [
      {
        slug: "ev",
        // A realistic, longish title — the Event column wraps, so length should not widen it.
        title: "Bengaluru Monsoon Half Marathon 2027",
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 49_900, quantityTotal: 50, quantitySold: 5 }],
      },
    ],
  });
  const eventId = seeded.eventIds.ev;
  const tierId = (await db().ticketType.findFirstOrThrow({ where: { eventId } })).id;

  /**
   * Realistic row data, not fixture-shaped data. `seedTicket` derives the reference from the tag
   * (`QA1205-…-D11-O1`, 20+ monospace characters) where the product mints `EF-8KQ2M4`, so the
   * orders are written here with references in the product's own shape. A table that only
   * overflows on a reference no real order can carry would be a fixture failure, not a product one.
   */
  const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const productRef = () =>
    `EF-${Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join("")}`;
  const buyers = [
    ["Priya Sharma", "priya.sharma@example.com"],
    ["Arjun Menon", "arjun.menon@example.com"],
    ["Kavya Iyer", "kavya.iyer.runs@example.com"],
    ["Rohan Gupta", "rohan@example.com"],
    ["Ananya Krishnamurthy", "ananya.krishnamurthy@example.com"],
  ] as const;
  for (const [n, [buyerName, buyerEmail]] of buyers.entries()) {
    // PAID and undelivered: the widest state a row has — "Never sent" plus three buttons.
    const order = await db().order.create({
      data: {
        orgId: seeded.orgId,
        eventId,
        reference: productRef(),
        status: "PAID",
        buyerName,
        buyerEmail,
        buyerPhone: "+919800000000",
        subtotalPaise: 49_900,
        totalPaise: 49_900,
        paidAt: new Date(),
        paymentModeSnapshot: "UPI_VPA",
        razorpayPaymentId: `manual_${tag}_${n}`,
      },
      select: { id: true, reference: true },
    });
    await db().ticket.create({
      data: {
        orgId: seeded.orgId,
        eventId,
        orderId: order.id,
        ticketTypeId: tierId,
        token: `${tag}-tok-${n}-${Math.random().toString(36).slice(2)}`,
        code: `${order.reference}-01`,
        attendeeName: buyerName,
        attendeeEmail: buyerEmail,
        status: "ISSUED",
      },
    });
  }
  // And one awaiting verification for over a week, which carries two badges in the Status cell.
  await db().order.create({
    data: {
      orgId: seeded.orgId,
      eventId,
      reference: productRef(),
      status: "PENDING",
      buyerName: "Siddharth Venkataraman",
      buyerEmail: "siddharth.venkataraman@example.com",
      subtotalPaise: 49_900,
      totalPaise: 49_900,
      paymentModeSnapshot: "UPI_VPA",
      upiUtr: "512345678911",
      paymentClaimedAt: new Date(Date.now() - 9 * DAY_MS),
    },
  });

  return seeded.clerkUserId;
}

/**
 * Event, Tickets, Refunded and Placed live inside the Order cell at every width. They used to come
 * back as columns from `xl` (1280px), and this test caught that nine columns need ~1180px (1487px
 * with a nowrap email cell) while the dashboard's `max-w-6xl` content column caps the table's
 * container at ~1102px on any screen. 1536 is here to prove the cap, not a second layout. Each
 * width is its own test so one failing cannot hide another.
 */
for (const width of [1024, 1280, 1536]) {
  test(`D11: the orders table has no horizontal overflow at ${width}x800`, async ({ page }) => {
    const owner = await seedOrdersTable(`${TAG}-d11-${width}`);
    await signIn(page, owner);
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/dashboard/orders");
    const table = page.getByRole("table");
    await expect(table.getByRole("row")).toHaveCount(7, { timeout: 60_000 }); // header + 6

    // Two scroll containers wrap the table: OrderTable's bordered one and the shadcn
    // `table-container` inside it. Neither may need to scroll. Column widths ride along in the
    // message, so a failure says which column is responsible.
    const measured = await table.evaluate((el) => {
      const containers: { label: string; scrollWidth: number; clientWidth: number }[] = [];
      for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === "auto" || overflowX === "scroll") {
          containers.push({
            label: node.getAttribute("data-slot") ?? node.className.slice(0, 40),
            scrollWidth: node.scrollWidth,
            clientWidth: node.clientWidth,
          });
        }
      }
      const columns = Array.from(el.querySelectorAll("thead th"))
        .filter((th) => (th as HTMLElement).offsetParent !== null)
        .map((th) => `${(th.textContent ?? "").trim()}=${Math.round(th.getBoundingClientRect().width)}`);
      return { containers, columns };
    });
    expect(measured.containers.length, "the table sits in a scroll container").toBeGreaterThan(0);
    // Photographed before asserting, so the evidence exists whichever way this goes.
    await evidence(page, `d11-orders-table-${width}`);
    for (const c of measured.containers) {
      expect(
        c.scrollWidth,
        `${width}px: ${c.label} scrollWidth ${c.scrollWidth} > clientWidth ${c.clientWidth} — columns ${measured.columns.join(", ")}`
      ).toBeLessThanOrEqual(c.clientWidth);
    }
  });
}
