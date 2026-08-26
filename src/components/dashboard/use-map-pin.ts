"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { parseMapsLocation } from "@/lib/maps";
import type { ResolveMapLinkDto } from "@/app/api/events/resolve-map-link/route";

/**
 * A pasted Google Maps pin: parsed as you type, with the one server round trip a short link
 * needs.
 *
 * Extracted from `event-form.tsx` when `event-composer.tsx` became a second caller. It belongs
 * on CLAUDE.md's "exactly one definition" list for the same reason the others do — the value is
 * entirely in the *distinction* it draws between a short link and a string that simply carries
 * no coordinates. Those two need opposite advice ("open it, then copy the address bar" vs
 * "paste a Maps link"), a second copy will collapse them into one generic error the first time
 * somebody tidies it, and an organizer sent round that loop twice pins the wrong gate.
 *
 * The parse is offline and runs on every keystroke. Geocoding an address would be a billed call
 * and a network dependency on submit; reading numbers already present in a pasted URL is
 * neither.
 */
export type MapPinFeedback = { tone: "ok" | "warn"; message: string };

export function useMapPin({
  value,
  onChange,
  disabled = false,
}: {
  /** What the organizer typed. Kept as typed — this hook never rewrites the field under them. */
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}) {
  const router = useRouter();
  const [resolving, setResolving] = useState(false);

  /** `null` when the field is empty, which is the ordinary case and not an error — the address
   * text still works, it is just less precise. */
  const pin = useMemo(() => (value.trim() ? parseMapsLocation(value) : null), [value]);

  const feedback = useMemo((): MapPinFeedback | null => {
    if (!pin) return null;
    if (pin.ok) {
      return {
        tone: "ok",
        message: `Pin read: ${pin.latitude}, ${pin.longitude} — attendees get directions to this exact point.`,
      };
    }
    if (pin.reason === "SHORTLINK") {
      return {
        tone: "warn",
        message:
          "That is a short link, and it does not carry the location. Open it once, then copy the full address from the browser bar.",
      };
    }
    return {
      tone: "warn",
      message: "No coordinates in that. Paste a Google Maps link, or type latitude, longitude.",
    };
  }, [pin]);

  /** True only for the one failure a button can fix. */
  const canResolve = Boolean(pin && !pin.ok && pin.reason === "SHORTLINK");

  /**
   * Expands a `maps.app.goo.gl` short link server-side (SSRF surface, so it is a route rather
   * than something done in a component) and writes the coordinates back as `lat, lng`. That is
   * a deliberate, one-time overwrite the organizer asked for by pressing a button — distinct
   * from the promise above that the field never rewrites itself *under* them.
   */
  async function resolve() {
    if (resolving || disabled) return;
    const url = value.trim();
    if (!url) return;

    setResolving(true);
    const res = await api.post<ResolveMapLinkDto>("/api/events/resolve-map-link", { url });
    setResolving(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      toast.error(res.error);
      return;
    }

    if (res.data.status === "OK") {
      onChange(`${res.data.latitude}, ${res.data.longitude}`);
      toast.success("Pin resolved");
    } else {
      // Reached most often by a `share.google` link shared from the local panel in Google
      // *Search* rather than from Maps: it expands to `google.com/search?…&kgmid=…`, which names
      // the place but carries no coordinates. "Paste the full address" was the whole message
      // here and is the wrong next step for that — the fix is to open the place in Maps, where
      // the address bar does carry them.
      toast.error(
        "That link expanded, but carried no location. Open the place in Google Maps, then copy the URL from the address bar — or type latitude, longitude."
      );
    }
  }

  /** What to send as `latitude` / `longitude`. Null when the field is empty or unparseable, so
   * clearing the pin genuinely clears it rather than leaving whichever coordinates saved last. */
  const coords = {
    latitude: pin?.ok ? pin.latitude : null,
    longitude: pin?.ok ? pin.longitude : null,
  };

  return { pin, feedback, canResolve, resolving, resolve, coords };
}
