import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg } from "./helpers";
import { UNLIMITED_CAPACITY } from "@/lib/constants";

/**
 * `/dashboard/events/new` — the composer.
 *
 * Three things are only decidable at this layer, and each is the reason a unit test would not
 * have caught the corresponding failure:
 *
 *   1. **Every control is reachable by its label.** The composer is chromeless — the visible
 *      label is gone from most rows and only an `sr-only` `<Label htmlFor>` stands between this
 *      design and a form nobody can fill in with a screen reader. That is a property of the
 *      rendered tree, and `getByLabel` is the assertion. It is first in the file on purpose.
 *   2. **One submit produces a sellable event.** Three API calls, no transaction, so what has
 *      to be proven is the *result*: an event, a tier, and — when asked — a PUBLISHED status
 *      and a live `/e/{slug}`.
 *   3. **The half-done path lands somewhere useful.** When the event is created and the tier
 *      call fails, the organizer must end up on the event page with the reason, not stranded on
 *      a composer whose next submit would earn a slug 409 and read as "it never worked".
 *
 * Serial, and `--workers=1` locally: every worker shares one dev server whose routes compile on
 * first hit, and two specs racing a cold `POST /api/events` both time out.
 */

const TAG = `composer-${Date.now().toString(36)}`;

let orgId = "";
let ownerId = "";
let scannerId = "";

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/**
 * Warm the three routes one submit walks through, sequentially, until each answers *as a route*.
 *
 * Copied from `registration-file.spec.ts`, which carries the full diagnosis. The short version:
 * under `next dev` a route that has not been produced yet does not 404 as itself — Next serves
 * its own not-found page as `text/html`, and a `Promise.all` warm-up is itself served that page
 * and returns happily. Every handler here is wrapped in `withApiErrors()`, so a JSON body is
 * proof the handler ran while an HTML body proves only that Next answered.
 *
 * This spec needs it more than most: a single click fires `POST /api/events`, then
 * `POST /api/events/[id]/tiers`, then `PATCH /api/events/[id]`, and a cold compile on the second
 * of those surfaces as "the ticket type did not save" — a product failure this file also
 * deliberately provokes on purpose in the last test, so the two would be indistinguishable.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: identity(ownerId),
  });

  async function apiIsRouted(
    label: string,
    send: () => Promise<{ headers(): Record<string, string> }>
  ): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }

  try {
    await ctx.get("/dashboard/events/new").catch(() => null);
    // An empty body is a 400 from the handler — JSON, and therefore proof it compiled and ran.
    await apiIsRouted("POST /api/events", () => ctx.post("/api/events", { data: {} }));
    await apiIsRouted("POST /api/events/[id]/tiers", () =>
      ctx.post("/api/events/warm-up-not-an-event/tiers", { data: {} })
    );
    await apiIsRouted("PATCH /api/events/[id]", () =>
      ctx.patch("/api/events/warm-up-not-an-event", { data: {} })
    );
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Composer Org ${TAG}`,
    // No `collectionVpa` — that is what makes "Publish now" refuse itself on the UPI rail, which
    // is one of the assertions below. The tests that need to publish pick the gateway.
    defaultPaymentMode: "GATEWAY",
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  if (!hasDatabase) return;
  await purge(TAG);
  await disconnect();
});

async function openComposer(page: Page, who = ownerId) {
  // No login step: `E2E_BYPASS_CLERK=1` swaps the middleware for a pass-through and
  // `src/lib/auth.ts` reads identity from these headers. The `Admin` row must still exist, so
  // the bypass grants no role that was not seeded.
  await page.setExtraHTTPHeaders(identity(who));
  await page.goto("/dashboard/events/new");
}

/** The composer's own `<form aria-label>`. */
function composer(page: Page) {
  return page.getByRole("form", { name: "New event" });
}

/**
 * Fill only what a create actually requires. Everything else has a default the screen shows —
 * "Free", "Unlimited", the next half hour — and leaving them alone is the path most organizers
 * take, so it is the path most of these tests take.
 */
async function fillMinimum(page: Page, title: string) {
  const form = composer(page);
  await form.getByLabel("Title").fill(title);
  // The window is prefilled by an effect on mount. Assert that rather than overwriting it: a
  // regression to two empty boxes would otherwise be invisible here.
  await expect(form.getByLabel("Start date")).not.toHaveValue("");
  await expect(form.getByLabel("End time")).not.toHaveValue("");
}

// ─────────────────────────────────────────────────────────────────────────────

