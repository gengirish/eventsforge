import type { NextRequest } from "next/server";
import { z } from "zod";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { parseMapsLocation } from "@/lib/maps";
import { expandMapsShortLink } from "@/lib/maps-resolve";

/**
 * POST /api/events/resolve-map-link — expand a `maps.app.goo.gl` short link and read the
 * coordinates out of what it redirects to. MANAGER+.
 *
 * `parseMapsLocation()` (`src/lib/maps.ts`) already reports a short link as its own outcome
 * (`reason: "SHORTLINK"`) rather than a failure, because a phone's Share button produces exactly
 * this and the fix an organizer needs is completely different from "that is not a map link". This
 * route is that fix: it is the one place in the app allowed to make the outbound request, because
 * it is the one place that can rate-limit and authorize it.
 *
 * The request/response schema is defined locally rather than in `src/lib/validations.ts` — this
 * route's whole body is one URL string, and it is not shared with any client-side form validation
 * the way the rest of that file is.
 */

const resolveMapLinkSchema = z.object({
  url: z.string().trim().min(1, "Paste a Google Maps link").max(2048),
});

/** Mirrors `ParsedPin` but adds the expanded URL, which the form has no other way to show. */
export type ResolveMapLinkDto =
  | { status: "OK"; latitude: number; longitude: number; expandedUrl: string }
  | { status: "NO_COORDINATES"; expandedUrl: string };

const RESOLVE_LIMIT = 20;
const RESOLVE_WINDOW_MS = 60_000;

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  // Authorization only — this route persists nothing. The resolved coordinates are written by
  // the organizer's subsequent PATCH/POST to /api/events, exactly like a pasted long URL already
  // is, so there is no `session.orgId` for this handler to scope a query on.
  await requireRole("MANAGER");

  // This route makes an outbound request on the caller's behalf, unlike an ordinary write —
  // rate-limited like every public POST, keyed on IP because the harm (driving outbound
  // requests through our server) scales with request volume, not with who is signed in.
  const allowed = await rateLimitAsync(
    `resolve-map-link:${getClientIp(req)}`,
    RESOLVE_LIMIT,
    RESOLVE_WINDOW_MS
  );
  if (!allowed) return apiError("Too many requests. Try again in a minute.", 429);

  const raw = await req.json().catch(() => null);
  const parsed = resolveMapLinkSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(parsed.error.issues[0]?.message ?? "Paste a Google Maps link", 400);
  }

  const expanded = await expandMapsShortLink(parsed.data.url);
  if (!expanded.ok) {
    switch (expanded.reason) {
      case "HOST_NOT_ALLOWED":
        return apiError("That does not look like a Google Maps link", 400);
      case "TOO_MANY_REDIRECTS":
        return apiError("That link redirected too many times to follow", 400);
      case "NETWORK_ERROR":
        return apiError("Could not reach Google Maps. Try again.", 502);
      case "INVALID_URL":
        return apiError("That is not a valid link", 400);
    }
  }

  const pin = parseMapsLocation(expanded.url);
  if (!pin.ok) {
    // Not a failure of this route — the link expanded fine, it just did not carry coordinates
    // (e.g. it pointed at a search result rather than a place). The form tells the organizer to
    // fall back to typing lat/lng, using the same sentence it already has for that case.
    return apiOk<ResolveMapLinkDto>({ status: "NO_COORDINATES", expandedUrl: expanded.url });
  }

  return apiOk<ResolveMapLinkDto>({
    status: "OK",
    latitude: pin.latitude,
    longitude: pin.longitude,
    expandedUrl: expanded.url,
  });
});
