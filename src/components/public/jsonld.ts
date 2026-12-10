import { paiseToRupeeInput } from "@/components/format";
import { CATEGORY_LABELS, CURRENCY, getCity } from "@/lib/constants";
import type { PublicEvent, PublicTier } from "@/components/public/model";

/**
 * schema.org `Event` structured data for `/e/[slug]`.
 *
 * This is what puts an event into Google's event rich results, so the field names are the
 * spec's, not ours: https://developers.google.com/search/docs/appearance/structured-data/event
 *
 * Three details that are easy to get wrong and expensive to notice:
 *
 *   1. **`startDate` carries an offset, not a `Z`.** Google reads the offset to decide what
 *      "7pm" means locally. An event stored as `2026-09-05T04:00:00Z` in `Asia/Kolkata` must
 *      serialize as `2026-09-05T09:30:00+05:30`, and `toISOString()` would silently lose that.
 *   2. **`price` is a decimal string in rupees**, not paise. `priceCurrency` is `INR`. Emitting
 *      `149900` would advertise a ₹1,499 workshop at ₹1,49,900.
 *   3. **A `VirtualLocation` never gets `onlineUrl`.** The joining link belongs to ticket
 *      holders; the public `url` is the event page.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Dates
// ─────────────────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * ISO instant → `YYYY-MM-DDTHH:mm:ss±HH:mm` as read in `timeZone`.
 *
 * The offset is derived per instant rather than from a table, so an event on the far side of a
 * DST transition gets that day's offset instead of today's. (`Asia/Kolkata` has no DST, but
 * `timezone` is a free-text IANA column and nothing stops an organizer choosing `Europe/London`
 * for a remote session.)
 */