test("every control is reachable by its label, visible or not", async ({ page }) => {
  await openComposer(page);
  const form = composer(page);

  // The page's heading is `sr-only` — present for heading navigation, absent from the layout so
  // it does not sit above the title input saying the same thing twice.
  await expect(page.getByRole("heading", { name: "New event", level: 1 })).toBeAttached();

  // Rows with no drawn label at all. Each of these is one deleted `<Label className="sr-only">`
  // away from being an unlabelled box.
  for (const label of ["Title", "Start date", "Start time", "End date", "End time", "Visibility"]) {
    await expect(form.getByLabel(label, { exact: true })).toBeVisible();
  }

  // Rows whose label is drawn. These would survive the mistake above, which is why they are
  // asserted separately rather than folded into one loop that could pass on the wrong half.
  for (const label of ["Category", "Ticket price", "Capacity", "How buyers pay"]) {
    await expect(form.getByLabel(label, { exact: true })).toBeVisible();
  }

  // Behind disclosures: attached but **not visible** until their row is opened. Both halves are
  // asserted, and both catch a different mistake. `toBeAttached` catches a later "just unmount
  // the closed panel" refactor quietly deleting the label; `not.toBeVisible` catches the
  // `hidden` attribute failing to hide anything, which would leave the screen showing every
  // field at once while every other assertion in this file still passed.
  for (const label of ["Venue", "Summary", "Description"]) {
    await expect(form.getByLabel(label, { exact: true })).toBeAttached();
    await expect(form.getByLabel(label, { exact: true })).not.toBeVisible();
  }
  await expect(form.getByRole("button", { name: "Add event location" })).toHaveAttribute(
    "aria-expanded",
    "false"
  );

  await form.getByRole("button", { name: "Add event location" }).click();
  await expect(form.getByLabel("Venue", { exact: true })).toBeVisible();
  await expect(form.getByLabel("Google Maps pin")).toBeVisible();

  await form.getByRole("button", { name: "Add description" }).click();
  await expect(form.getByLabel("Summary", { exact: true })).toBeVisible();
  await expect(form.getByLabel("Description", { exact: true })).toBeVisible();
});

test("the defaults — Free and Unlimited — create a sellable event in one submit", async ({
  page,
}) => {
  await openComposer(page);
  const title = `Composer Defaults ${TAG}`;
  await fillMinimum(page, title);

  // Untouched. Their placeholders are the defaults, which is the whole design of those two rows.
  await expect(composer(page).getByLabel("Ticket price")).toHaveValue("");
  await expect(composer(page).getByLabel("Capacity")).toHaveValue("");

  await composer(page).getByRole("button", { name: "Create event" }).click();

  // `new` must be excluded or this passes without waiting: it matches `[a-z0-9]+` and is the
  // page the click started on. That trap is recorded in `dashboard.spec.ts` and is just as live
  // here, where the navigation happens after *three* round trips rather than one.
  await expect(page).toHaveURL(/\/dashboard\/events\/(?!new$)[a-z0-9]+$/i, { timeout: 60_000 });

  // The dead end this whole screen exists to remove: a freshly created event used to land here
  // with no tier and a red panel. It must not any more.
  await expect(page.getByText("This event cannot be published yet")).toHaveCount(0);
  await expect(page.getByText("General admission")).toBeVisible();
  await expect(page.getByText("Draft", { exact: true })).toBeVisible();

  // Free, and unlimited — as a word on screen, never as 1,000,000.
  await expect(page.getByText("₹0.00")).toBeVisible();
  await expect(page.getByText(/unlimited capacity/i)).toBeVisible();
  await expect(page.getByText("1,000,000")).toHaveCount(0);

  // What actually reached Postgres, which is the half the screen cannot vouch for.
  const event = await db().event.findFirst({
    where: { orgId, title },
    include: { ticketTypes: true },
  });
  expect(event?.status).toBe("DRAFT");
  expect(event?.ticketTypes).toHaveLength(1);
  expect(event?.ticketTypes[0].pricePaise).toBe(0);
  expect(event?.ticketTypes[0].quantityTotal).toBe(UNLIMITED_CAPACITY);
  // Derived from the title server-side; the composer only previews it.
  expect(event?.slug).toBe(`composer-defaults-${TAG}`);
});

test("a price and a capacity are carried into the tier in the same submit", async ({ page }) => {
  await openComposer(page);
  const title = `Composer Priced ${TAG}`;
  await fillMinimum(page, title);

  const form = composer(page);
  await form.getByLabel("Ticket price").fill("1499.50");
  await form.getByLabel("Capacity").fill("250");
  await form.getByLabel("Category").selectOption("TECH");

  await form.getByRole("button", { name: "Create event" }).click();
  await expect(page).toHaveURL(/\/dashboard\/events\/(?!new$)[a-z0-9]+$/i, { timeout: 60_000 });

  // Rupees in, paise out, rendered back as rupees — `rupeesToPaise` is the only conversion.
  await expect(page.getByText("₹1,499.50")).toBeVisible();

  const event = await db().event.findFirst({
    where: { orgId, title },
    include: { ticketTypes: true },
  });
  expect(event?.category).toBe("TECH");
  expect(event?.ticketTypes[0].pricePaise).toBe(149_950);
  expect(event?.ticketTypes[0].quantityTotal).toBe(250);
});

