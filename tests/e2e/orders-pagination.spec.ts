import { expect, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * Paging on `/dashboard/orders`, through the browser.
 *
 * The unit tests cover the two halves separately — `pagination.test.ts` the arithmetic,
 * `orders-pagination.test.ts` what Postgres does with `skip`/`take` — and **neither can reach
 * the bug this spec exists for**, because it lives in the URL round trip between a client
 * component and a server one:
 *
 *   - a filter typed on page 7 must reset to page 1, or the organizer searches for a buyer who
 *     is sitting on page 1 and is told no orders match. `setParam()` clones the whole query
 *     string, so the reset is one deliberate `delete("page")` and nothing in-process notices if
 *     it goes;
 *   - changing rows per page must do the same, since page 3 of 50 is not page 3 of 200;
 *   - and the rows on page 2 must actually differ from page 1, which is the one assertion that
 *     proves the `skip` reached the database rather than the browser slicing what it already had.
 *
 * `scanner.spec.ts` is the standing precedent: a truncated-HMAC bug passed every unit test it
 * had and refused every genuine ticket at a real door.
 *
 * Orders are seeded through Prisma. The *precondition* here is "more orders than fit on a page",
 * not "a purchase", and pushing 60 carts through checkout would make a paging assertion fail
 * whenever an unrelated payment input was renamed.
 */

const TAG = `ordpage-${Date.now()}`;
const TOTAL = 60;

let orgId: string;
let eventId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");
test.use({ extraHTTPHeaders: identity(`${TAG}-owner`, `owner@${TAG}.test`) });

test.beforeAll(async () => {
  if (!hasDatabase) return;
  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Paging Org ${TAG}`,
    events: [
      {
        slug: "paging",
        title: `Paging Event ${TAG}`,
        venueName: "Fixture Hall",
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: 500 }],
      },
    ],
  });
  orgId = seeded.orgId;
  eventId = seeded.eventIds.paging;

  const base = new Date("2026-07-01T00:00:00.000Z").getTime();
  await db().order.createMany({
    data: Array.from({ length: TOTAL }, (_, i) => ({
      orgId,
      eventId,
      reference: `${TAG}-${String(i).padStart(3, "0")}`.toUpperCase(),
      status: "PAID" as const,
      buyerName: i === 0 ? `Needle ${TAG}` : `Buyer ${i}`,
      buyerEmail: `buyer${i}@${TAG}.test`,
      subtotalPaise: 0,
      totalPaise: 0,
      // Oldest first, so the "needle" buyer at index 0 sorts to the LAST page under
      // `createdAt desc` — which is what makes the filter-reset test meaningful.
      createdAt: new Date(base + i * 60_000),
    })),
  });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/** The pager's own controls. Scoped to the nav because the dev server injects an "Open Next.js
 *  Dev Tools" button, which an unscoped `name: "Next"` also matches. */
function pager(page: Page) {
  return page.getByRole("navigation", { name: "Orders pagination" });
}

/** The order references visible in the table, in render order. */
async function visibleRefs(page: Page): Promise<string[]> {
  const cells = page.locator("table tbody tr td:first-child");
  await expect(cells.first()).toBeVisible();
  const text = await cells.allInnerTexts();
  return text.map((t) => t.trim().split("\n")[0].trim());
}

test("pages through the list, and page 2 holds different orders than page 1", async ({ page }) => {
  await page.goto("/dashboard/orders?pageSize=50");

  await expect(page.getByRole("status")).toContainText(`Showing 1–50 of ${TOTAL}`);
  const first = await visibleRefs(page);
  expect(first).toHaveLength(50);

  await pager(page).getByRole("button", { name: "Next" }).click();

  await expect(page).toHaveURL(/[?&]page=2\b/);
  await expect(page.getByRole("status")).toContainText(`Showing 51–${TOTAL} of ${TOTAL}`);

  const second = await visibleRefs(page);
  expect(second).toHaveLength(TOTAL - 50);
  // The assertion that proves the `skip` reached Postgres rather than the browser re-slicing
  // rows it already had.
  expect(second.some((ref) => first.includes(ref))).toBe(false);

  // Prev returns to exactly the first page, not to some re-sorted approximation of it.
  await pager(page).getByRole("button", { name: "Prev" }).click();
  await expect(page.getByRole("status")).toContainText(`Showing 1–50 of ${TOTAL}`);
  expect(await visibleRefs(page)).toEqual(first);
});

test("a page is a link — reloading ?page=2 renders the same rows", async ({ page }) => {
  await page.goto("/dashboard/orders?pageSize=50&page=2");
  const direct = await visibleRefs(page);

  await page.reload();
  expect(await visibleRefs(page)).toEqual(direct);
  await expect(page.getByRole("status")).toContainText(`Showing 51–${TOTAL} of ${TOTAL}`);
});

test("searching from page 2 resets to page 1 and finds a buyer who was on the last page", async ({
  page,
}) => {
  await page.goto("/dashboard/orders?pageSize=50&page=2");
  await expect(page.getByRole("status")).toContainText("Showing 51–");

  // `Needle` is the OLDEST order, so under `createdAt desc` it is on the last page — the exact
  // shape of the bug: without the page reset the search runs against page 2 of a one-page
  // result set and reports that no orders match a buyer who plainly exists.
  await page.getByRole("searchbox").fill(`Needle ${TAG}`);

  await expect(page.getByRole("status")).toContainText("1 order matching");
  await expect(page).not.toHaveURL(/[?&]page=2\b/);

  const refs = await visibleRefs(page);
  expect(refs).toHaveLength(1);
  expect(refs[0]).toBe(`${TAG}-000`.toUpperCase());
});

test("changing rows per page resets to page 1 and shows more rows", async ({ page }) => {
  await page.goto("/dashboard/orders?pageSize=50&page=2");
  await expect(page.getByRole("status")).toContainText("Showing 51–");

  await page.getByRole("combobox", { name: "Rows per page" }).click();
  await page.getByRole("option", { name: "100", exact: true }).click();

  // Page 3 of 50 is not page 3 of 200, so the number has to go rather than be carried over.
  await expect(page).not.toHaveURL(/[?&]page=2\b/);
  await expect(page.getByRole("status")).toContainText(`${TOTAL} orders`);
  expect(await visibleRefs(page)).toHaveLength(TOTAL);
});

test("a page past the end shows the last page rather than an empty table", async ({ page }) => {
  await page.goto("/dashboard/orders?pageSize=50&page=999");

  // The stale-bookmark case. An empty table under a "60 orders" heading is the failure.
  await expect(page.getByRole("status")).toContainText(`Showing 51–${TOTAL} of ${TOTAL}`);
  expect(await visibleRefs(page)).toHaveLength(TOTAL - 50);
  await expect(pager(page).getByRole("button", { name: "Next" })).toBeDisabled();
});
