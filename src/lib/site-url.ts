/**
 * The public origin, and the guard that stops us mailing links nobody can open.
 *
 * Extracted from `ticket-delivery.ts` when ticket transfers arrived. Both a ticket email and a
 * transfer claim email are *entirely* a link — an unopenable one is not a degraded message, it
 * is a dead one, and the recipient cannot tell the difference until they tap it. Leaving the
 * guard private to one module meant the second module that mails a link would have to remember
 * to reimplement it, which is exactly how the original failure happened.
 */

/** The base every outbound link is built on. */
export function siteUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

/**
 * Why this base must not be mailed, or null when it is fine.
 *
 * `NEXT_PUBLIC_APP_URL` falls back to `http://localhost:3000` for local development, which is
 * right for rendering pages and catastrophic for sending mail.
 *
 * Not hypothetical: a manual `fulfillOrder()` retry run from a laptop mailed a real buyer a
 * `http://localhost:3000/t/…` link. Nothing in the system objected, because from its point of
 * view the send succeeded — the order was marked delivered and the log row said SENT.
 *
 * Deliberately not gated on NODE_ENV. The machine that made that mistake was in development;
 * the recipient was not.
 */
export function unusableBaseUrl(base: string): string | null {
  let host: string;
  try {
    host = new URL(base).hostname.toLowerCase();
  } catch {
    return `NEXT_PUBLIC_APP_URL is not a valid URL (${base})`;
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
    return `refusing to email links pointing at ${base} — set NEXT_PUBLIC_APP_URL to the public origin`;
  }
  return null;
}
