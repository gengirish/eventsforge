import {
  expect,
  test,
  request as playwrightRequest,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import {
  db,
  disconnect,
  expectStreamed,
  hasDatabase,
  identity,
  purge,
  seedAdmin,
  seedOrg,
  seedTicket,
} from "./helpers";

/**
 * How an event ends — cancel and delete, and the danger zone on `/dashboard/events/[id]` that
 * finally reaches both. `DELETE /api/events/[id]` shipped with the rest of the event CRUD and
 * had no UI at all; `PATCH { status: "CANCELLED" }` was reachable only from a `curl`, so the
 * whole cancelled branch of the product — including what a ticket holder sees — had never been
 * driven end to end.
 *
 * ── Delete ───────────────────────────────────────────────────────────────────
 *
 * The branch worth the most is the *refusal*. `Event -> Order/Ticket` is ON DELETE CASCADE, so a
 * delete on an event that has sold anything would take paid orders and issued tickets with it —
 * the route counts them and 409s, and the card reads the same counts so the organizer is told
 * before they press rather than after. Both halves are asserted, because they can drift apart:
 * the card could keep offering a button the API will always refuse, or the API could start
 * accepting one the card has already hidden.
 *
 * ── Cancel ───────────────────────────────────────────────────────────────────
 *
 * Cancelling is asserted from **the attendee's side**, not from the dashboard's. What makes it
 * different from an unpublish is that `/t/[token]` computes
 * `valid = status === "ISSUED" && !event.cancelled` — so the QR leaves every holder's wallet
 * page and a cancellation banner takes its place. A dashboard-only assertion would pass over a
 * build that had quietly stopped doing that, which is the only part of it a buyer ever sees.
 *
 * Reopening is asserted for what it must *not* do: it returns the event to DRAFT, never to
 * PUBLISHED, and it clears `cancelledAt` — the column `loadScannerEvents()` buckets on.
 *
 * Everything terminal is asserted against Postgres, not against a toast. A UI that says
 * "deleted" over a row that is still there is precisely the failure this covers.
 */

const TAG = `evlife-${Date.now().toString(36)}`;

let orgId = "";
let ownerId = "";
let scannerId = "";
let outsiderId = "";
let soldEventId = "";
let raceEventId = "";
let raceTierId = "";
let soldTicketToken = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/**
 * The OWNER identity, applied to a *page* rather than through `test.use()`.
 *
 * `test.use({ extraHTTPHeaders })` also lands on the `request` fixture **and on any context
 * built with `request.newContext()`**, which inherits the file's `use` options. The
 * "an anonymous caller is refused" assertion below was therefore made as the owner and got a
 * 200 — a passing-looking authorization test that had deleted the event it was guarding. So the
 * identity is attached to the page that needs it and nowhere else, and every API call states its
 * own caller.
 */
async function signIn(page: Page): Promise<void> {
  await page.setExtraHTTPHeaders(identity(ownerId, `owner@${TAG}.test`));
}

/**
 * Compile the route before an assertion depends on it.
 *
 * `next dev` produces a route on first hit, and until then Next answers with its **own HTML
 * not-found page** — a 404 that would silently satisfy "another org's admin gets 404" without
 * the handler ever having run. Every handler goes through `withApiErrors()`, so a JSON body is
 * proof the route compiled; an HTML body proves only that Next answered. The diagnosis and this
 * shape are `registration-file.spec.ts`'s.
 *
 * Anonymous and against a bogus id: the warm-up must compile and change nothing, and
 * `requireRole()` refuses it at the first statement.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  // A patient per-request timeout rather than a busy retry loop: the first call *blocks* while
  // Turbopack produces the entry, so what this needs is one request willing to wait, not thirty
  // that give up in half a second each. The retries are for the case where it gives up anyway.
  const ctx = await playwrightRequest.newContext({ baseURL, timeout: 60_000 });
  try {
    // The route first, and with a budget that assumes a cold Turbopack cache. The dev server
    // compiles one entry at a time, so warming the pages ahead of this only queues it behind
    // them — which is exactly how this loop ran out of attempts and reported a working route as
    // missing.
    let routed = false;
    for (let attempt = 0; attempt < 4 && !routed; attempt++) {
      const res = await ctx.delete("/api/events/warm-up-not-an-event").catch(() => null);
      routed = (res?.headers()["content-type"] ?? "").includes("application/json");
      if (!routed) await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    if (!routed) throw new Error("[warm-up] DELETE /api/events/[id] never answered as a route");

    // **Only the API route is warmed here.** The pages this file drives are left to compile on
    // their first real hit, covered by the raised per-test timeout below. Warming them from this
    // hook was tried and made things worse, not better: it front-loads several cold Turbopack
    // compiles into one `beforeAll` on a machine that then has to serve the run anyway. The
    // reason the API route is different is not speed — it is that an uncompiled route answers
    // `404` in HTML, which silently satisfies an authorization assertion.
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  // A hook gets the test timeout, not its own, and the default 30s does not cover a cold
  // Turbopack compile plus the seed — on a loaded machine the compile alone can run minutes.
  test.setTimeout(300_000);
  if (!hasDatabase) return;

  await warmRoutes(baseURL!);

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Delete Org ${TAG}`,
    events: [
      {
        slug: "sold",
        title: `Sold Event ${TAG}`,
        status: "PUBLISHED",
        tiers: [{ name: "GA", pricePaise: 50_000, quantityTotal: 100, quantitySold: 1 }],
      },
      {
        slug: "race",
        title: `Race Event ${TAG}`,
        status: "DRAFT",
        tiers: [{ name: "GA", pricePaise: 50_000, quantityTotal: 100 }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  soldEventId = seeded.eventIds.sold;
  raceEventId = seeded.eventIds.race;

  raceTierId = (
    await db().ticketType.findFirstOrThrow({
      where: { eventId: raceEventId },
      select: { id: true },
    })
  ).id;

  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  const soldTierId = (
    await db().ticketType.findFirstOrThrow({
      where: { eventId: soldEventId },
      select: { id: true },
    })
  ).id;

  soldTicketToken = (
    await seedTicket({
      tag: TAG,
      orgId,
      eventId: soldEventId,
      ticketTypeId: soldTierId,
      attendeeName: "Sold Holder",
      suffix: "sold",
      totalPaise: 50_000,
      razorpayPaymentId: "pay_fixture_sold",
    })
  ).token;

  const other = await seedOrg({ tag: `${TAG}-other`, orgName: `Outsider Org ${TAG}` });
  outsiderId = other.clerkUserId;
});

/**
 * Every test here drives a page, and under `next dev` a page is compiled on first hit — the
 * dashboard editor, `/t/[token]` (which rasterizes a QR), and the public event page are each on
 * some test's critical path. `warmRoutes()` pays most of that up front, but the default 30s is
 * still thin enough that a cold cache turns a working navigation into a timeout that reads as a
 * broken page. This is a property of the harness; the assertions themselves are fast.
 */
test.beforeEach(() => {
  test.setTimeout(120_000);
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(`${TAG}-other`);
    await purge(TAG);
  }
  await disconnect();
});

