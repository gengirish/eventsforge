import type { Metadata } from "next";
import { unstable_rethrow } from "next/navigation";

/**
 * Metadata must never be the reason a page cannot render.
 *
 * `generateMetadata` runs *outside* the React tree, so a throw inside it is not caught by any
 * `error.tsx` boundary — it aborts the whole response and Next serves its own bare 500. That is
 * what a buyer saw on 2026-08-20 when the Neon compute quota was exhausted:
 *
 *     Application error: a server-side exception has occurred
 *     while loading eventsforge.intelliforge.tech. Digest: 4227342853
 *
 * `/e/[slug]`, `/o/[orgSlug]` and `/t/[token]` all resolve their metadata from the same DB
 * loader the page body uses, so a database outage killed the response before the page component
 * was ever invoked. Adding `src/app/error.tsx` alone did **not** fix it, and the local repro
 * against the still-quota-blocked database is what proved it: the boundary was never reached.
 *
 * So the rule is: a metadata build may degrade, and a page body may throw. Wrapping the build
 * hands the failure back to the page, where the boundary can present it in the product's own
 * voice.
 *
 * **`unstable_rethrow` is load-bearing, not defensive dressing.** `notFound()` and `redirect()`
 * are implemented by *throwing*. A bare `catch` here would swallow a redirect and answer 200
 * with placeholder metadata for a page that was supposed to send the visitor to `/sign-in` —
 * turning a control-flow signal into a silent wrong page. `unstable_rethrow` re-throws exactly
 * Next's internal signals and lets everything else through to the fallback.
 */

/**
 * What a page advertises when its own description cannot be loaded.
 *
 * **`noindex` is the whole point.** A crawler that arrives during an outage must not be handed
 * a 200-shaped placeholder to cache against a real event URL. The page body still throws, so
 * the response is a 5xx and Google retries later with the real title intact — but the metadata
 * has to agree, because an indexable placeholder is how a live event ends up in search results
 * titled "EventsForge".
 *
 * Deliberately not "Event not found": that is a *different* answer, it is already returned when
 * a loader legitimately resolves `null`, and conflating an outage with a 404 is how an indexed
 * event URL gets retired by a bad afternoon.
 */
export const METADATA_UNAVAILABLE: Metadata = {
  title: "EventsForge",
  robots: { index: false, follow: false },
};

/**
 * Run a `generateMetadata` body, degrading to {@link METADATA_UNAVAILABLE} if it throws.
 *
 * `label` names the surface in the log line — the throw is swallowed here, so this console
 * entry is the only trace that metadata degraded rather than resolved. The page's own failure
 * is logged separately by the error boundary.
 */
export async function metadataOrUnavailable(
  label: string,
  build: () => Promise<Metadata>
): Promise<Metadata> {
  try {
    return await build();
  } catch (err) {
    unstable_rethrow(err);
    console.error(`[metadata] ${label} could not be resolved; serving noindex placeholder`, err);
    return METADATA_UNAVAILABLE;
  }
}
