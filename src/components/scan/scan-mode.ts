"use client";

/**
 * Which latch this scanner is closing: admissions, or meals.
 *
 * ── Why a mode exists at all, and why it is explicit ─────────────────────────
 *
 * A ticket QR and a coupon QR are the same shape (`{keyVersion}.{subject}.{hmac}`) and are
 * told apart by a namespace inside the signature, so the *scanner* could in principle look at
 * a payload and decide what to do with it. It deliberately does not, because the failure that
 * matters is not the scanner guessing wrong — it is the **operator** guessing wrong.
 *
 * An implicit scanner that silently redeems whatever it is shown lets a volunteer who believes
 * they are checking people in burn a queue's worth of dinner coupons, and nothing on the screen
 * ever contradicts them. An explicit mode makes that mistake visible at the moment it is made
 * rather than at the moment the food runs out.
 *
 * ── Why it is persisted ─────────────────────────────────────────────────────
 *
 * A door phone gets locked, backgrounded, and its tab evicted under memory pressure — the same
 * facts that put the PIN token in `localStorage`. If the mode reset to Entry on every reload,
 * a food counter would silently flip back to admissions at the worst possible moment: mid-queue,
 * with nobody watching the header. So the choice survives a reload, and the *scanner* is what
 * has to be re-checked after a restart, not the operator's memory.
 *
 * Keyed **per event**, because one phone can work a door on Friday and a counter on Saturday
 * and neither shift should inherit the other's setting.
 *
 * `localStorage`, not IndexedDB, for the same reason as the session: it is read synchronously
 * on mount and it is a dozen bytes.
 */

export type ScanMode = "entry" | "food";

const KEY_PREFIX = "ef.scan.mode:";

function key(eventId: string): string {
  return `${KEY_PREFIX}${eventId}`;
}

/**
 * The stored mode, or `null` when nothing has been chosen on this device.
 *
 * `null` rather than a defaulted `"entry"` on purpose: the caller has to distinguish "not read
 * yet" from "Entry", and must not paint a viewfinder until it knows which. A screen that shows
 * Entry for one frame and then flips to Food is a screen an operator can scan into.
 */
export function loadScanMode(eventId: string): ScanMode | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key(eventId));
    return raw === "entry" || raw === "food" ? raw : null;
  } catch {
    return null;
  }
}

export function saveScanMode(eventId: string, mode: ScanMode): void {
  try {
    window.localStorage.setItem(key(eventId), mode);
  } catch {
    // Private mode, or storage full. The mode still holds for this tab — it lives in React
    // state either way; only its survival across a reload is lost.
  }
}

/** Vocabulary for one mode, in one place, so no two surfaces can describe the same mode differently. */
export type ScanModeCopy = {
  /** The word on the segmented control. */
  label: string;
  /**
   * The one line under the control. Phrased as a *consequence* ("no meal coupon is used"), not a
   * state ("entry mode"): the mistake being prevented is someone's belief about what the scan did,
   * and a state label does not contradict a belief.
   */
  explain: string;
  /** Who this phone is being, in the top bar: "Door · Ravi". */
  role: string;
  /** The green verdict's headline. Never the same words in both modes. */
  admit: string;
  /** The manual-entry field's accessible name and visible prompt. */
  codeLabel: string;
  codePrompt: string;
  /** Shown after the fixed `EF-` prefix. */
  codePlaceholder: string;
  submit: string;
  /** Under the aiming frame. */
  aimHint: string;
};

export const SCAN_MODE_COPY: Record<ScanMode, ScanModeCopy> = {
  entry: {
    label: "Entry",
    explain: "Scans admit people. No meal coupon is used.",
    role: "Door",
    admit: "Let them in",
    codeLabel: "Ticket code",
    codePrompt: "No QR? Type the ticket code",
    codePlaceholder: "7QFYQQ-01",
    submit: "Check in",
    aimHint: "Hold the ticket QR inside the frame",
  },
  food: {
    label: "Food coupon",
    explain: "Scans use meal coupons. Nobody is checked in.",
    role: "Food counter",
    // Deliberately not "Let them in" — the two headlines must not be confusable at a glance,
    // because the headline is the only part of the verdict anyone reads at arm's length.
    admit: "Give the meal",
    codeLabel: "Coupon code",
    codePrompt: "No QR? Type the coupon code",
    codePlaceholder: "7QFYQQ-01-M",
    submit: "Redeem",
    aimHint: "Hold the meal coupon QR inside the frame",
  },
};
