import type { MetadataRoute } from "next";

import { siteUrl } from "@/lib/site-url";

/**
 * The database half of `src/app/sitemap.ts`: public event pages and organizer pages.
 *
 * Which events: exactly the set `loadPublicEvent()` serves (`PUBLISHED` and `COMPLETED`) minus
 * the unlisted ones (`hiddenFromPublic`, which are `noindex` on their own page and must not be
 * advertised here). Which orgs: only those with at least one such event, because an empty
 * profile is thin content. The org slug is read off the event row, so it is always the *current*
 * slug — never a retired one that 308s.
 *
 * `prisma` is imported dynamically for the same reason as `db()` in
 * `src/components/public/data.ts`: CI builds with no `DATABASE_URL`, and a top-level import would
 * construct the client while the module is merely being linked.
 */
async function db() {
  const { prisma } = await import("@/lib/prisma");
  return prisma;
}

/** Bounded on purpose. A sitemap file allows 50,000 URLs; we stop well short of it. */
export const SITEMAP_EVENT_CAP = 5000;

export type SitemapEventRow = {
  slug: string;
  updatedAt: Date;
  endsAt: Date;
  org: { slug: string };
};

/**
 * Pure: rows -> sitemap entries. Upcoming events (`endsAt` in the future) are `daily` / 0.8,
 * ended ones `monthly` / 0.4. Each org yields one `/o/` entry, dated by its most recently
 * updated event.
 */
export function buildSitemapEntries(
  rows: SitemapEventRow[],
  now: Date = new Date(),
  base: string = siteUrl()
): MetadataRoute.Sitemap {
  const events: MetadataRoute.Sitemap = rows.map((row) => {
    const upcoming = row.endsAt.getTime() > now.getTime();
    return {
      url: `${base}/e/${row.slug}`,
      lastModified: row.updatedAt,
      changeFrequency: upcoming ? ("daily" as const) : ("monthly" as const),
      priority: upcoming ? 0.8 : 0.4,
    };
  });

  const orgModified = new Map<string, Date>();
  for (const row of rows) {
    const seen = orgModified.get(row.org.slug);
    if (!seen || row.updatedAt > seen) orgModified.set(row.org.slug, row.updatedAt);
  }
  const orgs: MetadataRoute.Sitemap = [...orgModified].map(([slug, lastModified]) => ({
    url: `${base}/o/${slug}`,
    lastModified,
    changeFrequency: "weekly" as const,
    priority: 0.5,
  }));

  return [...events, ...orgs];
}

/** Never throws: a failed read degrades to no dynamic entries, so the sitemap still answers. */
export async function loadSitemapEntries(): Promise<MetadataRoute.Sitemap> {
  try {
    const prisma = await db();
    const rows = await prisma.event.findMany({
      where: { status: { in: ["PUBLISHED", "COMPLETED"] }, hiddenFromPublic: false },
      orderBy: { startsAt: "desc" },
      take: SITEMAP_EVENT_CAP,
      select: { slug: true, updatedAt: true, endsAt: true, org: { select: { slug: true } } },
    });
    return buildSitemapEntries(rows);
  } catch (err) {
    console.warn(
      "[sitemap] events unavailable, serving the static entries only:",
      err instanceof Error ? err.message : err
    );
    return [];
  }
}
