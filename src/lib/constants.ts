import type { EventCategory } from "@prisma/client";

/**
 * Shared, non-secret constants. BLUEPRINT.md §7: city list, category labels, and
 * marketing copy live here as exported constants, never inlined in components.
 *
 * This file is shared-ownership (BUILD-PLAN.md §1) — it is written once in phase 0 and
 * touched thereafter only by the phase-owning agent, serially.
 *
 * The type-only `EventCategory` import is erased at build time, so client components can
 * import from this module without pulling in the Prisma runtime.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Cities — the /[city] discovery surface
// ─────────────────────────────────────────────────────────────────────────────

export type City = {
  /** Lowercase slug. Matches Event.city and is the /[city] route segment. */
  readonly slug: string;
  readonly label: string;
  readonly state: string;
};

/**
 * India only for MVP (BLUEPRINT.md §1.3). `generateStaticParams` for /[city] and
 * /[city]/[category] iterates this list, so adding a city is a deploy, not a migration.
 */
export const CITIES = [
  { slug: "bengaluru", label: "Bengaluru", state: "Karnataka" },
  { slug: "mumbai", label: "Mumbai", state: "Maharashtra" },
  { slug: "delhi", label: "Delhi", state: "Delhi" },
  { slug: "hyderabad", label: "Hyderabad", state: "Telangana" },
  { slug: "pune", label: "Pune", state: "Maharashtra" },
  { slug: "chennai", label: "Chennai", state: "Tamil Nadu" },
  { slug: "kolkata", label: "Kolkata", state: "West Bengal" },
  { slug: "ahmedabad", label: "Ahmedabad", state: "Gujarat" },
  { slug: "jaipur", label: "Jaipur", state: "Rajasthan" },
  { slug: "kochi", label: "Kochi", state: "Kerala" },
] as const satisfies readonly City[];

export const CITY_SLUGS = CITIES.map((c) => c.slug);

export function getCity(slug: string): City | undefined {
  return CITIES.find((c) => c.slug === slug);
}

// ─────────────────────────────────────────────────────────────────────────────
// Categories — mirrors the EventCategory enum in prisma/schema.prisma
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Keyed by the Prisma enum, so adding an EventCategory member without a label here is a
 * type error rather than a blank chip in the UI.
 */
export const CATEGORY_LABELS: Record<EventCategory, string> = {
  ENTERTAINMENT: "Entertainment",
  TECH: "Tech",
  BUSINESS: "Business",
  WORKSHOP: "Workshops",
  SPORTS_FITNESS: "Sports & Fitness",
  TRAVEL_ADVENTURE: "Travel & Adventure",
  COMMUNITY: "Community",
  EDUCATION: "Education",
  OTHER: "Other",
};

/** URL segment for /[city]/[category]. */
export const CATEGORY_SLUGS: Record<EventCategory, string> = {
  ENTERTAINMENT: "entertainment",
  TECH: "tech",
  BUSINESS: "business",
  WORKSHOP: "workshops",
  SPORTS_FITNESS: "sports-fitness",
  TRAVEL_ADVENTURE: "travel-adventure",
  COMMUNITY: "community",
  EDUCATION: "education",
  OTHER: "other",
};

export type CategoryOption = {
  readonly value: EventCategory;
  readonly slug: string;
  readonly label: string;
};

export const CATEGORIES: readonly CategoryOption[] = (
  Object.keys(CATEGORY_LABELS) as EventCategory[]
).map((value) => ({
  value,
  slug: CATEGORY_SLUGS[value],
  label: CATEGORY_LABELS[value],
}));

export function getCategoryBySlug(slug: string): CategoryOption | undefined {
  return CATEGORIES.find((c) => c.slug === slug);
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform invariants
// ─────────────────────────────────────────────────────────────────────────────

export const CURRENCY = "INR";
export const LOCALE = "en-IN";

/** Display timezone. Event times are stored UTC with an explicit `timezone` column. */
export const DEFAULT_TIMEZONE = "Asia/Kolkata";

/** Checkout hold TTL — BLUEPRINT.md §4.1. cron/release-holds is the safety net. */
export const HOLD_TTL_MINUTES = 10;

/**
 * Fallback social card, for every page with no image of its own.
 *
 * Root-relative on purpose — `metadataBase` in `src/app/layout.tsx` resolves it, so the same
 * constant is correct on localhost, on a preview deployment and in production.
 *
 * Each page has to reach for this itself. Next replaces the whole `openGraph` object when a
 * child route defines one rather than merging field by field, so a default set only in the
 * root layout never reaches `/e/[slug]` or `/o/[orgSlug]` — both of which build their own.
 * That is exactly how the Outskill event went out with a blank preview card.
 */
export const OG_DEFAULT_IMAGE = "/og-default.png";
export const OG_DEFAULT_ALT = "EventsForge — ticketing and registrations for events in India";
