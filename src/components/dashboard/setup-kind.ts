/**
 * The `?setup=` enum for `/dashboard/events/[id]`, kept out of `setup-notice.tsx` on purpose.
 *
 * That file is `"use client"`, and every export of a client module is a client reference on the
 * server — so the page (a Server Component) calling `parseSetupKind()` from there threw on every
 * render and took the whole event editor down. A plain module is callable from both sides.
 */
export type SetupKind = "tier" | "publish";

/** Anything other than the two known values — including attacker-chosen text — is ignored. */
export function parseSetupKind(raw: string | string[] | undefined): SetupKind | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v === "tier" || v === "publish" ? v : null;
}
