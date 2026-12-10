import { cache } from "react";
import type { Prisma, Event as PrismaEvent, TicketType } from "@prisma/client";
import { toTierDto } from "@/app/api/_dto";
import {
  tierSale,
  type PublicEvent,
  type PublicEventCard,
  type PublicOrg,
  type PublicTier,
} from "@/components/public/model";
import { TIER_ORDER_BY } from "@/lib/tier-order";

/**
 * Server-side reads for the public pages. Same shape as `src/components/dashboard/data.ts` —
 * Server Components talking to Prisma directly, never `fetch()` against our own API — with one
 * critical difference:
 *
 *   **There is no session here.** These pages are served to anonymous visitors, so the
 *   dashboard's `where: { orgId: session.orgId }` has no analogue and must not be
 *   cargo-culted. The scope that replaces it is `status: "PUBLISHED"` plus the slug from the
 *   URL. A DRAFT or CANCELLED event simply does not match, so the page 404s without ever
 *   confirming the row exists — an unannounced event's slug stays unannounced.
 *
 * Every function returns the allowlisted types from `model.ts`. `onlineUrl`, `scannerPin`,
 * buyer data and the raw inventory counters have nowhere to go.
 *
 * ── Why `prisma` is imported dynamically ──────────────────────────────────────
 * `/` is a statically prerendered route, so `next build` executes its loader — and CI builds
 * with no `DATABASE_URL` on purpose (`.github/workflows/ci.yml`: "the app must build and boot
 * with all of these unset"). A top-level `import { prisma }` would construct the client while
 * this module is merely being *linked* into that build, before any try/catch could contain it.
 * Behind `await import()` the construction happens inside the call, where `loadUpcomingEvents`
 * catches it and degrades to an empty list.
 */
async function db() {
  const { prisma } = await import("@/lib/prisma");
  return prisma;
}

/**
 * Which tiers a public page may see at all.
 *
 * `hidden` tiers are excluded, not merely dimmed — BLUEPRINT.md §4 calls them "reachable by
 * direct link only", and the direct-link mechanism does not exist yet, so listing them here
 * would make them public. Archived tiers are gone for the same reason they are gone from the
 * editor's active list.
 *
 * `inviteOnly` is filtered too, and the redundancy is deliberate. `takeHold()` already refuses
 * one outright, so an invite tier listed here would render a buy button that cannot work — but
 * the reason to exclude it is not defence, it is that the two flags are independent and an
 * organizer who sets `inviteOnly` without also setting `hidden` has still plainly said "the
 * public does not get this one".
 */
const TIER_SELECT = {
  where: { archivedAt: null, hidden: false, inviteOnly: false },
  /*
   * `TIER_ORDER_BY` — group first, then position within the group. Ordering here rather than in
   * the component is what lets `groupTiers()` be a single pass that never has to sort: the rows
   * arrive already contiguous by group, so one group cannot end up split into two headings with
   * the same name.
   */
  orderBy: TIER_ORDER_BY,
} satisfies Prisma.Event$ticketTypesArgs;

const ORG_SELECT = {
  name: true,
  slug: true,
  about: true,
  logoUrl: true,
  brandColor: true,
  website: true,
  verified: true,
} satisfies Prisma.OrganizationSelect;

// ─────────────────────────────────────────────────────────────────────────────
// Mapping
// ─────────────────────────────────────────────────────────────────────────────

function toPublicTier(tier: TicketType, nowMs: number, eventEndsAtMs: number): PublicTier {
  // `toTierDto` computes availability through `seatsAvailable()` (`src/lib/seats.ts`), the one
  // definition. Recomputing it here would be a second implementation to keep in sync.
  const dto = toTierDto(tier);
  return {
    id: dto.id,
    name: dto.name,
    description: dto.description,
    pricePaise: dto.pricePaise,
    quantityAvailable: dto.quantityAvailable,
    minPerOrder: dto.minPerOrder,
    maxPerOrder: dto.maxPerOrder,
    salesStartAt: dto.salesStartAt,
    salesEndAt: dto.salesEndAt,
    groupName: dto.groupName,
    sale: tierSale(dto, nowMs, eventEndsAtMs),
  };
}

/** Cheapest tier a visitor could actually buy right now, or `null` if none is on sale. */
function fromPrice(tiers: PublicTier[]): number | null {
  const live = tiers.filter((t) => t.sale.kind === "on-sale");
  if (live.length === 0) return null;
  return live.reduce((min, t) => Math.min(min, t.pricePaise), Number.POSITIVE_INFINITY);
}

type EventWithTiersAndOrg = PrismaEvent & {
  ticketTypes: TicketType[];
  org: { name: string; slug: string };
};

