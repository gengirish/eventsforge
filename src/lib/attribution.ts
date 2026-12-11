import { z } from "zod";

/**
 * Order attribution: which link brought a booking. The one definition, shared by the browser
 * capture (`attribution-capture.tsx`, `checkout-form.tsx`) and the server (`checkoutHoldSchema`,
 * `createPendingOrder()`), because the two must normalise identically or the "Bookings by
 * source" breakdown shows two rows for one image code. See PLAN-ORDER-ATTRIBUTION.md.
 *
 * Pure and client-safe: no Prisma, no I/O, no `window`. Callers pass the URL and referrer in.
 *
 * **Advisory data, never a gate.** Nothing here can fail: every function returns `null` for
 * input it does not like, and `attributionSchema` drops a malformed payload instead of
 * rejecting the request (plan D2). A buyer must never lose a seat because a link was mangled
 * somewhere between Instagram and the checkout.
 */

/** The query parameters read, mapped to the `Order` columns they land in. */
export const ATTRIBUTION_PARAMS = {
  utm_source: "utmSource",
  utm_medium: "utmMedium",
  utm_campaign: "utmCampaign",
  utm_content: "utmContent",
  utm_term: "utmTerm",
} as const;

export type UtmKey = (typeof ATTRIBUTION_PARAMS)[keyof typeof ATTRIBUTION_PARAMS];
export type AttributionKey = UtmKey | "referrerHost";

/**
 * Every key present, `null` meaning "not known". The shape `Order` stores, so
 * `attributionColumns()` can spread it straight into a Prisma write.
 */
export type Attribution = Record<AttributionKey, string | null>;

/** Column widths — `VarChar(100)` / `VarChar(255)` in the schema back these. */
export const UTM_VALUE_MAX = 100;
export const REFERRER_HOST_MAX = 255;
/** Anything longer than this is not a tag somebody typed; it is dropped, not truncated. */
const RAW_VALUE_LIMIT = 2000;

/** `sessionStorage` key the capture writes and checkout reads. */
export const ATTRIBUTION_STORAGE_KEY = "ef:attr";

const UTM_KEYS = Object.values(ATTRIBUTION_PARAMS) as UtmKey[];

export const EMPTY_ATTRIBUTION: Attribution = {
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  utmContent: null,
  utmTerm: null,
  referrerHost: null,
};

/**
 * Trim, strip control and invisible format characters (a zero-width space copied out of a chat
 * app is the usual one), collapse whitespace, cap at `max` code points. **Case is kept** (plan
 * D7) so the dashboard shows `IMG-07` exactly as it is printed on the poster; reports group on
 * `lower()` instead. Returns `null` for anything that is not a non-empty string.
 *
 * The cap counts code points, not UTF-16 units, because that is what Postgres `VarChar(n)`
 * counts, and slicing a string by units can split a surrogate pair into garbage.
 */
export function normalizeAttributionValue(raw: unknown, max: number = UTM_VALUE_MAX): string | null {
  if (typeof raw !== "string" || raw.length > RAW_VALUE_LIMIT) return null;
  const cleaned = raw
    // \p{Cs} under the `u` flag matches only a LONE surrogate (a well-formed pair is one code
    // point). A lone one survives JSON.stringify as `\ud800`, which the database driver can
    // refuse — the one input that could otherwise turn attribution into a failed hold (D2).
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const capped = Array.from(cleaned).slice(0, max).join("").trim();
  return capped || null;
}

/**
 * The referring site's host, lowercased, or `null` for a same-origin, non-http(s), empty or
 * unparseable referrer. **Never the path or query** (plan D6): a full referrer can carry another
 * site's query string, and the host alone is what tells an organizer "came from Instagram".
 */
export function referrerHostOf(referrer: string | null | undefined, selfOrigin?: string | null): string | null {
  if (!referrer) return null;
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (selfOrigin) {
    try {
      if (new URL(selfOrigin).host === url.host) return null;
    } catch {
      // An unparseable self origin cannot match anything; fall through.
    }
  }
  return normalizeAttributionValue(url.hostname.toLowerCase(), REFERRER_HOST_MAX);
}

/** True when at least one field carries a value. */
export function hasAttribution(a: Partial<Attribution> | null | undefined): a is Attribution {
  if (!a) return false;
  return (Object.keys(EMPTY_ATTRIBUTION) as AttributionKey[]).some((k) => Boolean(a[k]));
}

/** True when at least one `utm_*` field carries a value — the referrer alone does not count. */
export function hasUtm(a: Partial<Attribution> | null | undefined): boolean {
  if (!a) return false;
  return UTM_KEYS.some((k) => Boolean(a[k]));
}

/**
 * The UTM tags on a URL's query string, or `null` when it carries none. Click ids (`fbclid`,
 * `gclid`, `igsh`, …) are not read at all (plan D5). `URLSearchParams` decodes `%xx` and `+`.
 */
