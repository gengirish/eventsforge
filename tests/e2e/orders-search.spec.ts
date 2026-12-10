import { expect, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg } from "./helpers";
import { DEFAULT_ORDER_PAGE_SIZE } from "@/lib/validations";

/**
 * `/dashboard/orders` — search, filters, scope and the verification queue.
 *
 * **Paging belongs to `orders-pagination.spec.ts`**, which drives the pager itself. This file is
 * about which rows come back, and it overlaps that one in exactly one place on purpose: the
 * premise that an order absent from the page on screen is still reachable by search.
 *
 * That premise is the whole point. The page's own header claims *filtering happens in Postgres,
 * not in the browser*, and a client-side filter over the fetched page passes every test written
 * against a fixture of five orders before confidently reporting "no results" for the buyer on
 * page 2 — an organizer taking that answer at face value tells a paying customer their order does
 * not exist. So the fixture here is deliberately larger than one page, and the search assertions
 * reach for a row the browser never received.
 *
 * The role floor, the tenant scope, the "narrows nothing" posture toward junk query params, and
 * the awaiting-payment banner are here for the same reason: each is a property of the rendered
 * page rather than of a function, and this is the only layer that renders one.
 */

const TAG = `orders-${Date.now().toString(36)}`;

/**
 * Comfortably more than one page, because that is what makes the search assertions mean
 * anything: the oldest order has to be genuinely off-screen before "search finds it anyway" is a
 * claim rather than a coincidence. Small enough that seeding is one statement.
 *
 * **Read from the constant, not written as a number.** This was `50` when the default was 50, and
 * a later commit moved the default to 20 — the count line then read "Showing 1–20 of 69" against
 * an expectation of "1–50" and this file failed for a reason that had nothing to do with search.
 * The seeded total below only has to stay comfortably above whatever the default is.
 */
const PAGE_SIZE = DEFAULT_ORDER_PAGE_SIZE;
const BULK = 62;

let orgId = "";
let ownerId = "";
let scannerId = "";
let mainEventId = "";
let otherEventId = "";

/** References that individual assertions reach for, captured at seed time. */
const REF = {
  /** The very oldest order — last row of page 2. A browser-side search never sees it. */
  oldest: `${TAG}-OLDEST`.toUpperCase(),
  pending: `${TAG}-PENDING`.toUpperCase(),
  bothStates: `${TAG}-BOTH`.toUpperCase(),
  delivered: `${TAG}-SENT`.toUpperCase(),
  neverSent: `${TAG}-NEVER`.toUpperCase(),
  otherEvent: `${TAG}-OTHEREV`.toUpperCase(),
  foreign: `${TAG}-FOREIGN`.toUpperCase(),
  claimedOld: `${TAG}-CLAIM1`.toUpperCase(),
  claimedNew: `${TAG}-CLAIM2`.toUpperCase(),
};

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/** Every order this file writes, so `total` is a number the assertions can predict exactly. */
let TOTAL = 0;

