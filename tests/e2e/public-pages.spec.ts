import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * The public funnel: `/e/[slug]` and `/o/[orgSlug]`.
 *
 * smoke.spec.ts covers the landing page and phase 1's dashboard spec covers the console. The
 * gap this closes is the surface an unauthenticated stranger actually sees — the top of the
 * purchase funnel, the SEO surface, and the only pages in the product where an authorization
 * mistake is visible to the entire internet.
 *
 * Three of these assertions are security assertions rather than rendering ones, and they are
 * the reason the file exists:
 *
 *   - a DRAFT event must 404 exactly like a slug that was never used, or an unannounced
 *     launch leaks to anyone willing to guess (`/e/[slug]/page.tsx`, the `loadPublicEvent`
 *     scope);
 *   - a CANCELLED event must do the same;
 *   - `onlineUrl` must not reach the page under any circumstance — it is the joining link,
 *     it is issued with the ticket, and `PublicEvent` deliberately has no such field. That
 *     omission is only load-bearing if something checks it, so this checks the rendered HTML.
 *
 * Fixtures are seeded through Prisma, not the console. Driving six dashboard forms to arrange
 * a public-page precondition would make this file fail whenever an unrelated dashboard input
 * was renamed, and the dashboard already has its own spec.
 */

const TAG = `pub-${Date.now()}`;
const ONLINE_URL = "https://meet.example.com/secret-joining-link-do-not-leak";

