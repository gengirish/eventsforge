import { formatDateEcho } from "@/components/format";

/**
 * A human-readable echo of a native date input's value — "Sat, 05/12/2026".
 *
 * Native `<input type="date">` follows the browser locale (MM/DD/YYYY in en-US Chrome) while the
 * app is DD/MM/YYYY, so the echo makes a misread visible. Driven by the input's own
 * `YYYY-MM-DD` / `YYYY-MM-DDTHH:mm` string; see `formatDateEcho`. Empty or invalid → no text.
 *
 * The element is always rendered so the `aria-live` region exists before its text changes, which
 * is what makes assistive tech announce the new value. It is not wired through the input's
 * `aria-describedby`, so each input's own label / hint / error wiring is untouched.
 */
export function DateEcho({ value, className }: { value: string; className?: string }) {
  const text = formatDateEcho(value);
  return (
    <span
      aria-live="polite"
      data-testid="date-echo"
      className={className ?? "numeric block text-xs text-[var(--ink-muted)]"}
    >
      {text}
    </span>
  );
}
