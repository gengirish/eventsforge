import { siteUrl } from "@/lib/site-url";

/**
 * The `Origin` check every multipart upload route shares.
 *
 * **Multipart is the only thing this app accepts that does not get a CORS preflight.**
 *
 * Every other mutation goes through `api-client.ts`, which sends `content-type:
 * application/json` — a non-simple content type, so the browser must preflight and a
 * cross-origin page cannot POST to it at all. `multipart/form-data` is one of the three *simple*
 * content types: a plain HTML form on any site can submit it to us directly, with the user's
 * cookies attached and no preflight to refuse it.
 *
 * Clerk's session cookie is `SameSite=Lax`, which already blocks that for the authenticated
 * routes. But that is a default of somebody else's library defending an endpoint we own, and
 * nothing in this repo asserts it. The attack it would allow is not catastrophic — the response
 * is opaque cross-origin, so an attacker gets an upload billed to us and cannot read the URL
 * back — but the fix is one comparison, so there is no reason to rely on the cookie alone.
 *
 * The attendee upload route (`POST /api/checkout/upload`) has **no cookie at all** to fall back
 * on, which is what promoted this from a private helper to a shared one: it is the only control
 * of its kind on that endpoint.
 *
 * A missing `Origin` is allowed: same-origin `fetch` in some browsers omits it, and every
 * non-browser caller (curl, a test) has no reason to send one. A *present and wrong* origin is
 * the only case that is refused, which is exactly the cross-site form POST.
 *
 * **Compared against the request's own `Host`, not against `siteUrl()`.** Both are correct in
 * production, but `NEXT_PUBLIC_APP_URL` names one canonical host and every preview deployment
 * answers on a different `eventsforge-<hash>.vercel.app` — so checking against `siteUrl()` would
 * refuse every upload on every preview, which is precisely where this gets exercised before it
 * ships. `Host` is set by the browser to the host it is talking to, so a page on `attacker.com`
 * posting here still sends our host and its own origin, and the mismatch is caught.
 *
 * Extracted from `src/app/api/org/_upload.ts` when the third caller appeared. A second copy is
 * exactly the drift CLAUDE.md's "five things have exactly one definition" list exists to stop,
 * and the dangerous direction here is a copy that quietly stops checking.
 */
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = req.headers.get("host");
  try {
    const originHost = new URL(origin).host;
    if (host && originHost === host) return true;
    // Falls back to the configured canonical host, which covers a proxy that rewrites Host.
    return originHost === new URL(siteUrl()).host;
  } catch {
    return false;
  }
}
