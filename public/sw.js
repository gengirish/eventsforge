/**
 * EventsForge service worker.
 *
 * Hand-written rather than generated. A Workbox build would be more code and more magic for
 * three rules, and the rules here are unusual enough that the generated defaults would be
 * wrong — in particular, **a ticket page must never be served stale to the wrong person**, and
 * **no API response that changes money or admission may be cached at all**.
 *
 * ── What is cached, and why each one ──────────────────────────────────────────
 *
 * 1. **The app shell** — precached on install so `/scan` opens with no network at all. A door
 *    with no signal is the normal case, not the edge case.
 *
 * 2. **Ticket pages (`/t/<token>`)** — stale-while-revalidate. An attendee standing in a queue
 *    with one bar needs their QR *now*; a version from ten minutes ago is correct in every way
 *    that matters, because the QR payload is derived from the ticket id and does not rotate.
 *    Caching these is why "screenshot it" stops being the only advice.
 *
 * 3. **Static assets** — cache-first. Immutable, hashed filenames.
 *
 * 4. **Scanner pages (`/scan/<eventId>`)** — network-first, but every good response is kept and
 *    served when the network is gone. Until 2026-12-09 these fell through to `/offline` on a
 *    reload with no signal — a door phone whose tab was evicted, or that a volunteer refreshed,
 *    lost the scanner while its attendee list sat intact in IndexedDB. The page renders no server
 *    data and enforces no server-side auth (the credential is the PIN token in the client's own
 *    storage), so a cached copy is exactly as good as a fresh one. The scanner screen also warms
 *    this cache itself (`src/components/scan/offline-shell.ts`), because the usual way in — sign
 *    in at `/scan`, then a client-side redirect — never makes a navigation this worker could
 *    keep. The cache name is shared with that file; `tests/unit/offline-shell.test.ts` pins it.
 *
 * ── What is never cached ─────────────────────────────────────────────────────
 *
 * Every `/api/*` request. Check-in is a conditional UPDATE whose whole purpose is to be
 * authoritative about a race — a cached 200 would tell a volunteer someone is admitted when
 * the server never saw it. Checkout, holds and payments are the same class of thing. The
 * scanner's own offline behaviour is a *queue* it manages in IndexedDB, not a cached response.
 *
 * Meal redemption (`POST /api/coupons/[id]/redeem`) is the same latch and the same rule, and it
 * is worth stating separately because it is the one where caching looks harmless. It is not: a
 * cached "not yet redeemed" hands out a second dinner, and unlike a double entry there is
 * nothing left to recover. Both are POSTs and would be skipped by the method guard below
 * anyway — the `/api/` rule is the belt to that pair of braces, and it is what keeps a future
 * GET (`/manifest`, `/manifest/delta`) from being served from a cache that predates a refund.
 */

const VERSION = "v1";
const SHELL_CACHE = `ef-shell-${VERSION}`;
const TICKET_CACHE = `ef-tickets-${VERSION}`;
const ASSET_CACHE = `ef-assets-${VERSION}`;
const SCAN_PAGE_CACHE = `ef-scan-pages-${VERSION}`;

/**
 * Precached on install. Deliberately short: `/scan` and the offline fallback are what must
 * work with no network. Everything else is opportunistic.
 */
const SHELL = ["/scan", "/offline"];

/**
 * Precached alongside the shell, into the *asset* cache so the `cacheFirst` handler finds it.
 *
 * The decoder binary is the scanner's other half: the shell renders without a network and then
 * cannot read a single QR if this had to be fetched on camera start. Precaching it is what
 * makes "sign in once with signal, then work offline" literally true.
 */
const SHELL_ASSETS = ["/zxing_reader.wasm"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // `reload` bypasses the HTTP cache — otherwise a stale shell can be precached at the
      // exact moment a deploy was meant to replace it.
      await Promise.allSettled(SHELL.map((url) => cache.add(new Request(url, { cache: "reload" }))));

      // Best-effort: a missing wasm must not fail the whole install and leave the door with no
      // service worker at all. `cacheFirst` will still populate it on the first online scan.
      const assets = await caches.open(ASSET_CACHE);
      await Promise.allSettled(
        SHELL_ASSETS.map((url) => assets.add(new Request(url, { cache: "reload" })))
      );

      // Take over immediately. A door app that needs a second visit to start working offline
      // has failed at the one moment it was installed for.
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, TICKET_CACHE, ASSET_CACHE, SCAN_PAGE_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  );
});