test("Publish now publishes, and the public page is live immediately", async ({ page }) => {
  await openComposer(page);
  const title = `Composer Published ${TAG}`;
  await fillMinimum(page, title);

  const form = composer(page);
  await form.getByLabel("Capacity").fill("40");
  // The gateway, because this org has no `collectionVpa` — the refusal that causes is the next
  // test, and it must not silently be what this one is exercising.
  await form.getByLabel("How buyers pay").selectOption("GATEWAY");
  await form.getByLabel("Visibility").selectOption("PUBLISHED");

  await form.getByRole("button", { name: "Create and publish event" }).click();
  await expect(page).toHaveURL(/\/dashboard\/events\/(?!new$)[a-z0-9]+$/i, { timeout: 60_000 });

  // Not `getByText("Published")` — the status card also has a `<dt>Published</dt>` label for the
  // timestamp, so the bare text matches two nodes and the assertion dies on strict mode rather
  // than on anything real. The toggle offering to *un*publish is the unambiguous read.
  await expect(page.getByRole("button", { name: "Unpublish" })).toBeVisible();

  const event = await db().event.findFirst({ where: { orgId, title } });
  expect(event?.status).toBe("PUBLISHED");
  expect(event?.publishedAt).not.toBeNull();

  // A published event with a tier is one an attendee can actually reach. Anything less than a
  // 200 here means the three calls left the row in a state the public loader will not serve.
  const publicPage = await page.goto(`/e/${event!.slug}`);
  expect(publicPage?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
});

test("Publish now refuses itself on the UPI rail with no collection VPA, and says why", async ({
  page,
}) => {
  await openComposer(page);
  await fillMinimum(page, `Composer Upi ${TAG}`);

  const form = composer(page);
  await form.getByLabel("How buyers pay").selectOption("UPI_VPA");

  // Pre-empted in the UI rather than earned as a 409 on the third call. The cross-table
  // invariant (`Event.paymentMode` here, `Organization.collectionVpa` there) is enforced in
  // `PATCH /api/events/[id]` and Postgres cannot express it, so this is the only layer where
  // the *avoidance* of that refusal is observable at all.
  await expect(form.getByRole("option", { name: "Publish now" })).toBeDisabled();
  await expect(form.getByText(/collection UPI id in Settings/i)).toBeVisible();

  // And the button does not offer to do it either.
  await expect(form.getByRole("button", { name: "Create event" })).toBeVisible();
  await expect(form.getByRole("button", { name: "Create and publish event" })).toHaveCount(0);

  // Switching back to the gateway lifts it — proof the block is about the rail and not a
  // permanently dead option.
  await form.getByLabel("How buyers pay").selectOption("GATEWAY");
  await expect(form.getByRole("option", { name: "Publish now" })).toBeEnabled();
});

test("a failed tier call lands on the event page with the reason, never stranded", async ({
  page,
}) => {
  await openComposer(page);
  const title = `Composer Halfdone ${TAG}`;
  await fillMinimum(page, title);

  // Fail the *second* call only. This is the state the whole three-call design has to answer
  // for: the event exists, so staying put would invite a resubmit that earns a slug 409 and
  // reads to the organizer as "it never worked" when in fact half of it did.
  await page.route("**/api/events/*/tiers", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, error: "Injected tier failure" }),
    })
  );

  await composer(page).getByRole("button", { name: "Create event" }).click();

  await expect(page).toHaveURL(/\/dashboard\/events\/(?!new$)[a-z0-9]+$/i, { timeout: 60_000 });
  await expect(page.getByText(/Injected tier failure/)).toBeVisible();

  // Landed exactly where the fix is: the tier editor and the publish toggle are both on this
  // page, and the panel names the missing piece rather than leaving it to be discovered.
  await expect(page.getByText("This event cannot be published yet")).toBeVisible();
  await expect(page.getByRole("button", { name: /add ticket type/i }).first()).toBeVisible();

  const event = await db().event.findFirst({
    where: { orgId, title },
    include: { ticketTypes: true },
  });
  expect(event?.status).toBe("DRAFT");
  expect(event?.ticketTypes).toHaveLength(0);
});

test("a SCANNER cannot reach the composer at all", async ({ page }) => {
  await openComposer(page, scannerId);

  // The role floor is `MANAGER`, checked in the page rather than in middleware — middleware
  // decides only whether a request needs a signed-in user.
  await expect(composer(page)).toHaveCount(0);
  await expect(page.getByText(/Only managers and owners can create events/i)).toBeVisible();
});
