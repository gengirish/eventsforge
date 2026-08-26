/**
 * Google Maps URL construction. Pure — no client, no fetch, no key required to be useful.
 *
 * ── Two tiers, because only one of them costs anything to set up ─────────────
 *
 * **Directions links always work.** `https://www.google.com/maps/dir/?api=1&destination=…` is
 * Google's documented *Maps URLs* scheme: no API key, no quota, and on a phone it hands off to
 * the installed Maps app rather than the web. That is the thing an attendee actually wants at
 * 6pm on the day, so it is never gated behind configuration.
 *
 * **The embedded preview needs `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`.** That is the Maps Embed API,
 * which is official and unmetered for `place` embeds but requires a Cloud project. Per the
 * house convention (`isXConfigured()`), absence is not an error: `mapsEmbedUrl()` returns
 * `null` and the caller renders the address and the directions link alone. The app boots and
 * every event page works with the key unset.
 *
 * ── Why the key is `NEXT_PUBLIC_` and that is not a leak ─────────────────────
 *
 * The key travels in an iframe `src`, so it is public by construction — there is no variant of
 * this that hides it. Google's answer is an HTTP-referrer restriction on the key itself, which
 * is what makes a copied key useless on another origin. Restrict it to the production host (and
 * `localhost` for development) in the Cloud console; an unrestricted Maps key is the actual
 * mistake, not a visible one.
 *
 * That restriction is also why the iframe must send *some* referrer. See `venue-map.tsx` for
 * why it sends exactly the origin and never the path.
 */

/** Everything the map needs, in the shape both the event page and the ticket page already hold. */
export type MapPlace = {
  isOnline: boolean;
  venueName: string | null;
  venueAddress: string | null;
  /** Display label, already resolved through `getCity()` — not the slug. */
  cityLabel?: string | null;
  state?: string | null;
  pincode?: string | null;
  latitude?: number | null;
  longitude?: number | null;
};

export function isMapsConfigured(): boolean {
  return Boolean(process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY);
}

/**
 * The `q` parameter shared by the embed and the directions link.
 *
 * Coordinates win when both are present — an address string is resolved by Google's geocoder
 * and can land on the wrong "MG Road", while a lat/lng is the pin the organizer chose.
 *
 * Note the explicit `!= null` rather than a truthiness check: latitude 0 is a real latitude,
 * and `if (place.latitude)` would silently drop every venue on the equator into the text
 * branch. The same trap applies to longitude 0, which runs through Greenwich.
 */
export function venueQuery(place: MapPlace): string | null {
  if (place.isOnline) return null;

  const { latitude: lat, longitude: lng } = place;
  if (lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
    return `${lat},${lng}`;
  }

  const text = [place.venueName, place.venueAddress, place.cityLabel, place.state, place.pincode]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
    .join(", ");

  return text || null;
}

/**
 * Maps Embed API URL, or `null` when the key is unset or the event has no locatable venue.
 *
 * `place` mode rather than `search`: it drops a single pin on the resolved location instead of
 * rendering a result list, which is what a venue is.
 */
export function mapsEmbedUrl(place: MapPlace): string | null {
  const key = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;
  if (!key) return null;

  const q = venueQuery(place);
  if (!q) return null;

  return `https://www.google.com/maps/embed/v1/place?key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&zoom=15`;
}

/**
 * Turn-by-turn directions to the venue. Keyless, so this is available on every event that has
 * an address at all — including when the embed is not configured.
 */
