import type { EventCategory, PaymentMode } from "@prisma/client";
import { formatPaise } from "@/components/format";

/**
 * The shape the public pages render, and the rules that decide whether a tier is buyable.
 *
 * Deliberately separate from `data.ts`: nothing here touches Prisma, so the client-side tier
 * picker can import these types and helpers without dragging a database client anywhere near
 * a browser bundle.
 *
 * Two things this file exists to enforce:
 *
 *   1. **It is an allowlist, not a projection of the row.** `onlineUrl` and `scannerPin` have
 *      no field to land in. `onlineUrl` belongs to ticket holders (BLUEPRINT.md §4 — "revealed
 *      only to ticket holders"), and a public page that renders it hands the meeting link to
 *      everyone who can read HTML. The counters `quantityHeld`/`quantitySold` are absent too —
 *      availability is the only number a buyer needs, and how much of a tier is *held* is
 *      commercially none of a competitor's business.
 *   2. **Availability comes from `TierDto.quantityAvailable`**, computed once in
 *      `src/app/api/_dto.ts`. Nothing here re-derives it from the raw counters.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Tiers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Why a tier can or cannot be bought right now.
 *
 * A discriminated union rather than a pair of booleans, because "not yet on sale" and "sales
 * closed" are different sentences to a buyer and the UI must not be able to render both.
 */
export type TierSale =
  | { kind: "on-sale" }
  | { kind: "not-yet"; opensAt: string }
  | { kind: "closed" }
  | { kind: "sold-out" };

export type PublicTier = {
  id: string;
  name: string;
  description: string | null;
  pricePaise: number;
  /** From `TierDto.quantityAvailable`. Already floored at 0. */
  quantityAvailable: number;
  minPerOrder: number;
  maxPerOrder: number;
  salesStartAt: string | null;
  salesEndAt: string | null;
  /** Heading this tier sits under, or `null` for ungrouped. Matched by exact string. */
  groupName: string | null;
  sale: TierSale;
};

/**
 * Resolved server-side, at render time, against a single `now`.
 *
 * Ordering is the point: a tier whose sales window has not opened reads "not yet on sale" even
 * if it is also technically at zero availability, because "Sold out" on a tier nobody could
 * have bought yet is a lie.
 *
 * The event's own end is a sales deadline whether or not `salesEndAt` is set — a tier with no
 * explicit window should not still look buyable the week after the event happened.
 */
export function tierSale(
  tier: {
    quantityAvailable: number;
    salesStartAt: string | null;
    salesEndAt: string | null;
  },
  nowMs: number,
  eventEndsAtMs: number
): TierSale {
  if (tier.salesStartAt && nowMs < Date.parse(tier.salesStartAt)) {
    return { kind: "not-yet", opensAt: tier.salesStartAt };
  }
  if (tier.salesEndAt && nowMs > Date.parse(tier.salesEndAt)) return { kind: "closed" };
  if (nowMs > eventEndsAtMs) return { kind: "closed" };
  if (tier.quantityAvailable <= 0) return { kind: "sold-out" };
  return { kind: "on-sale" };
}

/**
 * "Free", never "₹0.00".
 *
 * A ₹0.00 price tag reads as a rendering bug and costs registrations on exactly the events —
 * meetups, community workshops — where volume is the whole point. BLUEPRINT.md §4.7: a free
 * tier skips Razorpay entirely, so it is a different product, not a discounted one.
 */
export function priceLabel(pricePaise: number): string {
  return pricePaise === 0 ? "Free" : formatPaise(pricePaise);
}

/** The quantity range a buyer may pick, given what is actually left. */
export function quantityRange(tier: PublicTier): { min: number; max: number } {
  const min = Math.max(1, tier.minPerOrder);
  // `maxPerOrder` is the organizer's cap; availability is the hard ceiling. Whichever is
  // lower wins, and the result never drops below `min` — a range of 4..2 would let the
  // stepper render a number the tier cannot satisfy.
  const max = Math.max(min, Math.min(tier.maxPerOrder, tier.quantityAvailable));
  return { min, max };
}

// ─────────────────────────────────────────────────────────────────────────────
// Organizer + event
// ─────────────────────────────────────────────────────────────────────────────

export type PublicOrg = {
  name: string;
  slug: string;
  about: string | null;
  logoUrl: string | null;
  /** `#rrggbb` or null. Rendered only through `brandStyle()`/`brandForeground()`
   * (`src/components/brand.ts`), which sanitise it and never let it touch body text or a page
   * surface — see that module for why. */
  brandColor: string | null;
  website: string | null;
  verified: boolean;
};

/** Enough for a card in a list. No description, no tiers, no venue address. */
export type PublicEventCard = {
  id: string;
  slug: string;
  title: string;
  summary: string | null;
  bannerUrl: string | null;
  category: EventCategory;
  startsAt: string;
  endsAt: string;
  timezone: string;
  isOnline: boolean;
  city: string | null;
  venueName: string | null;
  /** Cheapest live tier, for the "from ₹499" line. `null` when nothing is on sale. */
  fromPricePaise: number | null;
  /**
   * Whether the event is over, resolved on the server against the same `now` the tier sale
   * states were resolved against. Not recomputed in a component: `Date.now()` during render is
   * impure, and two clocks in one page can disagree — a card reading "upcoming" above tiers
   * reading "sales closed".
   */
  ended: boolean;
  orgName: string;
  orgSlug: string;
};

export type PublicEvent = PublicEventCard & {
  /**
   * Which rail this event sells on. Exposed to the client for ONE reason: so the checkout form
   * knows whether the Razorpay script is worth fetching before the buyer commits. It reveals
   * nothing — the rail is visible on the checkout screen a moment later either way.
   *
   * Do NOT let anything downstream decide money behaviour from this. `Order.paymentModeSnapshot`
   * is the only legitimate discriminator, because an organizer can switch rails between this page
   * rendering and the order being paid.
   */
  paymentMode: PaymentMode;
  description: string | null;
  venueAddress: string | null;
  state: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  publishedAt: string | null;
  /**
   * `Event.hiddenFromPublic`. The page still renders (the link is how the organizer shares it);
   * this only makes its metadata `noindex` so a search engine does not list it either.
   */
  unlisted: boolean;
  updatedAt: string;
  org: PublicOrg;
  tiers: PublicTier[];
};

// ─────────────────────────────────────────────────────────────────────────────
// URLs
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The site's own origin, trailing slash stripped.
 *
 * `next/metadata` resolves relative canonicals against `metadataBase` in the root layout, but
 * JSON-LD has no such mechanism — a crawler reads that blob out of context, so every URL in it
 * has to be absolute. Same env var the root layout uses, so the two cannot disagree.
 */
export const SITE_URL = (
  process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"
).replace(/\/+$/, "");

export function absoluteUrl(path: string): string {
  return `${SITE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}
