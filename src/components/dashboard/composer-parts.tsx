"use client";

import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Label } from "@/components/ui/label";
import { HelpLink } from "@/components/help/help-link";
import type { HelpArticleId } from "@/lib/help/registry";
import { cn } from "@/lib/utils";

/**
 * Row primitives for the event composer (`event-composer.tsx`).
 *
 * A deliberate variant of `form-parts.tsx`, not a replacement — DESIGN.md §4 carries the entry.
 * The composer is a *chromeless* surface: controls sit in grouped rows with no visible label
 * above them, because the whole point of that shape is that a first-time organizer reads six
 * rows instead of fourteen labelled fields.
 *
 * **The visual label goes; the accessible label never does.** `form-parts.tsx`'s `Field` header
 * says placeholder-as-label is the single most common way one of these forms becomes unusable
 * with a screen reader, and that is exactly the mistake a chromeless design invites. So every
 * row here still renders a real `<Label htmlFor>` — `RowField` hides it with `sr-only`,
 * `OptionRow` shows it — and both wire `aria-describedby` / `aria-invalid` through the *same*
 * `fieldA11y()` the labelled forms use, so the two id conventions cannot drift apart.
 *
 * The e2e spec asserts every control is reachable by `getByLabel`. That test is the thing
 * standing between this design and a form nobody can fill in without a mouse.
 */

/** A grouped panel of rows, hairline-separated. The composer's only container shape. */
export function ComposerPanel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "divide-y divide-[var(--line)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)]",
        className
      )}
    >
      {children}
    </div>
  );
}

/** The 11px uppercase Label style from DESIGN.md §3, used for "Event options". */
export function ComposerSectionLabel({ children }: { children: ReactNode }) {
  return (
    <p className="px-1 pt-2 pb-1 text-[11px] leading-tight font-bold tracking-[0.1em] text-[var(--ink-faint)] uppercase">
      {children}
    </p>
  );
}

/**
 * A chromeless row: an icon, a visually hidden label, and a control that fills the row.
 *
 * Used for the fields whose *placeholder* already says what they are — the title, the date and
 * time pair, the venue, the description. `hint` and `error` render under the control and are
 * wired by id, so `fieldA11y(id, Boolean(hint), error)` on the control is all a caller needs.
 */
export function RowField({
  id,
  label,
  icon,
  hint,
  helpTo,
  error,
  children,
  className,
}: {
  id: string;
  /** Announced, never drawn. Write it as a real field name — "Start date", not "start". */
  label: string;
  icon?: ReactNode;
  hint?: string;
  helpTo?: HelpArticleId;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("px-3 py-2", className)}>
      <div className="flex items-center gap-3">
        {icon ? (
          <span aria-hidden="true" className="shrink-0 text-[var(--ink-faint)]">
            {icon}
          </span>
        ) : null}
        <Label htmlFor={id} className="sr-only">
          {label}
        </Label>
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      <RowNotes id={id} hint={hint} helpTo={helpTo} error={error} inset={Boolean(icon)} />
    </div>
  );
}

/**
 * An Event Options row: label on the left, control right-aligned, value visible at rest.
 *
 * The label here is **shown**, matching the screenshot — so unlike `RowField` there is no
 * accessibility trade to reason about at all, only a layout one.
 */
export function OptionRow({
  id,
  label,
  icon,
  hint,
  helpTo,
  error,
  children,
  className,
}: {
  id: string;
  label: string;
  icon?: ReactNode;
  hint?: string;
  helpTo?: HelpArticleId;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("px-3 py-2", className)}>
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1">
        {icon ? (
          <span aria-hidden="true" className="shrink-0 text-[var(--ink-faint)]">
            {icon}
          </span>
        ) : null}
        <Label htmlFor={id} className="shrink-0 text-[var(--ink-muted)]">
          {label}
        </Label>
        <div className="ml-auto flex min-w-0 items-center justify-end">{children}</div>
      </div>
      <RowNotes id={id} hint={hint} helpTo={helpTo} error={error} inset={Boolean(icon)} />
    </div>
  );
}

/**
 * "Add event location" / "Add description" — a row that expands into fields.
 *
 * A real `<button aria-expanded aria-controls>`, not a clickable div: this is the one control
 * on the screen whose entire job is to reveal other controls, so a keyboard user who cannot
 * operate it cannot reach half the form.
 */