/** A fresh DRAFT event with one tier and nothing sold — i.e. a deletable one. */
async function deletableEvent(slug: string) {
  const startsAt = new Date(Date.now() + 21 * 86_400_000);
  return db().event.create({
    data: {
      orgId,
      slug: `${TAG}-${slug}`,
      title: `Deletable ${slug} ${TAG}`,
      category: "TECH",
      status: "DRAFT",
      startsAt,
      endsAt: new Date(startsAt.getTime() + 8 * 3_600_000),
      timezone: "Asia/Kolkata",
      isOnline: false,
      venueName: "Fixture Hall",
      city: "bengaluru",
      paymentMode: "GATEWAY",
      ticketTypes: {
        create: [{ name: "GA", pricePaise: 0, quantityTotal: 50, maxPerOrder: 10, sortOrder: 0 }],
      },
    },
    select: { id: true },
  });
}

function del(request: APIRequestContext, eventId: string, who = ownerId) {
  return request.delete(`/api/events/${eventId}`, { headers: identity(who) });
}

// ─────────────────────────────────────────────────────────────────────────────
// The card
// ─────────────────────────────────────────────────────────────────────────────

test("the delete card removes an event nothing has been sold on", async ({ page }) => {
  const event = await deletableEvent("ui");

  await signIn(page);
  await page.goto(`/dashboard/events/${event.id}`);

  await page.getByRole("button", { name: /^delete event$/i }).click();

  // The destructive step is behind a dialog naming the event — a misclick on the card itself
  // must not be able to delete anything.
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`Deletable ui ${TAG}`);
  await dialog.getByRole("button", { name: /delete permanently/i }).click();

  await page.waitForURL(/\/dashboard(\?|$)/);

  // Postgres, not the toast. The tier goes with it by cascade.
  expect(await db().event.findUnique({ where: { id: event.id } })).toBeNull();
  expect(await db().ticketType.count({ where: { eventId: event.id } })).toBe(0);
});

