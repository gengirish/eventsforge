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
