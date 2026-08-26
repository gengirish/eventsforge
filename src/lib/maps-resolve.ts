import "server-only";

/**
 * Expands a `maps.app.goo.gl` (or `goo.gl/maps/…`) short link into the long Google Maps URL it
 * redirects to. `parseMapsLocation()` in `src/lib/maps.ts` already reads coordinates out of a
 * long URL — this module's only job is producing one for it to read, from a link that carries no
 * coordinates at all.
 *
 * **Deliberately not in `maps.ts`.** That module is imported by `event-form.tsx`, a *client*
 * component, and its whole posture is pure/keyless/offline — a `fetch` there ships node-only code
 * into the browser bundle. This file is `server-only` and reached exclusively through
 * `POST /api/events/resolve-map-link`.
 *
 * **This is an SSRF surface.** A signed-in organizer supplies a URL and the server fetches it.
 * Three independent controls, none of them optional:
 *
 *   1. A host allowlist, checked before the first request *and again on every redirect hop* — a
 *      short link that first resolves to an allowed host and then bounces somewhere else (an
 *      open redirector, an internal address) must still be refused.
 *   2. `redirect: "manual"`, so this code reads and re-validates every `Location` header itself
 *      rather than letting `fetch` silently follow a hop through host we never approved.
 *   3. `AbortSignal.timeout()` on every hop, so a hung endpoint cannot hold the route open, and a
 *      cap on the number of hops followed at all.
 *
 * **The response body is never read.** Only the final URL matters, and reading a body we do not
 * need is one more thing an attacker-controlled endpoint gets to feed us. `res.body?.cancel()` is
 * called defensively so an unread stream does not hold the underlying connection open.
 */

const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 4_000;

/**
 * Google's own short and long map hosts. Explicit and finite on purpose — no `*.google.com` or
 * `google.*` wildcard, each of which would also admit `google.com.evil.tld` or
 * `notgoogle.com.attacker.tld` depending on which end the `*` sits. Add a regional host here by
 * name if it turns out to matter; do not generalize the match.
 */
const ALLOWED_HOSTS = new Set<string>([
  "maps.app.goo.gl",
  "goo.gl",
  // Google's newer generic share shortener — see SHORT_LINK in maps.ts. It hops straight to
  // `www.google.com`, which is already below, so this is the entry host only.
  "share.google",
  "www.google.com",
  "google.com",
  "maps.google.com",
  "www.google.co.in",
  "google.co.in",
  "www.google.co.uk",
  "google.co.uk",
  "www.google.co.jp",
  "google.co.jp",
  "www.google.co.kr",
  "google.co.kr",
  "www.google.co.nz",
  "google.co.nz",
  "www.google.co.za",
  "google.co.za",
  "www.google.co.id",
  "google.co.id",
  "www.google.com.au",
  "google.com.au",
  "www.google.com.sg",
  "google.com.sg",
  "www.google.com.my",
  "google.com.my",
  "www.google.com.br",
  "google.com.br",
  "www.google.ca",
  "google.ca",
  "www.google.de",
  "google.de",
  "www.google.fr",
  "google.fr",
  "www.google.ae",
  "google.ae",
]);

export type ExpandFailure =
  /** Not `https:`, carried credentials, or a hostname outside `ALLOWED_HOSTS` — checked on the
   * input and again on every redirect hop. */
  | "HOST_NOT_ALLOWED"
  /** Followed `MAX_REDIRECTS` hops without landing on a non-redirect response. */
  | "TOO_MANY_REDIRECTS"
  /** The fetch itself failed or timed out. */
  | "NETWORK_ERROR"
  /** Not a well-formed absolute URL, or a redirect's `Location` header was not one. */
  | "INVALID_URL";

export type ExpandResult = { ok: true; url: string } | { ok: false; reason: ExpandFailure };

function isAllowedUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  // Credentials in a URL (`https://user:pass@host/...`) are never legitimate here and some HTTP
  // clients resolve them against the *embedded* host in surprising ways — refuse outright.
  if (url.username || url.password) return false;
  return ALLOWED_HOSTS.has(url.hostname.toLowerCase());
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Best-effort. Nothing downstream depends on this succeeding.
  }
}

/**
 * Follows redirects by hand, from `input`, until a non-redirect response or the hop cap.
 * Returns the last URL actually requested — the "final" URL a redirect chain lands on, which is
 * what `parseMapsLocation()` needs. It is not guaranteed to be a `200`; a dead short link still
 * has a "final" URL that simply is not a map page, and `parseMapsLocation()` reports that as
 * `NO_COORDINATES` rather than this module treating it as a network failure.
 */
export async function expandMapsShortLink(input: string): Promise<ExpandResult> {
  let current: URL;
  try {
    current = new URL(input.trim());
  } catch {
    return { ok: false, reason: "INVALID_URL" };
  }

  if (!isAllowedUrl(current)) return { ok: false, reason: "HOST_NOT_ALLOWED" };

  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetch(current.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, reason: "NETWORK_ERROR" };
    }

    const isRedirect = res.status >= 300 && res.status < 400;
    const location = isRedirect ? res.headers.get("location") : null;
    await discard(res);

    if (!isRedirect || !location) {
      // Nothing more to follow — this is where the chain ends, whatever the status code.
      return { ok: true, url: current.toString() };
    }

    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return { ok: false, reason: "INVALID_URL" };
    }

    if (!isAllowedUrl(next)) return { ok: false, reason: "HOST_NOT_ALLOWED" };
    current = next;
  }

  return { ok: false, reason: "TOO_MANY_REDIRECTS" };
}
