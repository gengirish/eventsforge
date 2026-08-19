import type { ReactNode } from "react";

/**
 * A wrapper for hand-authored inline SVG.
 *
 * Diagrams are drawn by hand, in the article, rather than captured — a screenshot of a flow is
 * the fastest-rotting artefact a help centre can hold, and a *wrong* one is worse than none.
 * A drawing of "money goes buyer → organizer, and nothing calls back" stays true through every
 * button move.
 *
 * Rules for the SVG an author puts inside:
 *
 * - **Tokens only.** `stroke="var(--line-strong)"`, `fill="var(--surface)"`, or `currentColor`.
 *   No hex literals, and no `--forge` (DESIGN.md §10 — amber is the signature).
 * - **`viewBox` and no fixed width.** The wrapper handles sizing; a hardcoded `width` overflows
 *   the 68ch measure on a 375px phone.
 * - Text inside the SVG is fine here — unlike `src/lib/qr-label/`, this is rendered by a
 *   browser with the page's own fonts, not rasterized by librsvg through fontconfig.
 *
 * a11y: the figure carries `role="img"` and an `aria-label`, so the whole drawing is announced
 * as one object with a real description rather than as a pile of unlabelled shapes. The caption
 * is a `<figcaption>`, visible to everyone.
 */
export function Diagram({
  label,
  caption,
  children,
}: {
  /** The description a screen reader hears in place of the drawing. Required. */
  label: string;
  caption?: string;
  children: ReactNode;
}) {
  return (
    <figure className="not-prose my-8">
      <div
        role="img"
        aria-label={label}
        className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface-sunk)] p-4 sm:p-6"
      >
        {children}
      </div>
      {caption ? (
        <figcaption className="mt-3 text-xs text-[var(--ink-faint)]">{caption}</figcaption>
      ) : null}
    </figure>
  );
}