export function isoWithOffset(iso: string, timeZone: string): string {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);

  const p: Record<string, string> = {};
  for (const part of parts) p[part.type] = part.value;

  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second)
  );
  const offsetMinutes = Math.round((asUtc - date.getTime()) / 60_000);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);

  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${sign}${pad(
    Math.floor(abs / 60)
  )}:${pad(abs % 60)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Escaping
// ─────────────────────────────────────────────────────────────────────────────

/**
 * JSON for a `<script>` body.
 *
 * `JSON.stringify` escapes what JSON needs, which is not the same set HTML needs. An event
 * titled `</script><img onerror=…>` would otherwise close the tag and execute — the title is
 * organizer-supplied text, so this is a live injection path, not a hypothetical one.
 *
 * Each of them becomes its JSON escape sequence, which JSON.parse reads back as the
 * original character — the structured data a crawler sees is unchanged, only the byte
 * sequence the HTML parser sees is. `&` is escaped so the sequence cannot be reassembled
 * through an entity, and U+2028/U+2029 because they are legal literals in JSON but line
 * terminators in JavaScript.
 */
export function jsonLdScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// ─────────────────────────────────────────────────────────────────────────────
// The Event graph
// ─────────────────────────────────────────────────────────────────────────────

const SCHEMA = "https://schema.org";

/** Google accepts exactly these three. Anything else is dropped from the rich result. */
function availability(tier: PublicTier): string {
  switch (tier.sale.kind) {
    case "on-sale":
      return `${SCHEMA}/InStock`;
    case "not-yet":
      return `${SCHEMA}/PreOrder`;
    // A closed window and an exhausted allocation are both "you cannot buy this".
    case "closed":
    case "sold-out":
      return `${SCHEMA}/SoldOut`;
  }
}

function offer(
  tier: PublicTier,
  event: PublicEvent,
  url: string
): Record<string, unknown> {
  const validFrom = tier.salesStartAt ?? event.publishedAt;
  return {
    "@type": "Offer",
    name: tier.name,
    // Rupees as a decimal string — "1499.00", "0.00" for a free tier.
    price: paiseToRupeeInput(tier.pricePaise),
    priceCurrency: CURRENCY,
    availability: availability(tier),
    url,
    ...(validFrom ? { validFrom: isoWithOffset(validFrom, event.timezone) } : {}),
    ...(tier.salesEndAt
      ? { validThrough: isoWithOffset(tier.salesEndAt, event.timezone) }
      : {}),
  };
}

function location(event: PublicEvent, url: string): Record<string, unknown> {
  if (event.isOnline) {
    // Deliberately the public event page. `onlineUrl` is not in `PublicEvent` at all.
    return { "@type": "VirtualLocation", url };
  }

  const city = event.city ? getCity(event.city) : undefined;
  const address: Record<string, unknown> = { "@type": "PostalAddress", addressCountry: "IN" };
  if (event.venueAddress) address.streetAddress = event.venueAddress;
  if (city) {
    address.addressLocality = city.label;
    address.addressRegion = event.state ?? city.state;
  } else if (event.state) {
    address.addressRegion = event.state;
  }
  if (event.pincode) address.postalCode = event.pincode;

  return {
    "@type": "Place",
    name: event.venueName ?? city?.label ?? "Venue",
    address,
    ...(event.latitude !== null && event.longitude !== null
      ? {
          geo: {
            "@type": "GeoCoordinates",
            latitude: event.latitude,
            longitude: event.longitude,
          },
        }
      : {}),
  };
}

/**
 * `description` for both JSON-LD and the meta tags.
 *
 * Prefers the summary. `description` is markdown, so the fallback is trimmed to a single
 * paragraph's worth of plain-ish text rather than shipping `##` headings into a search result.
 */
export function eventDescription(event: {
  title: string;
  summary: string | null;
  description: string | null;
}): string {
  const raw = event.summary ?? event.description ?? "";
  const flattened = raw
    .replace(/[#*_>`\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!flattened) return `${event.title} — tickets and registration on EventsForge.`;
  return flattened.length > 300 ? `${flattened.slice(0, 297).trimEnd()}…` : flattened;
}

/**
 * The `Event` node. `canonicalUrl` is the absolute `/e/[slug]` URL — relative URLs are
 * meaningless to a crawler that reads this out of context.
 */
export function eventJsonLd(
  event: PublicEvent,
  canonicalUrl: string,
  orgUrl: string
): Record<string, unknown> {
  return {
    "@context": SCHEMA,
    "@type": "Event",
    name: event.title,
    description: eventDescription(event),
    url: canonicalUrl,
    startDate: isoWithOffset(event.startsAt, event.timezone),
    endDate: isoWithOffset(event.endsAt, event.timezone),
    eventAttendanceMode: event.isOnline
      ? `${SCHEMA}/OnlineEventAttendanceMode`
      : `${SCHEMA}/OfflineEventAttendanceMode`,
    // Only PUBLISHED events reach this page; CANCELLED ones 404 rather than rendering an
    // EventCancelled node, so there is no other value to emit here.
    eventStatus: `${SCHEMA}/EventScheduled`,
    location: location(event, canonicalUrl),
    ...(event.bannerUrl ? { image: [event.bannerUrl] } : {}),
    organizer: {
      "@type": "Organization",
      name: event.org.name,
      url: event.org.website ?? orgUrl,
    },
    performer: { "@type": "Organization", name: event.org.name },
    about: CATEGORY_LABELS[event.category],
    ...(event.tiers.length > 0
      ? { offers: event.tiers.map((t) => offer(t, event, canonicalUrl)) }
      : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// The help centre graph
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `BreadcrumbList` for a help page.
 *
 * Emitted alongside the *visible* breadcrumb, never instead of it — Google requires structured
 * breadcrumbs to reflect navigation the user can actually see, and markup describing a trail
 * that is not on the page is the kind of mismatch that earns a manual action rather than a
 * rich result.
 */
export function breadcrumbJsonLd(
  items: readonly { name: string; url: string }[]
): Record<string, unknown> {
  return {
    "@context": SCHEMA,
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

/**
 * `TechArticle` for one help article.
 *
 * **No `datePublished`.** The registry records only when an article was last touched, and a
 * fabricated publication date is worse than an absent one — it is a claim a crawler will act on
 * and nobody can verify.
 *
 * Deliberately **not** `FAQPage`: Google retired FAQ rich results for non-government and
 * non-health sites in 2023, so it earns nothing and invites a Search Console warning the first
 * time the markup and the visible copy diverge.
 */
export function helpArticleJsonLd(article: {
  title: string;
  description: string;
  url: string;
  updatedAt: string;
  sectionName: string;
  sectionUrl: string;
  siteUrl: string;
}): Record<string, unknown> {
  return {
    "@context": SCHEMA,
    "@type": "TechArticle",
    headline: article.title,
    description: article.description,
    url: article.url,
    inLanguage: "en-IN",
    dateModified: article.updatedAt,
    isPartOf: {
      "@type": "CollectionPage",
      name: article.sectionName,
      url: article.sectionUrl,
    },
    publisher: {
      "@type": "Organization",
      name: "EventsForge",
      url: article.siteUrl,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Entities: the product and its organizers
// ─────────────────────────────────────────────────────────────────────────────

/** Mirrors the `description` in `src/app/layout.tsx` metadata; keep the two in step. */
const SITE_DESCRIPTION =
  "Publish an event, sell tickets, collect custom registration details, and check attendees in at the door.";

/**
 * `Organization` + `WebSite` for the homepage, as one `@graph` so the two reference each other
 * by `@id` instead of repeating the publisher inline.
 *
 * This lets a search or answer engine resolve "EventsForge" to one entity. It states only what
 * the product can prove from its own repo: a name, a URL, a logo it serves, a description.
 * **No `sameAs`, address, phone or founding date** — a fabricated profile link or date is a
 * claim a crawler will act on and nobody can verify (same posture as the TechArticle builder's
 * missing `datePublished`). **No `SearchAction`**: the site has no search URL, and a sitelinks
 * search box pointing at nothing is a false claim.
 */
export function siteJsonLd(siteUrl: string): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, "");
  const orgId = `${base}/#organization`;
  return {
    "@context": SCHEMA,
    "@graph": [
      {
        "@type": "Organization",
        "@id": orgId,
        name: "EventsForge",
        url: base,
        description: SITE_DESCRIPTION,
        logo: {
          "@type": "ImageObject",
          url: `${base}/icons/icon-512.png`,
          width: 512,
          height: 512,
        },
      },
      {
        "@type": "WebSite",
        "@id": `${base}/#website`,
        name: "EventsForge",
        url: base,
        inLanguage: "en-IN",
        publisher: { "@id": orgId },
      },
    ],
  };
}

/**
 * `Organization` for an organizer's `/o/[orgSlug]` profile.
 *
 * `canonicalUrl` is the absolute profile URL. `name` and `about` are organizer-typed, so the
 * result must be rendered through `jsonLdScript()`. Optional fields are omitted, never emitted
 * empty. `sameAs` is the organizer's own `website` only — never a guessed social profile — and
 * `verified` and the brand colour are internal and deliberately not published.
 */
export function organizerJsonLd(
  org: {
    name: string;
    about: string | null;
    logoUrl: string | null;
    website: string | null;
  },
  canonicalUrl: string
): Record<string, unknown> {
  const about = (org.about ?? "")
    .replace(/[#*_>`\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const description = about.length > 300 ? `${about.slice(0, 297).trimEnd()}…` : about;
  return {
    "@context": SCHEMA,
    "@type": "Organization",
    "@id": `${canonicalUrl}#organization`,
    name: org.name,
    url: canonicalUrl,
    ...(description ? { description } : {}),
    ...(org.logoUrl ? { logo: org.logoUrl } : {}),
    ...(org.website ? { sameAs: [org.website] } : {}),
  };
}
