/**
 * Is there a Clerk session, judged from the one cookie the browser can read?
 *
 * Public pages are static / ISR and mount no `ClerkProvider` (see `site-chrome.tsx`), so the
 * server cannot say who is looking. Clerk's JS-readable `__client_uat` cookie ("updated at") holds
 * a unix timestamp while a session exists and `0` once signed out; multi-tenant setups suffix the
 * name (`__client_uat_<hash>`). This is a **UI hint only** — it picks a nav label, and every
 * protected route still authorizes on the server.
 */
export function parseClientUat(cookieHeader: string): boolean {
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== "__client_uat" && !name.startsWith("__client_uat_")) continue;
    const value = Number(part.slice(eq + 1).trim());
    if (Number.isFinite(value) && value > 0) return true;
  }
  return false;
}
