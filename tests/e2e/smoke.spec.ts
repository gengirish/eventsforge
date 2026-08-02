import { expect, test } from "@playwright/test";

/**
 * The landing page, for a visitor with no session, no ticket and no reason to trust us yet.
 *
 * Previously this asserted `getByRole("link", { name: "Bengaluru" })`, which could never have
 * passed: `src/app/page.tsx` renders the city list as plain `<li>` chips, with a note that
 * browsing by city arrives with the discovery release. The workflow only ever triggered on a
 * branch that does not exist, so nothing ran to say so. Asserting the page as it is — text,
 * not a link — is also what makes this fail honestly on the day `/[city]` ships and the chips
 * become links.
 */

test("the landing page renders for an unauthenticated visitor", async ({ page }) => {
  // Cold Turbopack start plus the first route compile.
  test.setTimeout(120_000);

  await page.goto("/");

  await expect(page.getByRole("heading", { name: /sell tickets/i })).toBeVisible();

  // Cities are advertised but not yet browsable. Both halves are asserted so that shipping
  // discovery has to update this test rather than silently satisfying it.
  const cities = page.getByRole("region", { name: "Cities we cover" });
  await expect(cities.getByText("Bengaluru")).toBeVisible();
  await expect(cities.getByRole("link", { name: "Bengaluru" })).toHaveCount(0);

  // The organizer entry point is the one live call to action on the page.
  await expect(page.getByRole("link", { name: /publish your event/i })).toBeVisible();
});

test("the landing page states its empty case rather than rendering a blank grid", async ({
  page,
}) => {
  await page.goto("/");

  const upcoming = page.getByRole("region", { name: "Upcoming events" });
  await expect(upcoming).toBeVisible();

  // Either there are events on sale or there is a sentence explaining that there are not.
  // A section that renders neither is the failure this catches — and it is the state a fresh
  // database is actually in, so it has to be a designed state rather than an accident.
  const cards = upcoming.getByRole("link");
  const emptyState = upcoming.getByText("No events are on sale right now. Check back shortly.");

  if ((await cards.count()) === 0) {
    await expect(emptyState).toBeVisible();
  } else {
    await expect(emptyState).toBeHidden();
  }
});
