import { expect, test } from "@playwright/test";

import {
  HELP_ARTICLES,
  HELP_SECTIONS,
  articlesInSection,
  getHelpSection,
  helpHref,
  helpSectionHref,
} from "@/lib/help/registry";

/**
 * The help centre, end to end.
 *
 * Modelled on `smoke.spec.ts` — the only other spec for a static, database-free, unauthenticated
 * page. Nothing under `/help` touches Prisma and every page is statically prerendered, so this
 * file needs no fixtures, no `hasDatabase` skip and no purge, and it runs in CI's **bare** job
 * with every integration unset.
 *
 * Assertions read the registry directly rather than hardcoding titles, so the spec cannot drift
 * from the content it is checking.
 */

const ORGANIZERS = getHelpSection("organizers")!;
const SAMPLE = HELP_ARTICLES.find((a) => a.id === "organizers/verifying-a-upi-payment")!;

test.describe("the help centre", () => {
  test("the hub renders for a visitor with no session", async ({ page }) => {
    // Cold Turbopack start plus the first route compile, same as smoke.spec.ts.
    test.setTimeout(120_000);

    await page.goto("/help");
    await expect(page.getByRole("heading", { level: 1, name: "Help centre" })).toBeVisible();

    // Scoped to `main`: the footer carries the same three links on every page, so an unscoped
    // locator matches twice. That the footer duplicates them is the point of the footer.
    const hub = page.getByRole("main");
    for (const section of HELP_SECTIONS) {
      await expect(hub.getByRole("link", { name: new RegExp(section.label) })).toBeVisible();
    }
  });

  test("a section index lists exactly its own articles", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(helpSectionHref("organizers"));

    await expect(page.getByRole("heading", { level: 1, name: ORGANIZERS.label })).toBeVisible();

    // The sidebar is named per section so the landmark list is meaningful.
    const sidebar = page.getByRole("navigation", { name: ORGANIZERS.navLabel });
    await expect(sidebar.getByRole("link")).toHaveCount(articlesInSection("organizers").length);
  });

  test("an article carries one h1, a breadcrumb, and prev/next", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto(helpHref(SAMPLE.id));

    // Exactly one — the <h1> comes from the registry, and a body that declared its own would
    // produce two. The unit test guards the body; this guards what actually renders.
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1, name: SAMPLE.title })).toBeVisible();

    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toBeVisible();

    const articleNav = page.getByRole("navigation", { name: "Article" });
    await expect(articleNav.getByText("Previous")).toBeVisible();
    await expect(articleNav.getByText("Next")).toBeVisible();

    // Current-page state is carried by aria-current, not by colour alone.
    const sidebar = page.getByRole("navigation", { name: ORGANIZERS.navLabel });
    await expect(sidebar.getByRole("link", { name: SAMPLE.title })).toHaveAttribute(
      "aria-current",
      "page"
    );
  });

  test("the sidebar collapses to a disclosure on a phone", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 375, height: 720 });
    await page.goto(helpHref(SAMPLE.id));

    /*
     * Nothing is exposed at first, and that is correct on both counts: the desktop <nav> is
     * `display:none` under `lg`, and the mobile one sits inside a *closed* <details>, which
     * keeps its contents out of the accessibility tree. A closed disclosure that still offered
     * fourteen links to a screen reader would be the bug.
     */
    const sidebar = page.getByRole("navigation", { name: ORGANIZERS.navLabel });
    await expect(sidebar).toHaveCount(0);

    // Closed, the summary still says where you are — which is how it spends most of its life.
    const summary = page.locator("summary").first();
    await expect(summary).toBeVisible();
    await expect(summary).toContainText(SAMPLE.title);

    await summary.click();
    await expect(sidebar).toHaveCount(1);
    await expect(sidebar.getByRole("link")).toHaveCount(
      articlesInSection("organizers").length
    );
  });

  test("the skip link reaches the content", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/help");

    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to content" });
    await expect(skip).toBeFocused();
    await skip.press("Enter");
    await expect(page.locator("#main")).toBeVisible();
  });

  test("every internal help link on the hub resolves", async ({ page, request }) => {
    test.setTimeout(120_000);
    await page.goto("/help");

    // Catches a broken link built by a component rather than written in prose — which the
    // unit test's regex over the .mdx bodies cannot see.
    const links = page.locator('a[href^="/help"]');
    // `evaluateAll` does not auto-wait, and the dev server compiles this route on first hit.
    await links.first().waitFor();

    const hrefs = await links.evaluateAll((els) =>
      Array.from(new Set(els.map((a) => a.getAttribute("href")!)))
    );
    expect(hrefs.length).toBeGreaterThan(0);

    for (const href of hrefs) {
      const res = await request.get(href);
      expect(res.status(), `${href} returned ${res.status()}`).toBe(200);
    }
  });

  test("a help page that does not exist 404s", async ({ request }) => {
    const res = await request.get("/help/organizers/not-a-real-article");
    expect(res.status()).toBe(404);
  });
});

test.describe("discovery", () => {
  test("robots.txt disallows the bearer-token surfaces and names the sitemap", async ({
    request,
  }) => {
    test.setTimeout(120_000);
    const body = await (await request.get("/robots.txt")).text();

    // A meta noindex on /t/<token> is only read by a crawler that already fetched the URL, and
    // there the fetch *is* the exposure. This is the guard that acts a step earlier.
    expect(body).toContain("Disallow: /t/");
    expect(body).toContain("Disallow: /receipt/");
    expect(body).toContain("Disallow: /refund/");
    expect(body).toContain("Disallow: /transfer/");
    expect(body).toContain("Sitemap:");
  });

  test("the sitemap carries the help articles", async ({ request }) => {
    test.setTimeout(120_000);
    const body = await (await request.get("/sitemap.xml")).text();

    expect(body).toContain(helpSectionHref("organizers"));
    expect(body).toContain(helpHref(SAMPLE.id));
    // And never a bearer-token path.
    expect(body).not.toContain("/t/");
  });
});

test.describe("entry points", () => {
  test("the public footer links to the help centre", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/");
    await expect(
      page.getByRole("contentinfo").getByRole("link", { name: "Help centre" })
    ).toBeVisible();
  });

  test("the offline page links to no help article", async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/offline");

    // public/sw.js precaches exactly ["/scan", "/offline"]. /help is not in it, so a link here
    // would dead-end for the one visitor guaranteed to have no network. Deliberate — restoring
    // it has to argue with this assertion.
    await expect(page.locator('a[href^="/help"]')).toHaveCount(0);
  });
});
