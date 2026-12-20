import type { MetadataRoute } from "next";

import { helpSitemapEntries } from "@/lib/help/registry";
import { loadSitemapEntries } from "@/lib/sitemap-entries";
import { siteUrl } from "@/lib/site-url";

/**
 * Landing page, help centre, and — from the database — every listed public event (`/e/<slug>`)
 * and every organizer with one (`/o/<slug>`). See `sitemap-entries.ts` for the rules.
 *
 * The database part is best-effort by design: a sitemap that 500s because the database is
 * unreachable is worse than a smaller one that always answers. `loadSitemapEntries()` never
 * throws and returns `[]` on any failure, so `/` and `/help/*` are always present.
 *
 * `revalidate`: a sitemap route is cached like a route handler and prerendered at build. CI
 * builds with no database, so a build-time `[]` would otherwise be frozen until the next deploy;
 * with a segment `revalidate` it regenerates hourly. Next 16.1.6 docs
 * (docs/01-app/03-api-reference/03-file-conventions/01-metadata/sitemap.mdx: "cached by default
 * unless it uses a Dynamic API or dynamic config option"; .../route.mdx: `export const
 * revalidate` applies to route handlers).
 *
 * Nothing under `/t/`, `/receipt/`, `/refund/`, `/transfer/` or `/scan` appears, and nothing ever should —
 * those are bearer-token and staff surfaces. `robots.ts` disallows them a step earlier.
 */
export const revalidate = 3600;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = siteUrl();

  return [
    { url: base, changeFrequency: "daily", priority: 1 },
    ...helpSitemapEntries().map((entry) => ({
      ...entry,
      changeFrequency: "monthly" as const,
      priority: 0.6,
    })),
    ...(await loadSitemapEntries()),
  ];
}
