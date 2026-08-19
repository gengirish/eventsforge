import { Children, isValidElement, type ReactNode } from "react";

/**
 * A numbered procedure. Where most of the organizer and door articles actually live.
 *
 * The numbers are rendered rather than left to the list marker so they can be set in
 * JetBrains Mono on a sunk pill — the same treatment every other number in the product gets —
 * and so a connector line can run between them. It stays a real `<ol>`, so a screen reader
 * still announces "list, 4 items" and the step count is not something only sighted users get.
 *
 * `not-prose` on the list, prose re-applied inside each step: otherwise the article's own
 * `<li>` margins fight the pill layout, and `<p>` inside a step loses its spacing entirely.
 */
export function Steps({ children }: { children: ReactNode }) {
  const steps = Children.toArray(children).filter(isValidElement);

  return (
    <ol className="not-prose my-6 space-y-0">
      {steps.map((step, i) => (
        <li key={i} className="relative flex gap-4 pb-6 last:pb-0">
          {/*
            The connector, drawn as a border on an absolutely-positioned rule rather than on the
            <li> itself, so the last step can drop it without the list re-flowing. aria-hidden
            because the <ol> already carries the sequence.
          */}
          {i < steps.length - 1 ? (
            <span
              aria-hidden="true"
              className="absolute top-8 bottom-0 left-[13px] w-px bg-[var(--line)]"
            />
          ) : null}

          <span
            aria-hidden="true"
            className="numeric relative z-10 flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-pill)] border border-[var(--line)] bg-[var(--surface-sunk)] text-xs font-bold text-[var(--ink-muted)]"
          >
            {i + 1}
          </span>

          <div className="prose prose-forge min-w-0 flex-1 pt-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
            {step}
          </div>
        </li>
      ))}
    </ol>
  );
}

/**
 * One step. Exists so an author writes `<Step>…</Step>` rather than relying on how MDX happens
 * to wrap loose children — which differs between a one-paragraph step and a multi-block one,
 * and would silently renumber the list.
 */
export function Step({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
