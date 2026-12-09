"use client";

import { Search } from "lucide-react";
import { SCAN_MODE_COPY, type ScanMode } from "@/components/scan/scan-mode";

/**
 * The pinned manual-entry bar, with `EF-` fixed in front of the field.
 *
 * The prefix is **visual**. What is submitted is exactly what was typed, and `resolveScan()`
 * normalises it — so a volunteer who types the prefix anyway, pastes a whole code, or is reading
 * an odd-shaped legacy code (`GUEST-42`) all still match. A typed or pasted leading `EF-` is
 * dropped from the box so it never reads `EF-EF-…`; a bare `EF` without its dash is left alone,
 * because `EFAB23` is a legal reference.
 *
 * Pinned to the bottom and padded by the safe-area inset: the camera is above, the thumb is here.
 */
export function ManualEntryBar({
  mode,
  value,
  onChange,
  onSubmit,
  busy,
  onSearch,
}: {
  mode: ScanMode;
  value: string;
  onChange: (next: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  busy?: boolean;
  /** Opens "Search by name" — for the attendee who cannot produce a code at all. */
  onSearch?: () => void;
}) {
  const copy = SCAN_MODE_COPY[mode];
  return (
    <form
      onSubmit={onSubmit}
      aria-label={mode === "food" ? "Redeem by coupon code" : "Check in by ticket code"}
      className="sticky bottom-0 z-10 mt-3 border-t border-scan-bar-line bg-scan-bar px-4 pt-3 [padding-bottom:max(1rem,env(safe-area-inset-bottom))]"
    >
      <label htmlFor="scan-manual-code" className="mb-1.5 block text-[13px] text-scan-muted">
        {copy.codePrompt}
      </label>
      <div className="flex gap-2">
        {onSearch ? (
          <button
            type="button"
            onClick={onSearch}
            aria-label="Search by name"
            className="flex size-12 shrink-0 items-center justify-center rounded-[12px] border border-scan-field-line bg-scan-canvas text-scan-ink focus-visible:outline-2 focus-visible:outline-scan-accent"
          >
            <Search aria-hidden="true" className="size-5" />
          </button>
        ) : null}
        {/* The input fills the whole 48 px box, and the fixed "EF-" is drawn over its left padding
            with pointer events off, so a tap anywhere in the box (prefix included) lands in the
            field. A 24 px input inside a 48 px frame looked right and missed half the taps. */}
        <div className="relative h-12 min-w-0 flex-1 rounded-[12px] border border-scan-field-line bg-scan-canvas focus-within:border-scan-accent focus-within:ring-2 focus-within:ring-scan-accent/50">
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-3 flex items-center font-[family-name:var(--font-mono)] text-base font-medium text-scan-muted"
          >
            EF-
          </span>
          <input
            id="scan-manual-code"
            value={value}
            onChange={(e) => onChange(e.target.value.replace(/^\s*EF-/i, ""))}
            placeholder={copy.codePlaceholder}
            autoCapitalize="characters"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            enterKeyHint="go"
            className="h-full w-full rounded-[12px] bg-transparent pr-3 pl-[2.75rem] font-[family-name:var(--font-mono)] text-base font-medium text-scan-ink placeholder:text-scan-placeholder focus:outline-none"
          />
        </div>
        <button
          type="submit"
          disabled={!value.trim() || busy}
          className="h-12 shrink-0 rounded-[12px] bg-scan-accent-strong px-[18px] text-[15px] font-bold text-white disabled:opacity-50"
        >
          {copy.submit}
        </button>
      </div>
    </form>
  );
}
