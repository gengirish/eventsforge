/**
 * Keep a copy of this scanner page in the service worker's cache, so a reload with no signal
 * opens the scanner instead of `/offline`.
 *
 * `public/sw.js` already keeps every scanner page it sees navigated to. This covers the path it
 * cannot see: signing in at `/scan` and being sent here by a client-side `router.replace()`,
 * which fetches an RSC payload, not the HTML document a reload asks for. Without this, the first
 * offline reload after signing in — the exact moment a door loses signal — landed on `/offline`.
 *
 * The page renders no server data and the credential lives in the client's own storage, so the
 * cached document is exactly as good as a fresh one.
 *
 * **`SCAN_PAGE_CACHE` must equal the name in `public/sw.js`**, which cannot import it;
 * `tests/unit/offline-shell.test.ts` reads that file and fails if they drift.
 */
export const SCAN_PAGE_CACHE = "ef-scan-pages-v1";

export async function warmScannerPage(eventId: string): Promise<void> {
  if (typeof window === "undefined" || !("caches" in window)) return;
  if (!navigator.onLine) return;
  try {
    const cache = await caches.open(SCAN_PAGE_CACHE);
    const url = new URL(`/scan/${encodeURIComponent(eventId)}`, window.location.origin).toString();
    const response = await fetch(url, { credentials: "same-origin", cache: "no-store" });
    if (response.ok) await cache.put(url, response);
  } catch {
    // Best effort. A failed warm leaves the previous copy (or none) in place, which is the
    // behaviour this replaces — never worse.
  }
}
