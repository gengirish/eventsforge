"use client";

import { DoorOpen, UtensilsCrossed } from "lucide-react";
import { SCAN_MODE_COPY, type ScanMode } from "@/components/scan/scan-mode";
import { HelpLink } from "@/components/help/help-link";

/**
 * The mode, stated so plainly it cannot be got wrong from arm's length.
 *
 * ── What this is defending against ──────────────────────────────────────────
 *
 * A volunteer holding this phone believes one of two things about every scan: *"I am letting
 * this person in"* or *"I am taking their dinner coupon"*. If the phone believes the other one,
 * nothing on screen contradicts them — a green badge looks identical either way — and the
 * error is discovered when the food runs out three hundred people early, by which point every
 * coupon burned is unrecoverable. So the mode is not a setting tucked in a menu. It is a band
 * across the top of the screen, in a colour, with an icon, with a word, and it says what the
 * next scan will *do* rather than what mode it is "in".
 *
 * ── Why colour is the last cue, not the first ───────────────────────────────
 *
 * The venue is dark, the phone is dim to save battery, and a proportion of the staff are
 * colour-blind. So the band carries a **word** (`ENTRY` / `FOOD`), a **shape** (which half of
 * the control is filled), an **icon**, and a **sentence** — and the colour is the fourth of
 * four signals rather than the only one. The two colours chosen are violet and the brand amber,
 * both of which are also *positionally* separated from the verdict card at the bottom of the
 * screen, so the amber band and an amber "already used" verdict never sit in the same place.
 *
 * The inactive half is always rendered, never hidden behind a toggle: an operator must be able
 * to see that another mode exists and which one they are not in.
 */
export function ScanModeBar({
  mode,
  onChange,
  mealCount,
}: {
  mode: ScanMode;
  onChange: (next: ScanMode) => void;
  /** How many meal coupons this device's list holds. Zero hides nothing — see below. */
  mealCount: number;
}) {
  return (
    <div
      className={
        mode === "food"
          ? "border-b-4 border-brand bg-brand/10"
          : "border-b-4 border-[var(--violet-glow)] bg-[var(--violet-glow)]/10"
      }
    >
      <div
        role="radiogroup"
        aria-label="What this scanner does"
        className="grid grid-cols-2 gap-1 p-1"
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

      {/*
        The sentence under the control, and the reason it is phrased as a consequence
        ("this does not check anyone in") rather than as a state ("food mode"): the mistake being
        prevented is someone's *belief* about what the scan did, and a state label does not
        contradict a belief.

        `aria-live` because switching mode is the one change on this screen a blind operator
        cannot infer from the next verdict.
      */}
      <p
        aria-live="polite"
        className={
          mode === "food"
            ? "px-3 pb-2 text-center text-xs font-semibold text-brand"
            : "px-3 pb-2 text-center text-xs font-semibold text-[var(--violet-text)]"
        }
      >
        {mode === "food"
          ? mealCount > 0
            ? `Collecting meal coupons · ${mealCount} on this device's list · nobody is checked in by these scans`
            : "Collecting meal coupons · no coupons on this device's list yet"
          : "Checking people in · no meal coupon is used by these scans"}
      </p>
      <p className="px-3 pb-2 text-center">
        <HelpLink to="door/entry-vs-food-mode" label="About these two modes" />
      </p>
    </div>
  );
}

/**
 * One half of the control.
 *
 * Filled when active, hollow when not — a difference in *shape*, so the state survives a
 * greyscale screenshot, a colour-blind operator and a phone at 20% brightness. `aria-checked`
 * rather than `aria-pressed`: these two are one choice, not two independent toggles.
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
  const copy = SCAN_MODE_COPY[mode];

  // Static class strings, never interpolated — an interpolated Tailwind class is purged from
  // the build silently and this one is load-bearing.
  const activeClasses =
    mode === "food"
      ? "bg-brand text-[var(--canvas)] shadow-sm"
      : "bg-[var(--violet-glow)] text-white shadow-sm";

  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onSelect}
      className={`flex min-h-12 items-center justify-center gap-2 rounded-[var(--radius-base)] px-3 py-2 font-[family-name:var(--font-display)] text-base font-bold tracking-wide transition-colors ${
        active ? activeClasses : "text-[var(--ink-faint)] hover:text-[var(--ink)]"
      }`}
    >
      {icon}
      {copy.label}
    </button>
  );
}
