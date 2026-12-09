"use client";

import { DoorOpen, UtensilsCrossed } from "lucide-react";
import { SCAN_MODE_COPY, type ScanMode } from "@/components/scan/scan-mode";

/**
 * Entry or Food coupon: what the next scan will *do*.
 *
 * ── What this is defending against ──────────────────────────────────────────
 *
 * A volunteer holding this phone believes one of two things about every scan: *"I am letting
 * this person in"* or *"I am taking their dinner coupon"*. If the phone believes the other one,
 * nothing on screen contradicts them — a green verdict looks identical either way — and the
 * error is discovered when the food runs out three hundred people early. So the mode is always
 * visible, both halves are always rendered (an operator must see that another mode exists and
 * which one they are *not* in), and the line under it states the consequence.
 *
 * ── Why colour is the last cue, not the first ───────────────────────────────
 *
 * The venue is dark, the phone is dim, and some staff are colour-blind. The active half is
 * **filled** (shape), carries an **icon** and a **word**, and the sentence below says what a scan
 * does; the colour — indigo for Entry, amber for Food coupon — is the fourth signal. The help link
 * that used to sit here moved to the sync sheet: a 16px link under the one control a volunteer
 * taps all night was a mis-tap waiting to happen (F6).
 */
export function ScanModeBar({
  mode,
  onChange,
}: {
  mode: ScanMode;
  onChange: (next: ScanMode) => void;
}) {
  return (
    <div className="px-4">
      <div
        role="radiogroup"
        aria-label="What this scanner does"
        className="grid grid-cols-2 gap-1 rounded-[14px] border border-scan-line bg-scan-surface p-1"
      >
        <ModeButton
          mode="entry"
          active={mode === "entry"}
          onSelect={() => onChange("entry")}
          icon={<DoorOpen aria-hidden="true" className="size-5" />}
        />
        <ModeButton
          mode="food"
          active={mode === "food"}
          onSelect={() => onChange("food")}
          icon={<UtensilsCrossed aria-hidden="true" className="size-5" />}
        />
      </div>
      {/* `aria-live` because switching mode is the one change on this screen a blind operator
          cannot infer from the next verdict. */}
      <p aria-live="polite" className="px-1 pt-1.5 text-[13px] text-scan-muted">
        {SCAN_MODE_COPY[mode].explain}
      </p>
    </div>
  );
}

/**
 * One half of the control. `aria-checked` rather than `aria-pressed`: these two are one choice,
 * not two toggles. Static class strings — an interpolated Tailwind class is purged silently.
 */
function ModeButton({
  mode,
  active,
  onSelect,
  icon,
}: {
  mode: ScanMode;
  active: boolean;
  onSelect: () => void;
  icon: React.ReactNode;
}) {
  const activeClasses =
    mode === "food" ? "bg-brand text-scan-canvas" : "bg-scan-accent-strong text-white";
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onSelect}
      className={`flex min-h-11 items-center justify-center gap-2 rounded-[10px] px-3 text-[15px] font-bold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-scan-accent ${
        active ? activeClasses : "text-scan-muted hover:text-scan-ink"
      }`}
    >
      {icon}
      {SCAN_MODE_COPY[mode].label}
    </button>
  );
}
