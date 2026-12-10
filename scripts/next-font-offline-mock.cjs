/**
 * Lets `next build` run on a machine that cannot reach Google Fonts.
 *
 *   NEXT_FONT_GOOGLE_MOCKED_RESPONSES="$PWD/scripts/next-font-offline-mock.cjs" npx next build --webpack
 *
 * `next/font/google` reads this env var (a test hook in
 * node_modules/next/dist/compiled/@next/font/dist/google/fetch-css-from-google-fonts.js) and asks
 * the module for the stylesheet of each font URL instead of fetching it. Each URL answers with one
 * `@font-face` per requested family whose `src` is a placeholder URL; in mock mode Next "fetches"
 * a non-path URL as the bytes of the URL string itself, so no network is touched and the woff2 the
 * build ships is junk. Browsers reject it and render the fallback stack — the pages show system
 * fonts. The loader refuses a stylesheet with no `@font-face`, hence not an empty string.
 *
 * Webpack builds only (`next build --webpack`): Turbopack's loader looks each URL up as an own key
 * of the module's export, which a catch-all Proxy does not have.
 *
 * For local verification builds only (first used 2026-12-09 for
 * scripts/verify-scan-offline-reload.ts, when DNS for fonts.googleapis.com was timing out).
 * Never for a build anyone will look at for typography, and never on Vercel, which fetches fonts
 * normally.
 */
function stylesheetFor(url) {
  const families = new URL(url).searchParams.getAll("family").map((f) => f.split(":")[0]);
  return families
    .map(
      (family) =>
        `@font-face { font-family: '${family}'; font-style: normal; font-weight: 400; ` +
        `src: url(https://next-font-offline-mock.invalid/${encodeURIComponent(family)}.woff2) format('woff2'); }`
    )
    .join(" ");
}

module.exports = new Proxy({}, { get: (_target, url) => (typeof url === "string" ? stylesheetFor(url) : undefined) });
