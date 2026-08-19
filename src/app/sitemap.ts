import type { MetadataRoute } from "next";

import { helpSitemapEntries } from "@/lib/help/registry";
import { siteUrl } from "@/lib/site-url";

/**
 * Static today: the landing page and the help centre.
 *
 * `/[city]`, `/[city]/[category]` and per-event URLs join this when discovery ships
 * (BLUEPRINT §6) — as entries **concatenated below**, not as a rewrite of this function. Which
 * is also why it stays free of Prisma until then: a sitemap that 500s because the database is
 * unreachable is worse than a smaller one that always answers, and every URL here is known at
 * build time anyway.
 *
 * Nothing under `/t/`, `/refund/`, `/transfer/` or `/scan` appears, and nothing ever should —
 * those are bearer-token and staff surfaces. `robots.ts` disallows them a step earlier.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl();

  return [
    { url: base, changeFrequency: "daily", priority: 1 },
    ...helpSitemapEntries().map((entry) => ({
      ...entry,
      changeFrequency: "monthly" as const,
      priority: 0.6,
    })),
  ];
}
