import { ExternalLink, MapPinned } from "lucide-react";
import { mapsDirectionsUrl, mapsEmbedUrl, type MapPlace } from "@/lib/maps";

/**
 * The venue, on a map.
 *
 * Renders in whichever of three states the data supports, and nothing at all for an online
 * event or a venue that has not been announced:
 *
 *   1. key set + locatable venue  → embedded preview and a directions link
 *   2. no key + locatable venue   → directions link alone
 *   3. neither                    → nothing
 *
 * State 2 is not a degraded placeholder. On a phone the directions link opens the Maps app,
 * which is what someone standing outside the wrong gate is going to use regardless of whether
 * a preview rendered above it.
 *
 * ── `referrerPolicy="strict-origin"` is load-bearing on the ticket page ──────
 *
 * This component also renders at `/t/<token>`, whose URL *is* the bearer credential for the
 * ticket. A cross-origin iframe sends a `Referer`, and the browser default
 * (`strict-origin-when-cross-origin`) already trims a cross-origin one to the bare origin — but
 * "already trims" is a default, and defaults change and can be overridden document-wide. Stating
 * `strict-origin` here means Google is sent `https://eventsforge.intelliforge.tech` and never
 * the path, whatever the surrounding policy is.
 *
 * Not `no-referrer`, which would be the obvious over-correction: Maps API keys are secured by
 * HTTP-referrer restriction, so suppressing the origin entirely breaks the very control that
 * makes a public key safe. The origin is exactly what must be sent, and exactly what must not
 * be exceeded.
 */
export function VenueMap({ place, title }: { place: MapPlace; title: string }) {
  const embed = mapsEmbedUrl(place);
  const directions = mapsDirectionsUrl(place);

  if (!directions) return null;

  return (
    <div className="space-y-2">
      {embed ? (
        <div className="overflow-hidden rounded-[var(--radius-base)] border border-[var(--line)]">
          <iframe
            src={embed}
            // Labelled by the venue, not the event: an event title runs to a full sentence
            // ("Alumni Outskill Hyderabad Event August 8th 2pm to 5pm IST at…") and a screen
            // reader announces the frame label in full before the user can move past it.
            title={`Map showing ${place.venueName ?? title}`}
            // Lazy so a third-party frame is not on the critical path of a page whose job is to
            // sell a ticket; the map sits well below the fold on mobile.
            loading="lazy"
            referrerPolicy="strict-origin"
            allowFullScreen
            className="block h-52 w-full border-0 sm:h-64"
          />
        </div>
      ) : null}

      <a
        href={directions}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--forge)] underline-offset-4 hover:underline"
      >
        <MapPinned aria-hidden="true" className="size-4" />
        Get directions
        <ExternalLink aria-hidden="true" className="size-3.5" />
      </a>
    </div>
  );
}