export function utmFromSearch(search: string | null | undefined): Attribution | null {
  if (!search) return null;
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const out: Attribution = { ...EMPTY_ATTRIBUTION };
  for (const [param, key] of Object.entries(ATTRIBUTION_PARAMS) as [string, UtmKey][]) {
    out[key] = normalizeAttributionValue(params.get(param));
  }
  return hasUtm(out) ? out : null;
}

/**
 * What a landing should store, given what the session already holds — or `null` for "leave
 * storage as it is". The whole of plan D4 (last non-empty touch within the session):
 *
 *   - a tagged URL **replaces** whatever is stored, carrying this landing's referrer host;
 *   - an untagged landing from an external site is recorded **only if nothing is stored**, so a
 *     buyer who arrived on a tagged link and then wandered in from a search result is still
 *     credited to the post;
 *   - an untagged, same-origin or direct landing changes nothing.
 */
export function nextStoredAttribution(
  stored: Attribution | null,
  landing: { search: string; referrer: string; selfOrigin: string }
): Attribution | null {
  const referrerHost = referrerHostOf(landing.referrer, landing.selfOrigin);
  const tagged = utmFromSearch(landing.search);
  if (tagged) return { ...tagged, referrerHost };
  if (referrerHost && !hasAttribution(stored)) return { ...EMPTY_ATTRIBUTION, referrerHost };
  return null;
}

/**
 * Reads a stored or posted value back into a clean `Attribution`, re-normalising every field.
 * Used on both sides: the browser re-reads `sessionStorage` (which anything on the origin can
 * write), and the server must never trust what the browser sent.
 */
export function parseAttribution(raw: unknown): Attribution | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: Attribution = {
    utmSource: normalizeAttributionValue(r.utmSource),
    utmMedium: normalizeAttributionValue(r.utmMedium),
    utmCampaign: normalizeAttributionValue(r.utmCampaign),
    utmContent: normalizeAttributionValue(r.utmContent),
    utmTerm: normalizeAttributionValue(r.utmTerm),
    referrerHost: normalizeAttributionValue(r.referrerHost, REFERRER_HOST_MAX),
  };
  return hasAttribution(out) ? out : null;
}

/**
 * The `attribution` field of `checkoutHoldSchema`. **It cannot fail**: anything malformed (a
 * number, an array, a 10 kB string) parses to `null` and the hold goes ahead without it.
 * Unknown keys are ignored.
 */
export const attributionSchema = z
  .unknown()
  .transform((raw) => parseAttribution(raw))
  .catch(null);

/** All six columns, `null` where unknown — spread into `tx.order.create({ data })`. */
export function attributionColumns(a: Attribution | null | undefined): Attribution {
  return a ? { ...EMPTY_ATTRIBUTION, ...parseAttribution(a) } : { ...EMPTY_ATTRIBUTION };
}

/**
 * One line for the order page: `instagram · social · launch · IMG-07`, or `via l.instagram.com`
 * when only the referrer is known, or `null` when there is nothing to show.
 */
export function formatAttribution(a: Partial<Attribution> | null | undefined): string | null {
  if (!a) return null;
  const parts = UTM_KEYS.map((k) => a[k]).filter((v): v is string => Boolean(v));
  if (parts.length) return parts.join(" · ");
  return a.referrerHost ? `via ${a.referrerHost}` : null;
}

/**
 * The orders-list filter value meaning "this column is empty" (`?content=~`). The "Bookings by
 * source" card groups on (source, content) INCLUDING the empty side, so a row with a source and
 * no image code must drill down to exactly those orders, not to every order with that source.
 * A tag value of exactly `~` is not something anyone types; if one ever arrives it is simply
 * unfilterable from the card, never wrongly filtered.
 */
export const ATTRIBUTION_FILTER_NONE = "~";

/**
 * Escapes a value for a Prisma `{ equals, mode: "insensitive" }` filter, which Postgres runs as
 * `ILIKE $1` — so an unescaped `_` or `%` in an image code (`IMG_07`) is a wildcard and matches
 * `IMGx07` too. Backslash is ILIKE's default escape character.
 */
export function escapeIlike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** CSV header cells, in column order. Both exports use these so the files agree. */
export const ATTRIBUTION_CSV_HEADER = [
  "UTM source",
  "UTM medium",
  "UTM campaign",
  "UTM content",
  "UTM term",
  "Referrer",
] as const;

/**
 * Raw CSV values in `ATTRIBUTION_CSV_HEADER` order, `""` for unknown. **Not encoded** — the
 * caller must pass each through `csvCell()`: anyone can craft a link, so `utm_content==HYPERLINK(…)`
 * is attacker-typed text headed for an organizer's spreadsheet.
 */
export function attributionCsvValues(a: Partial<Attribution> | null | undefined): string[] {
  return [
    a?.utmSource ?? "",
    a?.utmMedium ?? "",
    a?.utmCampaign ?? "",
    a?.utmContent ?? "",
    a?.utmTerm ?? "",
    a?.referrerHost ?? "",
  ];
}
