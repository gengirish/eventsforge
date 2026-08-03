import type { EventCategory } from "@prisma/client";

/**
 * The category colour system — DESIGN.md §2.
 *
 * A category is meant to be recognisable by its block before the label is read, which is the
 * fastest scan cue a listings page has. Nine hues, each measured against its own foreground:
 * every pair clears 4.5:1 in both light and dark (lowest is TRAVEL_ADVENTURE light at 5.02:1).
 *
 * **These are static strings on purpose.** The obvious implementation is a Tailwind colour
 * addressed as `` bg-cat-${slug} ``, and it does not survive a production build: Tailwind v4
 * generates `@theme` utilities JIT from scanned source, an interpolated class name never
 * appears there, and the rule is purged. The failure is silent and only in production. So the
 * colours live as hand-authored CSS classes in globals.css and this map returns the class name
 * whole — greppable from either end.
 *
 * The type-only `EventCategory` import is erased at build time, so client components can
 * import from this module without pulling in the Prisma runtime.
 */
export const CATEGORY_CLASS: Record<EventCategory, string> = {
  ENTERTAINMENT: "cat-entertainment",
  TECH: "cat-tech",
  BUSINESS: "cat-business",
  WORKSHOP: "cat-workshop",
  SPORTS_FITNESS: "cat-sports",
  TRAVEL_ADVENTURE: "cat-travel",
  COMMUNITY: "cat-community",
  EDUCATION: "cat-education",
  OTHER: "cat-other",
};

/** Falls back to OTHER rather than throwing — an unknown category must still render. */
export function categoryClass(category: EventCategory | null | undefined): string {
  return (category && CATEGORY_CLASS[category]) || CATEGORY_CLASS.OTHER;
}
