import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";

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
   */
  serverExternalPackages: ["agentmail"],
};

// Sentry's build plugin injects an SDK bundle and tries to upload source maps.
// Both are pointless — and the upload is a hard failure — when the project is not
// configured, so the wrapper is applied only when a DSN is present. The app must
// boot and build with every Sentry variable unset.
const sentryEnabled = Boolean(
  process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN
);

export default sentryEnabled
  ? withSentryConfig(nextConfig, {
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      silent: !process.env.CI,
      // Only upload source maps when we actually have a token to do it with.
      sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
      widenClientFileUpload: true,
      disableLogger: true,
    })
  : nextConfig;