test.beforeAll(async () => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Orders Org ${TAG}`,
    collectionVpa: "orders.fixture@okhdfcbank",
    events: [
      {
        slug: "main",
        title: `Main Event ${TAG}`,
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 20_000, quantityTotal: 500 }],
      },
      {
        slug: "side",
        title: `Side Event ${TAG}`,
        tiers: [{ name: "GA", pricePaise: 20_000, quantityTotal: 100 }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  mainEventId = seeded.eventIds.main;
  otherEventId = seeded.eventIds.side;
  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  const base = Date.now() - BULK * 60_000;
  const row = (i: number, over: Record<string, unknown>) => ({
    orgId,
    eventId: mainEventId,
    reference: `${TAG}-B${String(i).padStart(3, "0")}`.toUpperCase(),
    status: "PAID" as const,
    buyerName: `Bulk Buyer ${i}`,
    buyerEmail: `bulk-${i}@${TAG}.test`,
    subtotalPaise: 20_000,
    totalPaise: 20_000,
    paidAt: new Date(base + i * 60_000),
    createdAt: new Date(base + i * 60_000),
    deliveredAt: new Date(base + i * 60_000),
    ...over,
  });

  // The bulk. `createdAt` ascends with `i`, so `i = 1` is the oldest and lands at the very bottom
  // of the last page — which is exactly the row a client-side filter can never find.
  const bulk = Array.from({ length: BULK }, (_, n) => row(n + 1, {}));
  bulk[0].reference = REF.oldest;
  bulk[0].buyerName = "Zubin Oldest";
  bulk[0].buyerEmail = `zubin@${TAG}.test`;
  await db().order.createMany({ data: bulk });

  const now = Date.now();
  await db().order.createMany({
    data: [
      // Unpaid, and therefore never eligible for a delivery filter: it has no tickets, so it has
      // no ticket email.
      row(1000, {
        reference: REF.pending,
        status: "PENDING",
        paidAt: null,
        deliveredAt: null,
        createdAt: new Date(now - 9_000),
      }),
      // Delivered *and* failed. The table shows "failed", so the filter must agree with it.
      row(1001, {
        reference: REF.bothStates,
        deliveryError: "SMTP 550",
        createdAt: new Date(now - 8_000),
      }),
      row(1002, { reference: REF.delivered, createdAt: new Date(now - 7_000) }),
      // Paid, no ticket email ever attempted.
      row(1003, {
        reference: REF.neverSent,
        deliveredAt: null,
        createdAt: new Date(now - 6_000),
      }),
      row(1004, {
        reference: REF.otherEvent,
        eventId: otherEventId,
        createdAt: new Date(now - 5_000),
      }),
      // Two UPI claims waiting on a human, claimed in this order. The queue is worked
      // oldest-claim-first, not newest-order-first.
      row(1005, {
        reference: REF.claimedOld,
        status: "PENDING",
        paidAt: null,
        deliveredAt: null,
        paymentModeSnapshot: "UPI_VPA",
        upiUtr: "700000000001",
        paymentClaimedAt: new Date(now - 600_000),
        createdAt: new Date(now - 4_000),
      }),
      row(1006, {
        reference: REF.claimedNew,
        status: "PENDING",
        paidAt: null,
        deliveredAt: null,
        paymentModeSnapshot: "UPI_VPA",
        upiUtr: "700000000002",
        paymentClaimedAt: new Date(now - 60_000),
        createdAt: new Date(now - 3_000),
      }),
    ],
  });

  TOTAL = await db().order.count({ where: { orgId } });

  // A different tenant entirely, whose order must never appear on this org's screen — including
  // when its reference is typed into the search box verbatim.
  const foreign = await seedOrg({
    tag: `${TAG}-other`,
    orgName: `Foreign Org ${TAG}`,
    events: [{ slug: "ev", title: `Foreign Event ${TAG}`, tiers: [] }],
  });
  await db().order.create({
    data: {
      orgId: foreign.orgId,
      eventId: foreign.eventIds.ev,
      reference: REF.foreign,
      status: "PAID",
      buyerName: "Zubin Oldest",
      buyerEmail: `zubin@${TAG}.test`,
      subtotalPaise: 20_000,
      totalPaise: 20_000,
      paidAt: new Date(),
    },
  });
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

/**
 * Open the orders screen as an admin.
 *
 * `E2E_BYPASS_CLERK` reads identity from request headers, and a page navigation has to carry
 * them the same way an API call does — hence `setExtraHTTPHeaders` rather than a login step.
 */
async function openOrders(page: Page, query = "", who = ownerId): Promise<void> {
  await page.setExtraHTTPHeaders(identity(who));
  await page.goto(`/dashboard/orders${query}`);
  await expect(page.getByRole("heading", { name: "Orders", exact: true })).toBeVisible({
    timeout: 60_000,
  });
}

/**
 * The same navigation for a caller who is *not* expected to get the list.
 *
 * Deliberately not a flag on `openOrders`: that helper's wait for the "Orders" heading is what
 * makes every other test in this file fail loudly instead of asserting against a half-rendered
 * page, and a caller below the role floor never sees that heading at all — the page returns the
 * no-access panel in its place.
 */
async function openOrdersAs(page: Page, who: string): Promise<void> {
  await page.setExtraHTTPHeaders(identity(who));
  await page.goto("/dashboard/orders");
}

/**
 * The count line the page renders above the table.
 *
 * Anchored at both ends, because the awaiting-payment banner also begins with a number followed
 * by the word "orders" — an unanchored pattern matches both and Playwright's strict mode fails on
 * the ambiguity rather than silently picking one. Two sentence forms exist: the paged one and,
 * when everything fits on a page, a bare count.
 */
function countLine(page: Page) {
  return page.getByText(
    /^(Showing \d+–\d+ of \d+ (matching )?orders\.|\d+ orders?( matching)?\.)$/
  );
}

/** References visible in the rendered table, in document order. */
async function referencesOn(page: Page): Promise<string[]> {
  // Scoped to <main>: right after a navigation the streamed table briefly exists twice, a hidden
  // staging copy outside <main> and the revealed one inside (see expectStreamed in helpers.ts).
  const text = await page.getByRole("main").locator("table").innerText();
  return text
    .split(/\s+/)
    .filter((word) => word.startsWith(TAG.toUpperCase()));
}

// ─────────────────────────────────────────────────────────────────────────────
// Search — the assertion the whole file exists for
// ─────────────────────────────────────────────────────────────────────────────

test("search reaches an order that is not on the page being viewed", async ({ page }) => {
  test.setTimeout(120_000);

  // First, establish the premise: the oldest order is genuinely absent from page 1.
  await openOrders(page);
  expect(await referencesOn(page)).not.toContain(REF.oldest);

  // **This is the test.** Searching from page 1 finds it anyway, because the search is a
  // `WHERE` clause and not a filter over the fifty rows the browser happens to hold. A
  // client-side implementation passes every other assertion in this file and fails this one.
  await openOrders(page, `?q=${REF.oldest}`);
  await expect(countLine(page)).toHaveText("1 order matching.");
  expect(await referencesOn(page)).toEqual([REF.oldest]);

  // The same row by buyer name and by email — three columns, one OR, all case-insensitive.
  for (const term of ["zubin oldest", `ZUBIN@${TAG}.TEST`]) {
    await openOrders(page, `?q=${encodeURIComponent(term)}`);
    expect(await referencesOn(page), term).toContain(REF.oldest);
  }
});

test("a search that matches nothing says so, and offers a way back", async ({ page }) => {
  await openOrders(page, "?q=no-such-buyer-anywhere");

  // The *filtered* empty state, not the "no orders yet" one — an organizer who has 62 orders and
  // is told they have none will conclude the system lost them.
  await expect(page.getByText("No orders match those filters")).toBeVisible();
  await expect(page.getByText("No orders yet")).toHaveCount(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Filters
// ─────────────────────────────────────────────────────────────────────────────

test("a delivery filter implies PAID, and a failed send outranks a successful one", async ({
  page,
}) => {
  test.setTimeout(120_000);

  await openOrders(page, "?delivery=NEVER");
  let refs = await referencesOn(page);
  expect(refs).toContain(REF.neverSent);
  // An unpaid order has no tickets and therefore no ticket email. Letting PENDING rows surface
  // under "Never sent" would bury the real delivery failures under rows that were never supposed
  // to have been sent anything — which is the only thing this view is for.
  expect(refs).not.toContain(REF.pending);
  expect(refs).not.toContain(REF.claimedOld);

  // An order carrying both a `deliveredAt` and a `deliveryError` renders as failed, so it has to
  // be reachable as failed. Appearing under "Sent" instead would send the organizer chasing
  // "she never got it" to an inbox the mail never reached.
  await openOrders(page, "?delivery=FAILED");
  refs = await referencesOn(page);
  expect(refs).toContain(REF.bothStates);

  await openOrders(page, "?delivery=DELIVERED");
  refs = await referencesOn(page);
  expect(refs).toContain(REF.delivered);
  expect(refs).not.toContain(REF.bothStates);
});

test("status and event narrow the list, and a junk value narrows nothing", async ({ page }) => {
  // Six full dashboard renders, each one a server round trip against a 69-row org. Comfortably
  // inside the default 30s alone and not inside it together, which is a measurement artifact
  // rather than a defect — and exactly the kind of flake that gets a real failure dismissed.
  test.setTimeout(150_000);

  await openOrders(page, "?status=PENDING");
  const pending = await referencesOn(page);
  expect(pending).toContain(REF.pending);
  expect(pending).not.toContain(REF.delivered);

  await openOrders(page, `?eventId=${otherEventId}`);
  expect(await referencesOn(page)).toEqual([REF.otherEvent]);

  // An ops screen showing a validation error instead of the orders is worse than one ignoring a
  // typo left in the address bar — `orderListQuerySchema` uses `.catch()` per field for exactly
  // this, and the observable consequence is that the unfiltered total comes back.
  //
  // `?pageSize=100000` is in the list for a second reason on top of that: the value becomes a
  // Prisma `take`, so an out-of-range one must fall back rather than turn an ops screen into a
  // full table dump.
  for (const junk of ["?status=BANANA", "?delivery=MAYBE", "?page=abc", "?pageSize=100000"]) {
    await openOrders(page, junk);
    await expect(countLine(page), junk).toHaveText(`Showing 1–${PAGE_SIZE} of ${TOTAL} orders.`);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Money waiting on a human
// ─────────────────────────────────────────────────────────────────────────────

test("claimed UPI payments are surfaced as a banner and worked oldest-claim-first", async ({
  page,
}) => {
  await openOrders(page);

  // Visible regardless of any filter — money waiting on a human is the one thing this page must
  // not let an organizer scroll past.
  const banner = page.getByRole("link", { name: /awaiting payment verification/i });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("2");

  await openOrders(page, "?payment=awaiting");
  // Oldest claim first: the organizer works the backlog in the order the buyers have been
  // waiting, not in the order the carts happened to be opened. `claimedOld` was claimed ten
  // minutes ago and `claimedNew` one minute ago, while `claimedOld`'s order is the *older* row —
  // so newest-first ordering would put them the other way round.
  expect(await referencesOn(page)).toEqual([REF.claimedOld, REF.claimedNew]);
});

// ─────────────────────────────────────────────────────────────────────────────
// Who sees it, and whose orders
// ─────────────────────────────────────────────────────────────────────────────

test("another tenant's order is invisible even when its reference is typed in", async ({
  page,
}) => {
  await openOrders(page, `?q=${REF.foreign}`);
  await expect(page.getByText("No orders match those filters")).toBeVisible();

  // The foreign order deliberately shares this org's buyer name and email, so a scope that leaked
  // through the free-text OR would surface it here rather than only through its reference.
  await openOrders(page, `?q=${encodeURIComponent("zubin oldest")}`);
  expect(await referencesOn(page)).not.toContain(REF.foreign);
});

test("a SCANNER is told they cannot see orders rather than shown an empty list", async ({
  page,
}) => {
  await openOrdersAs(page, scannerId);

  // An empty table would read as "this organization has made no sales", which is both false and
  // the kind of thing someone acts on.
  await expect(page.getByText(/do not have access to this page/i)).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("table")).toHaveCount(0);
  // And the panel names the role, so the person reading it knows what to ask for rather than
  // filing "the orders page is broken".
  await expect(page.getByRole("strong").filter({ hasText: "Scanner" })).toBeVisible();
});
