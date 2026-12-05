import { expect, test } from "@playwright/test";

/**
 * The landing page, for a visitor with no session, no ticket and no reason to trust us yet.
 *
 * The 2026-12 redesign removed the city list: the homepage is organizer-first, and a list of
 * cities nobody can browse promised a marketplace that does not exist yet. When `/[city]` ships,
 * this spec is the one to update.
 */

test("the landing page renders for an unauthenticated visitor", async ({ page }) => {
  // Cold Turbopack start plus the first route compile.
  test.setTimeout(120_000);

  await page.goto("/");

  await expect(page.getByRole("heading", { name: /sell tickets/i })).toBeVisible();

  // 2026-12 redesign: the homepage is organizer-first. The city list and its "discovery
  // release" promise are gone until `/[city]` exists; assert they stay gone.
  await expect(page.getByText(/discovery release/i)).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Cities we cover" })).toHaveCount(0);

  /*
   * The organizer entry point. This asserted a single `/publish your event/i` link until
   * 91f30d2 ("sign in and get started, instead of one opaque door") replaced it with an explicit
   * pair — Sign in / Get started in the header, "Create your account" in the body — every one of
   * them routing to `/sign-up`. The spec was not updated, and because CI has not run since
   * 2026-08-06 the stale assertion sat in master unnoticed until the suite was run locally on
   * 2026-08-31.
   *
   * Asserted by destination rather than by label, so a copy change does not break it again while
   * removing the organizer's way in still does. `.first()` because the body renders the CTA twice,
   * above and below the fold.
   */
  // 2026-12 redesign: one label for every organizer CTA, always /sign-up; "Sign in" once, as
  // a header text link. Asserted by destination so a copy change alone does not break it.
  const cta = page.getByRole("link", { name: /create your event, free/i }).first();
  await expect(cta).toBeVisible();
  await expect(cta).toHaveAttribute("href", "/sign-up");
  await expect(page.locator('a[href="/sign-in"]:visible')).toHaveCount(1);
});

test("the landing page never advertises an empty marketplace", async ({ page }) => {
  await page.goto("/");

  // The homepage is aimed at organizers. With nothing on sale it renders no events section, no
  // empty-state sentence and no zero counter — each of those reads as "nobody uses this". When
  // something is on sale the section appears and every card links to an event page.
  await expect(page.getByText("No events are on sale right now")).toHaveCount(0);
  await expect(page.getByText(/\b0\s+on sale now/i)).toHaveCount(0);

  const onSale = page.getByRole("region", { name: "On sale now" });
  if ((await onSale.count()) > 0) {
    await expect(onSale.locator('a[href^="/e/"]').first()).toBeVisible();
  }
});