function toCard(row: EventWithTiersAndOrg, nowMs: number): PublicEventCard {
  const endsAtMs = row.endsAt.getTime();
  const tiers = row.ticketTypes.map((t) => toPublicTier(t, nowMs, endsAtMs));
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    bannerUrl: row.bannerUrl,
    category: row.category,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
    timezone: row.timezone,
    isOnline: row.isOnline,
    city: row.city,
    venueName: row.venueName,
    fromPricePaise: fromPrice(tiers),
    ended: nowMs > endsAtMs,
    orgName: row.org.name,
    orgSlug: row.org.slug,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Queries
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `/e/[slug]`.
 *
 * `cache()` because `generateMetadata` and the page component both need the event, and without
 * it every event page would run the query twice in one render pass.
 */
export const loadPublicEvent = cache(
  async (slug: string): Promise<PublicEvent | null> => {
    const prisma = await db();

    // Reap this event's expired holds before reading the counters, so a regeneration never prints
    // a lapsed hold as still held. `quantityHeld` counts an expired hold until the reap returns
    // it, and nothing else reaps for a page nobody is buying from (the cron is daily).
    // `reapInline` never throws: a failed reap degrades to a slightly low number, never a 500.
    // This runs *during render*, so it must never call `revalidatePath` (Next forbids it) — the
    // render is itself the regeneration. `inventory` is imported dynamically for the same reason
    // `prisma` is: this module is linked into a build that has no database.
    const probe = await prisma.event.findFirst({
      where: { slug, status: { in: ["PUBLISHED", "COMPLETED"] } },
      select: { id: true },
    });
    if (!probe) return null;
    const { reapInline } = await import("@/lib/inventory");
    await reapInline({ eventIds: [probe.id] });

    const row = await prisma.event.findFirst({
      // The whole access-control story for this page. No orgId, no session — a DRAFT or
      // CANCELLED slug matches nothing and the caller gets `null`, which the page turns into
      // a 404 indistinguishable from a slug that was never used.
      //
      // COMPLETED is served, not 404'd. `cron/post-event` (phase 9) flips PUBLISHED →
      // COMPLETED once an event finishes, and 404-ing that state would retire every indexed
      // event URL in the product the morning after each event — throwing away exactly the
      // long-tail search traffic that brings people to the organizer's next event. A finished
      // event page stays up and reads as finished; the tier states already close purchasing
      // via `ended`.
      where: { slug, status: { in: ["PUBLISHED", "COMPLETED"] } },
      include: {
        org: { select: ORG_SELECT },
        ticketTypes: TIER_SELECT,
      },
    });
    if (!row) return null;

    const nowMs = Date.now();
    const endsAtMs = row.endsAt.getTime();
    const org: PublicOrg = row.org;

    return {
      ...toCard({ ...row, org: { name: org.name, slug: org.slug } }, nowMs),
      paymentMode: row.paymentMode,
      description: row.description,
      venueAddress: row.venueAddress,
      state: row.state,
      pincode: row.pincode,
      latitude: row.latitude,
      longitude: row.longitude,
      publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
      unlisted: row.hiddenFromPublic,
      updatedAt: row.updatedAt.toISOString(),
      org,
      tiers: row.ticketTypes.map((t) => toPublicTier(t, nowMs, endsAtMs)),
    };
  }
);

/**
 * `/` — upcoming published events across every organization.
 *
 * Returns `[]` rather than throwing when the database is unreachable. The landing page is
 * prerendered at build time and CI builds with no `DATABASE_URL`; a hero with no event list is
 * a far better outcome than a build that cannot produce a home page at all. Nothing is
 * swallowed silently — the reason is logged.
 */
export async function loadUpcomingEvents(limit = 12): Promise<PublicEventCard[]> {
  try {
    const prisma = await db();
    const now = new Date();
    const rows = await prisma.event.findMany({
      // `hiddenFromPublic`: unlisted events never reach the landing page (QA D9).
      where: { status: "PUBLISHED", hiddenFromPublic: false, endsAt: { gte: now } },
      orderBy: [{ startsAt: "asc" }],
      take: limit,
      include: {
        org: { select: { name: true, slug: true } },
        ticketTypes: TIER_SELECT,
      },
    });
    const nowMs = now.getTime();
    return rows.map((row) => toCard(row, nowMs));
  } catch (err) {
    console.warn(
      "[public] upcoming events unavailable, rendering the landing page without them:",
      err instanceof Error ? err.message : err
    );
    return [];
  }
}

/**
 * `/o/<old>` after a rename (QA D10): the org's current slug, or `null` if `orgSlug` was never
 * retired. Called only after `loadOrgProfile()` has missed, so a slug somebody holds now always
 * wins over a redirect. Same dynamic-import rule as `db()` above.
 */
export const loadRenamedOrgSlug = cache(async (orgSlug: string): Promise<string | null> => {
  const { currentSlugForRetired } = await import("@/lib/org-slug");
  return currentSlugForRetired(orgSlug);
});

export type PublicOrgProfile = {
  org: PublicOrg;
  upcoming: PublicEventCard[];
  past: PublicEventCard[];
};

/**
 * `/o/[orgSlug]`.
 *
 * Only `PUBLISHED` events, same as the event page — an organizer profile must not become a
 * side channel that lists someone's unannounced drafts.
 */
export const loadOrgProfile = cache(
  async (orgSlug: string): Promise<PublicOrgProfile | null> => {
    const prisma = await db();
    const org = await prisma.organization.findUnique({
      where: { slug: orgSlug },
      select: ORG_SELECT,
    });
    if (!org) return null;

    const now = new Date();
    const rows = await prisma.event.findMany({
      // Unlisted events stay off the profile too, or it becomes the side channel to them.
      where: { status: "PUBLISHED", hiddenFromPublic: false, org: { slug: orgSlug } },
      orderBy: [{ startsAt: "desc" }],
      take: 60,
      include: {
        org: { select: { name: true, slug: true } },
        ticketTypes: TIER_SELECT,
      },
    });

    const nowMs = now.getTime();
    const cards = rows.map((row) => toCard(row, nowMs));
    return {
      org,
      // Upcoming reads soonest-first; past reads most-recent-first, which is the order the
      // query already produced.
      upcoming: cards.filter((c) => !c.ended).reverse(),
      past: cards.filter((c) => c.ended),
    };
  }
);