let orgSlug: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async () => {
  // A file-level test.skip() marks the tests, but the hook can still be entered — and
  // seedOrg() constructs a PrismaClient, which throws outright with no DATABASE_URL.
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Fixture Presents ${TAG}`,
    about: "We run the fixtures.",
    events: [
      {
        slug: "live",
        title: `Published Summit ${TAG}`,
        summary: "The one a stranger can buy into.",
        venueName: "Fixture Hall",
        tiers: [
          { name: "Early Bird", pricePaise: 149900, quantityTotal: 100 },
          { name: "Community", pricePaise: 0, quantityTotal: 50 },
          // Nothing left: quantitySold exhausts the tier, which is the state that has to read
          // as "Sold out" rather than "0 available".
          { name: "Front Row", pricePaise: 999900, quantityTotal: 10, quantitySold: 10 },
        ],
      },
      {
        slug: "draft",
        title: `Unannounced Launch ${TAG}`,
        status: "DRAFT",
        tiers: [{ name: "GA", pricePaise: 100000, quantityTotal: 20 }],
      },
      {
        slug: "cancelled",
        title: `Called Off ${TAG}`,
        status: "CANCELLED",
        tiers: [{ name: "GA", pricePaise: 100000, quantityTotal: 20 }],
      },
      {
        slug: "online",
        title: `Remote Workshop ${TAG}`,
        isOnline: true,
        onlineUrl: ONLINE_URL,
        tiers: [{ name: "Seat", pricePaise: 50000, quantityTotal: 30 }],
      },
      {
        slug: "past",
        title: `Last Year Conf ${TAG}`,
        startsInDays: -30,
        tiers: [{ name: "GA", pricePaise: 100000, quantityTotal: 40 }],
      },
    ],
  });
  orgSlug = seeded.orgSlug;

  // Payout details, written straight to the row so the allowlist assertion below has
  // something real to catch. Seeded here rather than inside the test: /o/[orgSlug] is an ISR
  // route, and a test that wrote the row and then immediately read the page would be racing
  // its own cache entry.
  await db().organization.update({
    where: { id: seeded.orgId },
    data: {
      payoutAccountName: "Fixture Payouts Pvt Ltd",
      payoutAccountLast4: "4242",
      payoutIfsc: "HDFC0001234",
    },
  });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────
// /e/[slug] — the event page
// ─────────────────────────────────────────────────────────────────────────────

test("a published event renders its details, tiers and organizer link", async ({ page }) => {
  // First hit on a cold Turbopack cache compiles the route.
  test.setTimeout(120_000);

  await page.goto(`/e/${TAG}-live`);

  await expect(
    page.getByRole("heading", { name: `Published Summit ${TAG}`, level: 1 })
  ).toBeVisible();
  await expect(page.getByText("The one a stranger can buy into.")).toBeVisible();

  // The organizer link is the only navigation off this page and feeds /o/[orgSlug].
  const organizer = page.getByRole("link", { name: `Fixture Presents ${TAG}` });
  await expect(organizer).toBeVisible();
  await expect(organizer).toHaveAttribute("href", `/o/${orgSlug}`);

  // Venue, and the timezone the times are printed in — a Bengaluru event shows Bengaluru
  // time to a reader anywhere, so the zone has to be on the page.
  await expect(page.getByText("Fixture Hall")).toBeVisible();
  await expect(page.getByText(/Times shown in .*Asia\/Kolkata/)).toBeVisible();

  const tickets = page.getByRole("complementary");

  // Paise in, rupees out. 149900 → ₹1,499.00, and a zero price is the word "Free" rather
  // than ₹0.00 — the free path is a real path (BLUEPRINT §4: a ₹0 total skips Razorpay).
  // `exact` because the price also appears inside the picker's "₹1,499.00 each · up to 10
  // per order" line — the standalone tier price is the one being asserted here.
  await expect(tickets.getByText("Early Bird", { exact: true })).toBeVisible();
  await expect(tickets.getByText("₹1,499.00", { exact: true })).toBeVisible();
  await expect(tickets.getByText("100 available")).toBeVisible();

  await expect(tickets.getByText("Community", { exact: true })).toBeVisible();
  await expect(tickets.getByText("Free", { exact: true })).toBeVisible();

  // Exhausted, and it must say so rather than reporting zero availability.
  await expect(tickets.getByText("Front Row")).toBeVisible();
  await expect(tickets.getByText("Sold out")).toBeVisible();
});

test("the event page publishes structured data a search engine can read", async ({ page }) => {
  await page.goto(`/e/${TAG}-live`);

  const raw = await page.locator('script[type="application/ld+json"]').first().textContent();
  expect(raw, "the ld+json block").toBeTruthy();

  // Parsing rather than string-matching: the point of jsonLdScript() is that it escapes into
  // *valid* JSON, so a test that only grepped for the title would pass on a broken document.
  const jsonLd = JSON.parse(raw!);
  expect(jsonLd["@type"]).toBe("Event");
  expect(jsonLd.name).toBe(`Published Summit ${TAG}`);
  expect(jsonLd.url).toContain(`/e/${TAG}-live`);
});

test("a draft event is indistinguishable from a slug that was never used", async ({ page }) => {
  const draft = await page.goto(`/e/${TAG}-draft`);
  expect(draft?.status(), "a DRAFT event must 404").toBe(404);

  // The copy must not confirm the slug — "not published yet" would be the leak itself.
  await expect(
    page.getByRole("heading", { name: "We could not find that event" })
  ).toBeVisible();
  await expect(page.getByText(`Unannounced Launch ${TAG}`)).toBeHidden();

  const never = await page.goto(`/e/${TAG}-no-such-event`);
  expect(never?.status()).toBe(404);
  await expect(
    page.getByRole("heading", { name: "We could not find that event" })
  ).toBeVisible();
});

test("a cancelled event 404s rather than showing a dead sale", async ({ page }) => {
  const res = await page.goto(`/e/${TAG}-cancelled`);
  expect(res?.status()).toBe(404);
  await expect(page.getByText(`Called Off ${TAG}`)).toBeHidden();
});

test("an online event never leaks its joining link", async ({ page }) => {
  await page.goto(`/e/${TAG}-online`);

  await expect(
    page.getByRole("heading", { name: `Remote Workshop ${TAG}`, level: 1 })
  ).toBeVisible();
  await expect(page.getByText("Online event")).toBeVisible();
  await expect(page.getByText("The joining link is sent with your ticket.")).toBeVisible();

  // The whole document, not just what is visible: a link hidden in an attribute, a data blob,
  // or the RSC payload is still a leak. `onlineUrl` is absent from the PublicEvent type; this
  // is what makes that omission verifiable rather than merely intended.
  expect(await page.content()).not.toContain(ONLINE_URL);
  expect(await page.content()).not.toContain("secret-joining-link");
});

test("an event that has already ended stops selling and says so", async ({ page }) => {
  await page.goto(`/e/${TAG}-past`);

  await expect(page.getByText("This event has ended", { exact: true })).toBeVisible();
  await expect(
    page.getByText("This event has ended. Tickets are no longer on sale.")
  ).toBeVisible();
  // The picker is replaced outright, not merely disabled.
  await expect(page.getByRole("radio")).toHaveCount(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// /o/[orgSlug] — the organizer profile
// ─────────────────────────────────────────────────────────────────────────────

test("an organizer profile lists published events and hides drafts", async ({ page }) => {
  await page.goto(`/o/${orgSlug}`);

  await expect(
    page.getByRole("heading", { name: `Fixture Presents ${TAG}`, level: 1 })
  ).toBeVisible();
  await expect(page.getByText("We run the fixtures.")).toBeVisible();

  const upcoming = page.getByRole("region", { name: "Upcoming events" });
  await expect(upcoming.getByText(`Published Summit ${TAG}`)).toBeVisible();
  await expect(upcoming.getByText(`Remote Workshop ${TAG}`)).toBeVisible();

  // A profile that listed drafts would be a side channel straight around the event page's
  // own 404 — same leak, different route.
  await expect(page.getByText(`Unannounced Launch ${TAG}`)).toBeHidden();
  await expect(page.getByText(`Called Off ${TAG}`)).toBeHidden();

  // Finished events belong under Past, not mixed into what is on sale.
  const past = page.getByRole("region", { name: "Past events" });
  await expect(past.getByText(`Last Year Conf ${TAG}`)).toBeVisible();
  await expect(upcoming.getByText(`Last Year Conf ${TAG}`)).toBeHidden();
});

test("the profile never exposes the organization's finance block", async ({ page }) => {
  // ORG_SELECT in components/public/data.ts is an allowlist. This is what proves it is one:
  // the row genuinely carries payout details (seeded in beforeAll) and none of them reach
  // the document.
  await page.goto(`/o/${orgSlug}`);
  const html = await page.content();

  expect(html).not.toContain("Fixture Payouts Pvt Ltd");
  expect(html).not.toContain("HDFC0001234");
  expect(html).not.toContain("4242");
});

test("an unknown organizer 404s", async ({ page }) => {
  const res = await page.goto(`/o/${TAG}-nobody`);
  expect(res?.status()).toBe(404);
});
