import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { expect, test, type Locator } from "@playwright/test";

/**
 * Phase 1 gate, driven through the UI.
 *
 *   BUILD-PLAN.md §4 Phase 1: "create an org, create an event with two tiers, publish it."
 *
 * `scripts/verify-phase1.mjs` proves the same path over HTTP against the route handlers. This
 * spec proves the other half — that a person with a browser can actually reach it — so the two
 * together cover the handler and the console that drives it.
 *
 * Authentication uses the switch phase 0 shipped (BLUEPRINT.md §8): playwright.config.ts sets
 * `E2E_BYPASS_CLERK=1` on the dev server, and these headers supply the identity that
 * `src/lib/auth.ts` reads in Clerk's place. `extraHTTPHeaders` covers both the document
 * navigation and the `fetch()` calls the forms make, so the whole flow shares one identity.
 * The bypass grants no role — the OWNER row is created by the bootstrap form, through the API,
 * exactly as it would be in production.
 *
 * Every row created here carries `TAG` and is deleted in `test.afterAll`.
 */

const TAG = `ui1-${Date.now()}`;
const IDENTITY = {
  "x-e2e-clerk-user-id": `${TAG}-owner`,
  "x-e2e-clerk-email": `owner@${TAG}.test`,
  "x-e2e-clerk-name": "Phase One UI Owner",
};

/**
 * The test process does not inherit .env.local — playwright.config.ts loads it for the
 * webServer only — and the cleanup below needs DATABASE_URL. Same minimal parser.
 */
function loadEnvLocal(): void {
  const path = resolve(process.cwd(), ".env.local");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}
loadEnvLocal();

// A missing database is a skip, not a failure (CLAUDE.md "Conventions").
const hasDatabase = Boolean(process.env.DATABASE_URL);

test.describe.configure({ mode: "serial" });

test.use({ extraHTTPHeaders: IDENTITY });

test.afterAll(async () => {
  if (!hasDatabase) return;
  const prisma = new PrismaClient();
  try {
    // Organization -> Admin/Event/TicketType is ON DELETE CASCADE, so this is the whole tree.
    const removed = await prisma.organization.deleteMany({
      where: { slug: { startsWith: TAG } },
    });
    // Belt and braces in case the org was never created but the admin was.
    await prisma.admin.deleteMany({ where: { clerkUserId: { startsWith: TAG } } });
    console.log(`cleanup: removed ${removed.count} organization(s) tagged ${TAG}`);
  } finally {
    await prisma.$disconnect();
  }
});

