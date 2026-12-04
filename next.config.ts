import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import createMDX from "@next/mdx";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      // Vercel Blob — event banners, ticket PDFs, FILE form uploads.
      { protocol: "https", hostname: "*.public.blob.vercel-storage.com" },
    ],
  },
  /**
   * Leave the AgentMail SDK to Node's own resolver instead of bundling it.
   *
   * It ships an optional x402 payments wrapper that `require`s `@x402/fetch`, a package we do
   * not install and do not use. At runtime that require is guarded and never runs; the bundler
   * does not know that, so it follows the import statically and fails the whole server build
   * with "Can't resolve '@x402/fetch'" — reached here through instrumentation.ts, which is why
   * it took the dev server down rather than just one route.
   *
   * `serverExternalPackages` is the supported way to say "this is a server-side SDK, require it
   * at runtime". Nothing about it reaches the client bundle either way.
   *
   * `sharp` and `fontkit` are here for a different reason, shared between them: they are how
   * `src/lib/qr-label` bakes a caption into a ticket QR. `sharp` is a native addon whose
   * `.node` binary a bundler cannot inline, and `fontkit` reaches for Node built-ins that a
   * webpack/Turbopack pass mangles into a runtime failure rather than a build error. Both must
   * be `require`d by Node itself. A broken one here is a ticket image, so it fails at the door.
   */
  serverExternalPackages: ["agentmail", "sharp", "fontkit"],

  /**
   * One front door: `eventsforge.vercel.app` → `www.eventsforge.app`.
   *
   * `www.eventsforge.app` is canonical since 2026-12-04 (GoDaddy DNS → Vercel; the bare apex
   * `eventsforge.app` is a 308 to `www`, configured in the dashboard). This rule points straight
   * at `www` so the alias host never takes two hops. `eventsforge.intelliforge.tech` is still attached
   * and still serves the app directly — deliberately *not* redirected yet. An installed door
   * scanner keeps its PIN token and its unsent check-in queue in that origin's storage, and a
   * cross-origin redirect strands both; redirect it only once no event is relying on a
   * scanner installed from the old host. Its pages already carry canonical tags naming the
   * new origin, because those are built from `NEXT_PUBLIC_APP_URL`.
   *
   * In code rather than the dashboard's primary-domain toggle, so the rule is reviewable,
   * survives a project being re-created, and cannot silently disagree with
   * `NEXT_PUBLIC_APP_URL` — which is what canonical tags, JSON-LD and the `/t/{token}` links
   * in ticket emails are all built from.
   *
   * `permanent: true` (308) is the correct SEO signal and matches what the canonical tag
   * already says. The usual objection — that a hard-cached redirect strands you if the custom
   * domain breaks — does not apply: this matches the *alias* host exactly, and every
   * per-deployment URL (`eventsforge-<hash>-….vercel.app`) is a different host that stays
   * directly reachable. There is always a way in.
   *
   * 308 also preserves method and body, so a webhook still pointed at the old host would
   * follow correctly rather than silently degrading to a GET.
   */
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "eventsforge.vercel.app" }],
        destination: "https://www.eventsforge.app/:path*",
        permanent: true,
      },
    ];
  },
};

/**
 * MDX is the authoring format for `/help` and nothing else. Articles under
 * `src/content/help/**` are *imported as components*, never routed — hence **no
 * `pageExtensions`**. Adding `"mdx"` there would make a stray `page.mdx` a live route and
 * would widen the route scan for zero benefit.
 *
 * No remark/rehype plugins, deliberately. Next 16 builds with Turbopack by *default* — not
 * only `next dev --turbopack` — and Turbopack requires plugin options to be serializable, so
 * plugins must be passed as string names rather than imported functions. Passing none removes
 * that entire failure class from the build. GFM tables are the only real loss, and the one
 * place we wanted a table (the scanner's refusal reasons) is a typed component instead, so it
 * cannot fall behind `ScanRefusal`. If GFM is ever needed:
 * `createMDX({ options: { remarkPlugins: [["remark-gfm", {}]] } })`, and re-verify `next build`.
 */
const withMDX = createMDX({ extension: /\.mdx?$/ });

/**
 * Applied once, to a single const that *both* Sentry branches below use.
 *
 * `withMDX` inside only one arm of the conditional would break MDX resolution exactly when
 * `SENTRY_DSN` flips — which is the difference between a developer's machine and CI's bare
 * job, so it would pass locally and fail there (or, worse, the reverse). Sentry stays
 * outermost: its plugin patches the finished config, including the bundler settings `withMDX`
 * contributes.
 */
const configWithMdx = withMDX(nextConfig);

// Sentry's build plugin injects an SDK bundle and tries to upload source maps.
// Both are pointless — and the upload is a hard failure — when the project is not
// configured, so the wrapper is applied only when a DSN is present. The app must
// boot and build with every Sentry variable unset.
const sentryEnabled = Boolean(
  process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN
);

export default sentryEnabled
  ? withSentryConfig(configWithMdx, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: !process.env.CI,
      // Only upload source maps when we actually have a token to do it with.
      sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
      widenClientFileUpload: true,
      disableLogger: true,
    })
  : configWithMdx;
