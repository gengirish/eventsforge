import type { ReactNode } from "react";
import Link from "next/link";

/**
 * The three inline primitives, kept together because each is two lines and none of them earns
 * a file.
 */

/**
 * A number in running prose, set in JetBrains Mono like every other number in the product.
 *
 * Explicit rather than automatic. A rule that matched digits would catch dates, version numbers
 * and ordinals mid-sentence and set them in mono, which reads worse than leaving them alone —
 * so the author marks the ones that are quantities: `<Num>₹500</Num>`, `<Num>180</Num> minutes`.
 */
export function Num({ children }: { children: ReactNode }) {
  return <span className="numeric">{children}</span>;
}

/** A key or an on-screen control the reader has to find and press. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-[var(--radius-tight)] border border-[var(--line)] bg-[var(--surface-sunk)] px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[0.8125em] font-medium text-[var(--ink)]">
      {children}
    </kbd>
  );
}

/**
 * Every `<a>` in an article.
 *
 * Internal links go through `next/link` so they are client-side transitions rather than full
 * reloads. External ones get `rel="noreferrer noopener"` and an `sr-only` suffix — WCAG 3.2.5:
 * opening a new tab without saying so is a context change a screen-reader user has no way to
 * anticipate, and the visual `↗` affordance sighted readers get is unavailable to them.
 */
export function HelpProseLink({
  href,
  children,
}: {
  href?: string;
  children?: ReactNode;
}) {
  const target = href ?? "#";
  const isInternal = target.startsWith("/") || target.startsWith("#");

  if (isInternal) {
    return <Link href={target}>{children}</Link>;
  }

  return (
    <a href={target} target="_blank" rel="noreferrer noopener">
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