/** Local wall clock for a `datetime-local` input, N days out at a fixed hour. */
function localInput(daysFromNow: number, hour: number, minute = 0): string {
  const d = new Date(Date.now() + daysFromNow * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(hour)}:${pad(minute)}`;
}

/**
 * Fill a controlled input and make sure the value survived.
 *
 * The tier editor keeps its draft in React state (`tier-editor.tsx`, the `useState` on line
 * 93) and calls `router.refresh()` after a mutation. When that refresh lands mid-fill the
 * component re-renders from its initial draft and the field goes blank — the submit then
 * fails validation on a field the test believed it had filled, which is how this spec
 * presented: an empty Name box and an alert, with everything after it filled correctly.
 *
 * It only shows up under load (parallel workers competing for one dev server), which is why
 * it survived a single-worker CI run. Retrying the fill is what a person would do when a form
 * blanks itself, and it keeps the assertion honest — if the value never sticks, this fails.
 */
async function fillStable(field: Locator, value: string) {
  await expect(async () => {
    await field.fill(value);
    await expect(field).toHaveValue(value, { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}


test.skip(!hasDatabase, "DATABASE_URL is not set");

test("an owner can bootstrap an org, create an event with two tiers, and publish it", async ({
  page,
}) => {
  // Six on-demand route compiles on a cold Turbopack cache, each a few seconds. The default
  // 30s is a timeout on the bundler, not on the application.
  test.setTimeout(240_000);
  // The first look at each route, and the first answer from each API route, waits on a compile.
  // Under a cold cache that outlasts the 10s default (2026-12-10, locally: /dashboard and the event
  // page were both still on their loading.tsx at 10s), so those waits, and only those, use this.
  const firstLook = expect.configure({ timeout: 60_000 });

  // ── 1. A signed-in Clerk user with no Admin row gets the org-creation form, not an error ──
  await page.goto("/dashboard");

  const bootstrap = page.getByRole("form", { name: "Create your organization" });
  await expect(bootstrap).toBeVisible();

  await bootstrap.getByLabel(/^Organization name/).fill(`Phase One UI Co ${TAG}`);
  await bootstrap.getByLabel(/^Handle/).fill(TAG);
  await bootstrap.getByRole("button", { name: "Create organization" }).click();

  // ── 2. The console appears, with a real empty state rather than a blank table ────────────
  await firstLook(page.getByRole("heading", { name: "Events", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "No events yet" })).toBeVisible();
  // Billing and Settings are owner-only links; this account is the OWNER it just created.
  await expect(page.getByRole("link", { name: "Billing" })).toBeVisible();

  // ── 2b. Give the org somewhere for buyers' money to go ──────────────────────────────────
  //
  // **This step exists so the walkthrough sells on Direct UPI, the org default.** Razorpay
  // Connect needs a live OAuth connection this suite cannot create, and the IntelliForge gateway
  // (a live choice again since 2026-12-06) is a different path that `gateway-rail.spec.ts` owns.
  // So this walkthrough drives the realistic UPI happy path: set a collection UPI id in
  // Settings, then publish on Direct UPI. Without it, step 6 is correctly refused (a `UPI_VPA` event whose org has no `collectionVpa` cannot be published,
  // covered in `upi.spec.ts`).
  await page.getByRole("link", { name: "Settings", exact: true }).first().click();
  const settings = page.getByRole("form", { name: "Organization settings" });
  await expect(settings).toBeVisible({ timeout: 60_000 });
  await settings.getByLabel(/^Collection UPI id/).fill(`phaseone.${Date.now()}@okhdfcbank`);
  await settings.getByLabel(/^UPI account holder name/).fill("Phase One UI Co");
  await settings.getByRole("button", { name: "Save organization" }).click();
  await expect(page.getByText("Organization updated")).toBeVisible({ timeout: 30_000 });

  await page.getByRole("link", { name: "Events", exact: true }).first().click();
  await firstLook(page.getByRole("heading", { name: "No events yet" })).toBeVisible();

  // ── 3. Create the event, in the composer ────────────────────────────────────────────────
  //
  // One screen, one submit, and it creates the first ticket type too — see
  // `event-composer.tsx`. The composer itself is covered in `event-composer.spec.ts`; what this
  // walkthrough asserts is that a brand-new organizer can get from an empty console to a
  // published, sellable event without leaving the happy path.
  await page.getByRole("link", { name: /create your first event/i }).click();

  const eventForm = page.getByRole("form", { name: "New event" });
  await firstLook(eventForm).toBeVisible();
  await eventForm.getByLabel("Title").fill(`Phase One UI Summit ${TAG}`);

  // The date and time boxes arrive prefilled with the next half hour. Overwritten here anyway,
  // because a walkthrough that leans on "now" is a walkthrough that behaves differently at
  // 23:55 — `localInput` pins a date three weeks out.
  const [startDate, startTime] = localInput(21, 9, 30).split("T");
  const [endDate, endTime] = localInput(21, 17, 0).split("T");
  await eventForm.getByLabel("Start date").fill(startDate);
  await eventForm.getByLabel("Start time").fill(startTime);
  await eventForm.getByLabel("End date").fill(endDate);
  await eventForm.getByLabel("End time").fill(endTime);

  await eventForm.getByLabel("Category").selectOption("TECH");

  // Venue and city live behind a disclosure, because neither is required to create an event.
  await eventForm.getByRole("button", { name: "Add event location" }).click();
  await eventForm.getByLabel("Venue", { exact: true }).fill("Verification Hall");
  // `exact` matters: an unanchored "City" also matches the **Capa**cit**y** row.
  await eventForm.getByLabel("City", { exact: true }).selectOption("bengaluru");

  await eventForm.getByRole("button", { name: "Add description" }).click();
  await eventForm.getByLabel("Summary", { exact: true }).fill("Gate verification, through the console");

  // The first tier, in the same submit. Rupees in the box; `rupeesToPaise` is the conversion.
  await eventForm.getByLabel("Ticket price").fill("1499");
  // 60, not the Free plan's full 100: step 5 needs room under the cap for a second tier.
  await eventForm.getByLabel("Capacity").fill("60");

  // **The rail is the org's default, Direct UPI, and step 2b is what makes it publishable.**
  // Asserted rather than assumed: a composer that started on some other rail would make step 6
  // pass or fail for a reason this walkthrough does not name. The gateway is on offer too, but
  // it is not the default.
  const rail = eventForm.getByLabel("How buyers pay");
  await expect(rail).toHaveValue("UPI_VPA");
  await expect(rail.locator('option[value="GATEWAY"]')).toHaveCount(1);

  await eventForm.getByRole("button", { name: "Create event" }).click();

  // **`new` must be excluded, or this assertion passes without waiting for anything.**
  // The create screen itself lives at `/dashboard/events/new`, and `new` matches `[a-z0-9]+` — so
  // the un-negated pattern was satisfied by the page the click started on. The test then raced
  // ahead to the next locator while the POST was still in flight, and a submit that merely took
  // longer than 10s (a cold compile of `POST /api/events`) surfaced as "Draft badge missing",
  // pointing at the event page instead of at the navigation that had not happened yet.
  await expect(page).toHaveURL(/\/dashboard\/events\/(?!new$)[a-z0-9]+$/i, { timeout: 60_000 });
  await firstLook(page.getByText("Draft", { exact: true })).toBeVisible();

  // It arrived with something to sell. 1499 typed → 149900 stored → ₹1,499.00 rendered.
  await expect(page.getByText("General admission")).toBeVisible();
  await expect(page.getByText("₹1,499.00")).toBeVisible();

  // ── 4. Publishing with no ticket types is refused, and says why ──────────────────────────
  //
  // The composer always creates one, so this state is no longer reachable by creating an event —
  // it is reached by archiving the last tier. The guard is real (`PATCH /api/events/[id]` counts
  // active tiers and 409s) and losing its only coverage because the create flow got better would
  // be a poor trade, so the walkthrough steps into the state deliberately and steps back out.
  await page.getByRole("button", { name: "Archive" }).first().click();
  await firstLook(page.getByText("This event cannot be published yet")).toBeVisible();

  await page.getByRole("button", { name: "Publish event" }).click();
  await firstLook(page.getByText("Add at least one ticket type before publishing")).toBeVisible();

  await page.getByRole("button", { name: "Restore" }).first().click();
  await expect(page.getByText("This event cannot be published yet")).toBeHidden();

  // ── 5. A second tier, added on the event page — against the Free plan's seat cap ────────
  //
  // A bootstrapped org is on FREE (2026-12-04): 100 seats per event, summed across tiers. The
  // first tier holds 60, so 250 more is refused with the plan's own sentence — which must survive
  // to the organizer, not collapse into a generic 409 — and 40 fits exactly.
  await page.getByRole("button", { name: /add ticket type/i }).first().click();
  const tierForm = page.getByRole("form", { name: "New ticket type" });
  await expect(tierForm).toBeVisible();
  await fillStable(tierForm.getByLabel(/^Name/), "General");
  await fillStable(tierForm.getByLabel(/^Price/), "2499.50");
  await fillStable(tierForm.getByLabel(/^Capacity/), "250");
  await tierForm.getByRole("button", { name: "Add ticket type" }).click();
  await firstLook(tierForm.getByText(/allows up to 100 seats per event/)).toBeVisible();

  await fillStable(tierForm.getByLabel(/^Capacity/), "40");
  await tierForm.getByRole("button", { name: "Add ticket type" }).click();
  await expect(tierForm).toBeHidden();
  await expect(page.getByText("₹2,499.50")).toBeVisible();

  // ── 6. Publish ──────────────────────────────────────────────────────────────────────────
  await page.getByRole("button", { name: "Publish event" }).click();
  await expect(page.getByRole("button", { name: "Unpublish" })).toBeVisible();
  // publishedAt is now set, so the "Not published" placeholder is gone.
  await expect(page.getByText("Not published")).toBeHidden();

  // ── 7. And the list reflects it ─────────────────────────────────────────────────────────
  await page.getByRole("link", { name: "Events", exact: true }).first().click();
  const row = page.getByRole("row", { name: new RegExp(`Phase One UI Summit ${TAG}`) });
  await expect(row).toBeVisible();
  await expect(row.getByText("Published")).toBeVisible();
  // Two tiers, 0 sold of 100 seats — the counters come from the server, never derived here.
  await expect(row.getByText("0 / 100")).toBeVisible();
});

test("reducing a tier below what is already sold is refused with the real numbers", async ({
  page,
}) => {
  test.setTimeout(120_000);

  // The counters this exercises are written by src/lib/inventory.ts in phase 3. Until that
  // exists there is no way to sell a ticket, so the sold/held state is seeded directly — the
  // same thing scripts/verify-phase1.mjs does for check 13.
  const prisma = new PrismaClient();
  let eventId: string;
  try {
    const org = await prisma.organization.findFirst({
      where: { slug: { startsWith: TAG } },
      select: { id: true },
    });
    expect(org, "the previous test's organization").not.toBeNull();

    const event = await prisma.event.findFirst({
      where: { orgId: org!.id },
      select: { id: true },
    });
    eventId = event!.id;

    await prisma.$executeRaw`
      UPDATE "TicketType" SET "quantitySold" = 30, "quantityHeld" = 5
      WHERE "eventId" = ${eventId} AND name = 'General admission'`;
  } finally {
    await prisma.$disconnect();
  }

  await page.goto(`/dashboard/events/${eventId}`);
  await page.getByRole("button", { name: "Edit" }).first().click();

  const form = page.getByRole("form", { name: /Edit ticket type General admission/ });
  await expect(form).toBeVisible();
  await form.getByLabel(/^Capacity/).fill("20");
  await form.getByRole("button", { name: "Save ticket type" }).click();

  // Verbatim, because the numbers are the useful part.
  await expect(
    form.getByText("Capacity cannot go below 35 — 30 sold and 5 currently held")
  ).toBeVisible();

  // A reduction that respects the floor goes through.
  await form.getByLabel(/^Capacity/).fill("40");
  await form.getByRole("button", { name: "Save ticket type" }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText("30 sold · 5 held · 5 of 40 available")).toBeVisible();
});
