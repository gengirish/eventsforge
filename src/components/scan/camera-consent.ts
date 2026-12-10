"use client";

/**
 * Whether this device has been told to use its camera for scanning (U13, live test 2026-12-09).
 *
 * ── Why the camera no longer starts by itself ───────────────────────────────
 *
 * The scanner used to open the camera the moment it had a list to scan against (F4). On a phone
 * at a door that is the right call; on the organizer's laptop that opened `/scan/<id>` to look at
 * progress, it is a permission prompt and a webcam light nobody asked for. So the first
 * `getUserMedia` waits for a **Start camera** tap — and that tap is remembered, so the phone at
 * the door is asked once rather than on every reload, tab eviction and lock screen.
 *
 * ── What is remembered, and when ────────────────────────────────────────────
 *
 * - **Per device, not per event.** "This device scans with its camera" is a fact about the
 *   hardware and whoever holds it. A volunteer phone that worked Friday's door should not be
 *   asked again for Saturday's.
 * - **Written once the camera actually runs**, not on the tap. A tap followed by "Block", or a
 *   laptop with no camera, leaves nothing behind: the next reload shows the Start button again
 *   instead of walking straight back into the refusal.
 * - **Never cleared by a refusal later on.** If permission is revoked in the browser's settings,
 *   the screen shows "Camera blocked" with its retry, which says more than a Start button would.
 *
 * Nothing here gates scanning itself. Typing a code and Search by name never touch the camera.
 *
 * `localStorage`, under the scanner's own `ef.scan.` prefix, for the same reason as the session
 * and the mode: it is read synchronously on mount and it is a few bytes.
 */

export const CAMERA_CONSENT_KEY = "ef.scan.camera";
const STARTED = "started";

/** Minimal storage surface, so the rule can be tested without a browser. */
export type ConsentStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStorage(): ConsentStorage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    // Some privacy modes throw on the property access itself.
    return null;
  }
}

/** True once an operator has started the camera on this device. False on any doubt. */
export function loadCameraConsent(storage: ConsentStorage | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(CAMERA_CONSENT_KEY) === STARTED;
  } catch {
    return false;
  }
}

export function saveCameraConsent(storage: ConsentStorage | null = browserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(CAMERA_CONSENT_KEY, STARTED);
  } catch {
    // Private mode, or storage full. The camera still runs for this tab; only the memory of
    // the choice across a reload is lost, and the cost of that is one more tap.
  }
}

/**
 * Whether the camera hook may run, i.e. the `enabled` passed to `useQrCamera()`.
 *
 * Every condition must hold:
 * - a list is on the phone (every scan would be refused without one);
 * - the mode is known (a viewfinder in a guessed mode can close the wrong latch);
 * - food mode has coupons to redeem;
 * - **the operator has asked for the camera** on this device, now or on an earlier visit.
 *
 * This decides only whether frames are *captured*. Whether a sighting becomes a scan is still the
 * screen's gate (a card showing, a scan in flight, a sheet open, a picker batch), unchanged.
 */
export function cameraMayRun(input: {
  hasList: boolean;
  mode: "entry" | "food" | null;
  mealCount: number;
  requested: boolean;
}): boolean {
  if (!input.hasList || input.mode === null || !input.requested) return false;
  return !(input.mode === "food" && input.mealCount === 0);
}