export function DisclosureRow({
  id,
  label,
  openLabel,
  icon,
  open,
  onToggle,
  children,
}: {
  id: string;
  /** Shown while collapsed — "Add event location". */
  label: string;
  /** Shown while open — "Event location". Falls back to `label`. */
  openLabel?: string;
  icon?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-[var(--surface-raised)] focus-visible:ring-3 focus-visible:ring-[var(--ring)] focus-visible:outline-none"
      >
        {icon ? (
          <span aria-hidden="true" className="shrink-0 text-[var(--ink-faint)]">
            {icon}
          </span>
        ) : null}
        <span className={open ? "text-[var(--ink)]" : "text-[var(--ink-muted)]"}>
          {open ? (openLabel ?? label) : label}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "ml-auto size-4 shrink-0 text-[var(--ink-faint)] transition-transform",
            open && "rotate-180"
          )}
        />
      </button>
      {/*
        Kept mounted and hidden rather than unmounted, so collapsing a row cannot silently
        discard what was typed into it — and so `getByLabel` in the e2e spec fails loudly if a
        row's label ever goes missing, instead of passing because the row was merely closed.
      */}
      <div
        id={`${id}-panel`}
        hidden={!open}
        className="space-y-2 border-t border-[var(--line)] px-3 py-3"
      >
        {children}
      </div>
    </div>
  );
}

/**
 * A borderless input for a chromeless row. The border and the sunk fill live on the row's
 * panel, not on each control, which is the whole visual difference from `<Input>`.
 *
 * `text-base` at every breakpoint is not cosmetic — anything under 16px triggers iOS
 * zoom-on-focus, and that zoom never reverses (DESIGN.md §4).
 */
export const bareInput =
  "min-h-11 w-full bg-transparent text-base text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:text-[var(--critical)]";

/** The same, right-aligned, for the value side of an `OptionRow`. */
export const bareInputRight = `${bareInput} text-right`;

/**
 * A borderless native `<select>` for the value side of an `OptionRow`.
 *
 * Native for the reasons `SelectInput` in `form-parts.tsx` already gives: correct on every
 * platform with no JS runtime, works before hydration, one `selectOption()` from a test.
 *
 * Use it through `BareSelect` rather than bare. `appearance-none` strips the platform arrow
 * along with the platform border, and a value with no arrow beside it reads as a caption —
 * three rows of what look like static text, on the one screen where the organizer is supposed
 * to be changing things.
 */
export const bareSelect =
  "min-h-11 max-w-full cursor-pointer appearance-none bg-transparent pr-6 text-right text-base text-[var(--ink)] focus-visible:rounded-[var(--radius-tight)] focus-visible:ring-3 focus-visible:ring-[var(--ring)] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50";

/**
 * `bareSelect` with the arrow that `appearance-none` stripped put back.
 *
 * One geometry for every select on this screen — the chevron sits 6px in from the control's
 * right edge, which is where it lands on a borderless right-aligned value, on a full-width
 * left-aligned one, and inside the pill. `className` reaches the `<select>`, so a caller can
 * override the fill, radius or alignment without also having to reposition the arrow.
 */
export function BareSelect({
  className,
  wrapperClassName,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }) {
  return (
    <span className={cn("relative inline-flex max-w-full items-center", wrapperClassName)}>
      <select {...props} className={cn(bareSelect, className)} />
      <ChevronDown
        aria-hidden="true"
        className="pointer-events-none absolute right-1.5 size-4 text-[var(--ink-faint)]"
      />
    </span>
  );
}

function RowNotes({
  id,
  hint,
  helpTo,
  error,
  inset,
}: {
  id: string;
  hint?: string;
  helpTo?: HelpArticleId;
  error?: string;
  inset: boolean;
}) {
  if (!hint && !helpTo && !error) return null;
  return (
    <div className={cn("space-y-0.5", inset && "pl-7")}>
      {hint || helpTo ? (
        <p id={`${id}-hint`} className="text-xs text-[var(--ink-muted)]">
          {hint}
          {helpTo ? (
            <>
              {hint ? " " : null}
              <HelpLink to={helpTo} />
            </>
          ) : null}
        </p>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className="text-xs font-medium text-[var(--critical)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
