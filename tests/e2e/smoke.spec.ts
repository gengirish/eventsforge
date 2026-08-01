import { expect, test } from "@playwright/test";

// Phase 0 smoke test: the app boots and the public landing page renders with no Clerk
// session, no database, and no Razorpay configuration. Phase 2 onwards adds the real
// specs (published event renders, draft 404s, purchase → scan → duplicate rejected).
test("landing page renders for an unauthenticated visitor", async ({ page }) => {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: /sell tickets/i })
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Bengaluru" })).toBeVisible();
});
