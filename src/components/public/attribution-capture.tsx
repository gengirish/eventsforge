"use client";

import { useEffect } from "react";
import {
  ATTRIBUTION_STORAGE_KEY,
  nextStoredAttribution,
  parseAttribution,
  type Attribution,
} from "@/lib/attribution";

/**
 * Remembers which link brought this visitor, for the length of the browser session.
 *
 * **Browser-only, never from `searchParams`** (PLAN-ORDER-ATTRIBUTION.md D3). `/e/[slug]` is ISR;
 * reading `searchParams` in the page, or `useSearchParams()` here, would make every tagged link a
 * cache miss. This reads `window.location` inside an effect, so the cached HTML is identical for
 * `/e/x` and `/e/x?utm_source=instagram`.
 *
 * Mounted on `/e/[slug]` and `/o/[orgSlug]` only — not the root layout, which would also run on
 * `/dashboard` and `/scan`. The rule itself (what overwrites what) is `nextStoredAttribution()`.
 */

/** What `sessionStorage` holds, or `null`. Storage throws in Safari private mode and some in-app
 * browsers, and anything on the origin can write it, so the value is re-normalised. */
export function readStoredAttribution(): Attribution | null {
  try {
    const raw = window.sessionStorage.getItem(ATTRIBUTION_STORAGE_KEY);
    return raw ? parseAttribution(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function liveLanding() {
  return {
    search: window.location.search,
    referrer: document.referrer,
    selfOrigin: window.location.origin,
  };
}

/**
 * The attribution to send with a hold: the same rule the capture applies, run again at submit
 * time against the live address bar. A visitor whose storage is disabled is therefore still
 * attributed from the URL they are on. Call from an event handler, never during render.
 */
export function readCheckoutAttribution(): Attribution | null {
  const stored = readStoredAttribution();
  try {
    return nextStoredAttribution(stored, liveLanding()) ?? stored;
  } catch {
    return stored;
  }
}

export function AttributionCapture() {
  useEffect(() => {
    try {
      const next = nextStoredAttribution(readStoredAttribution(), liveLanding());
      if (next) {
        window.sessionStorage.setItem(
          ATTRIBUTION_STORAGE_KEY,
          JSON.stringify({ ...next, at: new Date().toISOString() })
        );
      }
    } catch {
      // Storage disabled or full: attribution is advisory, and checkout re-reads the URL.
    }
  }, []);
  return null;
}