test("the dialog's other button keeps the event", async ({ page }) => {
  const event = await deletableEvent("kept");

  await signIn(page);
  await page.goto(`/dashboard/events/${event.id}`);
  await page.getByRole("button", { name: /^delete event$/i }).click();

  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /keep it/i }).click();
  await expect(dialog).toBeHidden();

  expect(await db().event.findUnique({ where: { id: event.id } })).not.toBeNull();
});

test("an event that has sold offers no delete button, and says why", async ({ page }) => {
  await signIn(page);
  await page.goto(`/dashboard/events/${soldEventId}`);

  // Not a disabled button: an organizer who cannot delete needs the reason, and a greyed-out
  // control is not one. The counts come from the page's own load, so they are the same numbers
  // the API would refuse on.
  await expectStreamed(page, /1 order and 1 ticket/i);
  await expect(page.getByRole("button", { name: /^delete event$/i })).toHaveCount(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// Cancel and reopen
//
// These two run in order against the one event that has sold something, because that is the
// only event on which cancelling means anything: a cancellation with no ticket holders is a
// state change nobody can observe.
// ─────────────────────────────────────────────────────────────────────────────

test("cancelling takes the public page down and the entry code off every ticket", async ({
  page,
}) => {
  // The holder's view *before*, so the assertion after it is a change rather than a coincidence.
  await page.goto(`/t/${soldTicketToken}`);
  await expect(page.getByRole("img", { name: /entry code for Sold Holder/i })).toBeVisible();

  await signIn(page);
  await page.goto(`/dashboard/events/${soldEventId}`);
  await page.getByRole("button", { name: /^cancel event$/i }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(`Sold Event ${TAG}`);
  await dialog.getByRole("button", { name: /^cancel the event$/i }).click();
  await expect(dialog).toBeHidden();

  const row = await db().event.findUniqueOrThrow({ where: { id: soldEventId } });
  expect(row.status).toBe("CANCELLED");
  expect(row.cancelledAt).not.toBeNull();

  // Publishing is the one thing a cancelled event must not do, and the header now says why
  // rather than leaving a disabled button unexplained.
  await expect(page.getByText(/cannot be published/i)).toBeVisible();

  // The public page is gone — `loadPublicEvent()` matches PUBLISHED only, so a cancelled slug is
  // indistinguishable from one that never existed.
  const publicPage = await page.goto(`/e/${TAG}-sold`);
  expect(publicPage?.status()).toBe(404);

  // And the part a dashboard assertion cannot see: the holder keeps their page and loses the QR.
  await page.goto(`/t/${soldTicketToken}`);
  // `exact` because the page says it twice on purpose — once as the banner heading and once in
  // the panel where the QR used to be. Matching loosely is a strict-mode violation, and picking
  // `.first()` would quietly stop noticing if the banner disappeared.
  await expect(page.getByText("This event was cancelled", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: /entry code for Sold Holder/i })).toHaveCount(0);

  // Nothing was refunded and nothing was voided by the cancellation itself. Those are separate,
  // per-order actions, and a cancel that quietly did either would be spending money on a click.
  expect(await db().ticket.count({ where: { eventId: soldEventId, status: "ISSUED" } })).toBe(1);
  expect(await db().refund.count({ where: { order: { eventId: soldEventId } } })).toBe(0);
});

test("reopening returns the event to a draft, not to sale", async ({ page }) => {
  await signIn(page);
  await page.goto(`/dashboard/events/${soldEventId}`);
  await page.getByRole("button", { name: /reopen as draft/i }).click();

  await expect(page.getByRole("button", { name: /^cancel event$/i })).toBeVisible();

  const row = await db().event.findUniqueOrThrow({ where: { id: soldEventId } });
  // DRAFT, never straight back to PUBLISHED: publishing has guards (a live ticket type, a
  // collection VPA on the direct rail) and a reopen that skipped them would put an unsellable
  // event back in front of buyers.
  expect(row.status).toBe("DRAFT");
  // `cancelledAt` means "cancelled", not "was cancelled once". `loadScannerEvents()` buckets on
  // it, so a stale value files a live event with the finished ones on /dashboard/scan.
  expect(row.cancelledAt).toBeNull();

  // The holder has their entry code back.
  await page.goto(`/t/${soldTicketToken}`);
  await expect(page.getByRole("img", { name: /entry code for Sold Holder/i })).toBeVisible();

  // Still not public — a draft is not a listing.
  const publicPage = await page.goto(`/e/${TAG}-sold`);
  expect(publicPage?.status()).toBe(404);
});

// ─────────────────────────────────────────────────────────────────────────────
// The route
// ─────────────────────────────────────────────────────────────────────────────

test("the API refuses a delete the page could not have known about", async ({ request }) => {
  // The card renders from counts read when the page was built. A buyer completing a checkout a
  // second later is exactly the case those counts cannot cover, so the route's own count is the
  // guard — seeded here after the fact to reproduce that ordering.
  await seedTicket({
    tag: TAG,
    orgId,
    eventId: raceEventId,
    ticketTypeId: raceTierId,
    attendeeName: "Late Buyer",
    suffix: "race",
    totalPaise: 50_000,
    razorpayPaymentId: "pay_fixture_race",
  });

  const res = await del(request, raceEventId);
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toMatch(/cannot be deleted/i);

  // Refused means nothing moved — the order and its ticket are still there.
  expect(await db().event.findUnique({ where: { id: raceEventId } })).not.toBeNull();
  expect(await db().ticket.count({ where: { eventId: raceEventId } })).toBe(1);
});

test("delete is MANAGER-gated and org-scoped", async ({ request }) => {
  const event = await deletableEvent("authz");

  // The `request` fixture carries no identity of its own (see `signIn` above), so this really
  // is anonymous.
  const anon = await request.delete(`/api/events/${event.id}`);
  expect(anon.status()).toBe(401);
  expect(await anon.json()).toEqual({ success: false, error: "Sign in to continue" });

  // A SCANNER works a door.
  expect((await del(request, event.id, scannerId)).status()).toBe(403);

  // Another org's OWNER outranks a MANAGER everywhere and still gets 404: the read is scoped, so
  // a foreign event does not exist. A 403 would confirm it does.
  expect((await del(request, event.id, outsiderId)).status()).toBe(404);

  // Every refusal above left the row alone.
  expect(await db().event.findUnique({ where: { id: event.id } })).not.toBeNull();

  // And the owner can still delete it, so the assertions above failed for the reason claimed and
  // not because the event was somehow undeletable.
  expect((await del(request, event.id)).status()).toBe(200);
  expect(await db().event.findUnique({ where: { id: event.id } })).toBeNull();
});