/** Ticket pages are the one HTML route worth keeping a copy of. */
function isTicketPage(url) {
  return url.origin === self.location.origin && /^\/t\/[^/]+\/?$/.test(url.pathname);
}

/** `/scan/<eventId>` — the door scanner for one event. Not `/scan` itself, which is precached. */
function isScannerPage(url) {
  return url.origin === self.location.origin && /^\/scan\/[^/]+\/?$/.test(url.pathname);
}

function isStaticAsset(url) {
  return (
    url.origin === self.location.origin &&
    (url.pathname.startsWith("/_next/static/") ||
      url.pathname.startsWith("/icons/") ||
      url.pathname === "/manifest.webmanifest" ||
      // The QR decoder. `use-qr-camera.ts` points zxing-wasm at our own origin rather than its
      // default CDN so the first scan of the evening does not need the internet — which is only
      // true if the service worker actually keeps a copy. Left out, the binary is fetched from
      // the network on camera start and a phone with no signal decodes nothing.
      url.pathname === "/zxing_reader.wasm")
  );
}

self.addEventListener("fetch", (event) => {
  const { request } = event;

  // Only GET. A POST that succeeded from cache would be a lie about something that never
  // happened, and every mutation in this product is a POST.
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never the API. See the header — a cached check-in or checkout response is worse than an
  // error, because it is indistinguishable from success.
  if (url.pathname.startsWith("/api/")) return;

  if (isStaticAsset(url)) {
    event.respondWith(cacheFirst(request, ASSET_CACHE));
    return;
  }

  if (isTicketPage(url)) {
    event.respondWith(staleWhileRevalidate(request, TICKET_CACHE));
    return;
  }

  // Everything else: network, falling back to a cached copy and then to the offline page.
  if (request.mode === "navigate") {
    event.respondWith(isScannerPage(url) ? scannerPage(request) : networkFirst(request));
  }
});

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) cache.put(request, response.clone());
  return response;
}

/**
 * Serve the cached copy immediately, refresh it in the background.
 *
 * The revalidation is deliberately not awaited: the person holding the phone gets pixels now,
 * and the next open gets the newer copy. For a ticket that is the right trade — check-in state
 * being a few seconds stale never denies anyone entry, because the *door* is authoritative,
 * not the page.
 */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);

  const network = fetch(request)
    .then((response) => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);

  if (hit) return hit;

  const response = await network;
  return response ?? offlineFallback();
}

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    return response;
  } catch {
    const cached = await caches.match(request);
    return cached ?? offlineFallback();
  }
}

/**
 * Network-first for a scanner page, keeping every good response. Keyed without the query string,
 * so `/scan/abc?x=1` and `/scan/abc` share one copy.
 */
async function scannerPage(request) {
  const cache = await caches.open(SCAN_PAGE_CACHE);
  const key = new URL(request.url);
  key.search = "";
  try {
    const response = await fetch(request);
    if (response.ok) cache.put(key.toString(), response.clone());
    return response;
  } catch {
    return (await cache.match(key.toString())) ?? (await caches.match(request)) ?? offlineFallback();
  }
}

async function offlineFallback() {
  const cached = await caches.match("/offline");
  return (
    cached ??
    new Response("You are offline.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  );
}

/**
 * The page asks for a drain when it regains connectivity, and Background Sync asks for one
 * when the OS decides the radio is back. Both funnel to the same message, which the scanner
 * page handles — the queue lives in IndexedDB owned by the page, not here.
 */
self.addEventListener("sync", (event) => {
  if (event.tag === "ef-drain-checkins") {
    event.waitUntil(notifyClients({ type: "EF_DRAIN_QUEUE" }));
  }
});

async function notifyClients(message) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: "window" });
  for (const client of clients) client.postMessage(message);
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "EF_SKIP_WAITING") self.skipWaiting();
});
