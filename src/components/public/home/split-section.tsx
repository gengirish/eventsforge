import type { ReactNode } from "react";

/**
 * The homepage's one section layout (2026-12-08 minimal redesign): the heading in a narrow
 * left column, the content in a wide right one, stacked below `lg`.
 *
 * Every content section on `/` uses it, so the page reads as one rhythm rather than a run of
 * differently styled bands. No card, no background, no border on the section itself:
 * whitespace separates sections, and hairlines separate rows inside the content.
 */
export function SplitSection({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] lg:gap-16"
    >
      <h2
        id={id}
        className="max-w-[20ch] text-[clamp(1.5rem,3vw,1.875rem)] leading-tight tracking-[-0.02em] text-balance"
      >
        {title}
      </h2>
      <div>{children}</div>
    </section>
  );
}

/** Hairline-separated rows for the right column. */
export const SPLIT_ROWS = "divide-y divide-[var(--line)] border-y border-[var(--line)]";
