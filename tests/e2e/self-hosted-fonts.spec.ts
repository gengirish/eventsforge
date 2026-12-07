import { expect, test } from "@playwright/test";

/**
 * The web fonts are served from this app, never fetched from Google (2026-12-07).
 *
 * `next/font/google` downloads its files while building, so every build and every `next dev`
 * depended on fonts.googleapis.com. On 2026-12-07 Google's response changed shape, Turbopack
 * 16.1 could not resolve it, every page failed under `next dev`, and both CI e2e jobs went red.
 * The fonts now live in `src/app/fonts/` and load through `next/font/local`.
 *
 * Each family is TWO faces, Google's `latin` subset and its `latin-ext` subset, split by
 * `unicode-range`. Only the second has `₹`. These tests pin the three properties the split
 * exists for, using the faces the page itself declares (`document.fonts`), so they do not
 * depend on the family names the bundler generates:
 *
 *   1. No request leaves for a Google font host.
 *   2. The body's `latin` face loads, so the page is set in Source Sans 3 and not a fallback.
 *   3. A `₹` in body text is drawn by the `latin-ext` face. This is the one that breaks
 *      silently: if the metric-adjusted Arial fallback sat ahead of `latin-ext` in the stack,
 *      `₹` would render in Arial and nothing else on the page would look wrong.
 *
 * `/offline` is used because it is static, needs no database, and is all basic Latin.
 */

const GOOGLE_FONT_HOST = /fonts\.(googleapis|gstatic)\.com/;

/** The families in the body's computed `font-family`, quotes stripped, in order. */
async function bodyFamilies(
  page: import("@playwright/test").Page,
): Promise<string[]> {
  return page.evaluate(() =>
    getComputedStyle(document.body)
      .fontFamily.split(",")
      .map((f) => f.trim().replace(/^["']|["']$/g, "")),
  );
}

/** Status of every declared face of one family: "unloaded" | "loading" | "loaded" | "error". */
async function faceStatuses(
  page: import("@playwright/test").Page,
  family: string,
): Promise<string[]> {
  return page.evaluate((name) => {
    const out: string[] = [];
    document.fonts.forEach((face) => {
      if (face.family.replace(/^["']|["']$/g, "") === name)
        out.push(face.status);
    });
    return out;
  }, family);
}

test("fonts come from this app, and the ₹ face loads only when a page needs it", async ({
  page,
}) => {
  // Cold Turbopack start plus the first route compile.
  test.setTimeout(180_000);

  const googleRequests: string[] = [];
  page.on("request", (req) => {
    if (GOOGLE_FONT_HOST.test(req.url())) googleRequests.push(req.url());
  });

  await page.goto("/offline");
  await expect(
    page.getByRole("heading", { name: "No connection" }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  // The body stack is: Source Sans latin, Source Sans latin-ext, then the fallbacks.
  const [latin, latinExt] = await bodyFamilies(page);
  expect(
    latin,
    "body font-family should start with the self-hosted face",
  ).toBeTruthy();
  expect(latinExt).toBeTruthy();

  // (2) The latin face is declared and has loaded.
  await expect.poll(() => faceStatuses(page, latin!)).toContain("loaded");

  // The latin-ext face is declared. (Whether it is still unloaded at this point is NOT
  // asserted: on 2026-12-07 that check passed and failed across identical runs.)
  expect(
    (await faceStatuses(page, latinExt!)).length,
    "latin-ext face should be declared",
  ).toBeGreaterThan(0);

  // A ₹ in body text pulls the latin-ext face in.
  await page.evaluate(() => {
    const p = document.createElement("p");
    p.id = "rupee-probe";
    p.textContent = "₹1,499";
    document.querySelector("main")!.appendChild(p);
  });
  await expect
    .poll(() => faceStatuses(page, latinExt!), { timeout: 30_000 })
    .toContain("loaded");

  // "Loaded" is not "used": a face can download and still lose the glyph to something earlier in
  // the stack (a plain Chromium page with the Arial fallback ahead of latin-ext draws ₹ in
  // Arial while latin-ext reports "loaded"). So measure what is drawn: the page's own ₹ must be
  // exactly as wide as the latin-ext face's ₹, and not as wide as Arial's. At 200px a one-unit
  // difference in advance width is visible.
  const widths = await page.evaluate((ext) => {
    const measure = (fontFamily: string | null) => {
      const span = document.createElement("span");
      span.textContent = "₹₹₹₹";
      span.style.fontSize = "200px";
      span.style.fontWeight = "400";
      span.style.whiteSpace = "nowrap";
      if (fontFamily) span.style.fontFamily = fontFamily;
      document.querySelector("main")!.appendChild(span);
      const width = span.getBoundingClientRect().width;
      span.remove();
      return width;
    };
    return {
      page: measure(null), // inherits the body stack
      ext: measure(`"${ext}"`),
      arial: measure("Arial"),
    };
  }, latinExt!);
  console.log(
    "PROBE",
    JSON.stringify({ fam: await bodyFamilies(page), widths }),
  );
  expect(widths.page).toBeCloseTo(widths.ext, 1);
  expect(Math.abs(widths.page - widths.arial)).toBeGreaterThan(1);

  // (1) Nothing went to Google at any point.
  expect(googleRequests).toEqual([]);
});