export function mapsDirectionsUrl(place: MapPlace): string | null {
  const q = venueQuery(place);
  if (!q) return null;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(q)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading a dropped pin
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Coordinates pulled out of whatever an organizer pasted.
 *
 * **Why this exists.** `venueQuery()` above already prefers `latitude,longitude` over the address
 * text, because a typed venue name is a search string and Google resolves it to whatever it
 * thinks you meant — which for "Artillery Centre" is not necessarily the gate your attendees
 * should walk to. The accurate path was reachable from the database and the API and from nowhere
 * a human could touch: the event form had no coordinate inputs at all. This is the parser that
 * closes that, so pasting a pin is as easy as typing a name and strictly more precise.
 *
 * Deliberately pure and offline. Resolving an address to coordinates is a billed Geocoding call
 * and a network dependency on a form submit; reading numbers that are *already in the URL* is
 * neither, and it keeps the "directions link is keyless and always renders" property this module
 * is built around.
 */
export type ParsedPin =
  | { ok: true; latitude: number; longitude: number }
  /** A short link. It carries no coordinates — only the server it redirects to knows them. */
  | { ok: false; reason: "SHORTLINK" }
  | { ok: false; reason: "NO_COORDINATES" };

/**
 * The share links Google's own Share buttons produce. None of them carries coordinates; only
 * the server they redirect to knows where they point.
 *
 * `share.google/…` is the newest and the reason this is a list rather than one pattern. It is
 * Google's **generic** shortener, not a Maps-specific one: the same host wraps a Maps place
 * (which expands to a URL carrying `!3d`/`!4d`) *and* the local panel in Google Search (which
 * expands to `google.com/search?…&kgmid=…` and carries no coordinates at all — verified against
 * a real one). So the host cannot tell us whether a pin is in there, and guessing either way is
 * wrong: treating it as `NO_COORDINATES` hides the Resolve button from links that would have
 * worked, which is exactly how an organizer ends up with no pin and a generic error.
 *
 * Reporting it as a short link and letting `resolveMapsShortLink()` find out is the honest
 * answer — the resolver already reports "expanded, but carried no coordinates" as its own case.
 */
const SHORT_LINK = /(?:maps\.app\.goo\.gl|goo\.gl\/maps|share\.google)\//i;

/**
 * Latitude then longitude, the order every Google URL uses. Bounded here rather than only in Zod
 * so an impossible pair is refused at the point of paste, where the organizer can still see what
 * they pasted.
 *
 * **A transposed pair is NOT detectable this way, and pretending otherwise would be worse than
 * saying so.** Swapping an Indian venue's coordinates gives `78.4867, 17.385` — a latitude in
 * Svalbard and a longitude in the Indian Ocean. Both are inside the valid ranges. What guards
 * against it is the form echoing the parsed numbers back before they are saved; a plausibility
 * check against the event's own city is the honest fix if that ever proves insufficient.
 */
function coords(lat: number, lng: number): ParsedPin {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { ok: false, reason: "NO_COORDINATES" };
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { ok: false, reason: "NO_COORDINATES" };
  }
  // Six decimals is ~11cm. More is noise, and it makes the stored value look more precise than
  // the pin ever was.
  return { ok: true, latitude: round6(lat), longitude: round6(lng) };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Pull coordinates out of a Google Maps link, or accept a bare `lat, lng`.
 *
 * The forms below are the ones Google actually emits, in the order they are worth trying:
 *
 *   1. `!3d<lat>!4d<lng>`   — the place record inside a full desktop URL. The most trustworthy,
 *                             because it is the *place's* location rather than the map's centre.
 *   2. `@<lat>,<lng>,17z`   — the viewport centre. Present on nearly every desktop URL, and close
 *                             enough, but it moves when the user pans before copying.
 *   3. `?q=` / `?query=` / `?destination=` — set when a link was built for a specific point.
 *   4. a bare `17.385, 78.486` typed or pasted by hand.
 *
 * A short link is reported as its own case rather than as a failure, because the fix an organizer
 * needs ("open it, then copy the address bar") is completely different from "that is not a map
 * link". Following the redirect ourselves would work and is deliberately not done here: it puts
 * an outbound request to Google on a form submit, and this module's whole posture is that the
 * map is optional and the directions link must never depend on a network call of ours.
 */
export function parseMapsLocation(input: string): ParsedPin {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: "NO_COORDINATES" };

  if (SHORT_LINK.test(raw)) return { ok: false, reason: "SHORTLINK" };

  // 1. The place record.
  const place = raw.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (place) return coords(Number(place[1]), Number(place[2]));

  // 2. The viewport centre.
  const at = raw.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (at) return coords(Number(at[1]), Number(at[2]));

  // 3. An explicit query point. `loc:` is a legacy prefix Google still accepts.
  const query = raw.match(/[?&](?:q|query|destination|ll)=(?:loc:)?(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/i);
  if (query) return coords(Number(query[1]), Number(query[2]));

  // 4. Typed by hand. Anchored, so a stray number inside prose is not mistaken for a location.
  const bare = raw.match(/^(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (bare) return coords(Number(bare[1]), Number(bare[2]));

  return { ok: false, reason: "NO_COORDINATES" };
}
