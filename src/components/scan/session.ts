"use client";

import { z } from "zod";

/**
 * The scanner's credential, and where it lives.
 *
 * `POST /api/scan/[eventId]/auth` mints a short-lived token in exchange for the door PIN, and
 * every scanner request carries it as `Authorization: Bearer <token>`. There is no cookie —
 * the venue-staff branch was built without one deliberately, so the client owns the credential
 * and has to store it somewhere.
 *
 * **`localStorage`, not `sessionStorage`.** A phone at a door gets locked, backgrounded, and
 * has the tab evicted by the OS under memory pressure; `sessionStorage` would log the
 * volunteer out every time and the PIN would have to be re-entered mid-queue. The token is
 * already short-lived and scoped to one event, which is what makes persisting it acceptable.
 *
 * **Not IndexedDB**, where the manifest and queue live: this is a few hundred bytes read on
 * every request, and the synchronous read is the point.
 */

const KEY = "ef.scan.session";

export type ScannerSession = {
  eventId: string;
  eventTitle?: string;
  token: string;
  expiresAt: string;
  label?: string;
};

/**
 * The body of a successful `POST /api/scan/[eventId]/auth`, parsed at the boundary.
 * `eventTitle` is optional so a scanner talking to a server that predates it still signs in —
 * the top bar then falls back to "Door scanner".
 */
export const scannerAuthResponseSchema = z.object({
  token: z.string().min(1),
  expiresAt: z.string().min(1),
  eventTitle: z.string().max(200).optional(),
});

export function loadSession(): ScannerSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as ScannerSession;
    if (!session?.token || !session?.eventId) return null;
    return session;
  } catch {
    return null;
  }
}

export function saveSession(session: ScannerSession): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(session));
  } catch {
    // Private mode, or storage full. The scanner still works for this tab.
  }
}

export function clearSession(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    /* nothing useful to do */
  }
}

/**
 * Expired *by the clock on this device*, which is why it is only ever used to decide whether
 * to prompt early. The server is the authority — a wrong device clock must never be able to
 * extend a token, and never does, because expiry is checked server-side on every request.
 */
export function isExpired(session: ScannerSession, skewMs = 60_000): boolean {
  const at = Date.parse(session.expiresAt);
  if (Number.isNaN(at)) return false;
  return at - skewMs <= Date.now();
}

/** Every authenticated scanner request goes through this so the header shape lives in one place. */
export function authHeaders(session: ScannerSession): Record<string, string> {
  return { authorization: `Bearer ${session.token}` };
}
