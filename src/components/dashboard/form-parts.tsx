"use client";

import { useRef, type ReactNode } from "react";
import { CircleAlert, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { HelpLink } from "@/components/help/help-link";
import { useErrorFocus } from "@/components/use-error-focus";
import type { HelpArticleId } from "@/lib/help/registry";
import { cn } from "@/lib/utils";

/**
 * Form primitives shared by every dashboard form.
 *
 * Deliberately not shadcn's `<Form>` — that one is a react-hook-form binding, and these forms
 * validate with the Zod schemas already in `src/lib/validations.ts` so client and server cannot
 * disagree about what is valid. Adding a second form runtime to reach the same place is not
 * worth the dependency.
 */

/**
 * A labelled control. `htmlFor`/`id` are wired here rather than left to each caller, because a
 * placeholder-as-label is the single most common way one of these forms becomes unusable with
 * a screen reader.
 */
export function Field({
  id,
  label,
  hint,
  helpTo,
  error,
  required,
  children,
  className,
}: {
  id: string;
  label: string;
  hint?: string;
  /**
   * A help article this field explains itself in. Rendered *inside* the hint paragraph, so the
   * existing `aria-describedby` wiring picks it up with no change to `fieldA11y` — and so form
   * help stays one idiom rather than growing a second one beside the hints.
   */
  helpTo?: HelpArticleId;
  error?: string;
  required?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const hintId = hint || helpTo ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;

  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id}>
        {label}
        {required ? (
          <>
            <span className="text-destructive" aria-hidden="true">
              *
            </span>
            {/* The asterisk is decoration; this is what a screen reader announces. The leading
                space keeps the accessible name readable as "Title (required)". */}
            <span className="sr-only"> (required)</span>
          </>
        ) : null}
      </Label>
      {children}
      {hint || helpTo ? (
        <p id={hintId} className="text-xs text-muted-foreground">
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
        <p id={errorId} className="text-xs font-medium text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The `aria-describedby` / `aria-invalid` pair a `Field`'s control should carry. Call it with
 * the same `hasHint` / `error` the surrounding `Field` was given — the ids are derived from
 * `id` on both sides, so they cannot drift apart.
 */
export function fieldA11y(id: string, hasHint?: boolean, error?: string) {
  const described = [hasHint ? `${id}-hint` : null, error ? `${id}-error` : null]
    .filter(Boolean)
    .join(" ");
  return {
    id,
    "aria-invalid": error ? true : undefined,
    "aria-describedby": described || undefined,
  } as const;
}

/**
 * A native `<select>`, styled to match the shadcn `<Input>`.
 *
 * shadcn's Select is a Radix listbox in a portal. For a form of plain enumerations — category,
 * city, timezone — the native control is the better trade: it is keyboard- and
 * screen-reader-correct on every platform without a JS runtime, it works before hydration, and
 * it is one `selectOption()` call to drive from a test.
 */
export function SelectInput({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...props}
      className={cn(
        "flex h-9 w-full rounded-lg border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors",
        "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
        "disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20",
        className
      )}
    />
  );
}

/**
 * Form-level failure. `role="alert"` so the message is announced the moment it appears — a
 * 409 that only a sighted user notices is a 409 nobody acts on.
 *
 * **It also takes focus, and that is the half that was missing.** Announcing is not the same as
 * arriving: a reader who pressed Save is left wherever the submit button was, hears a sentence,
 * and then has to hunt for what it referred to. Worse for a sighted keyboard user, who gets no
 * announcement at all — on the long forms in this console (`org-form`, `event-form`, the
 * composer) the banner can render a full screen above the button that was just pressed, so the
 * only signal that anything happened is a button that stopped spinning.
 *
 * Focusing the container fixes both at once: it scrolls the message into view, and it puts the
 * next Tab in the form rather than after it. `tabIndex={-1}` makes it focusable without adding
 * a stop to the tab order, so nothing changes for anyone who never hits an error.
 *
 * Focus moves only when the *message* changes — see `useErrorFocus`, which is shared with the
 * public surface so the console and checkout cannot drift apart on this.
 */
export function FormError({ message }: { message: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useErrorFocus(ref, message);

  if (!message) return null;
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="flex scroll-mt-6 gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm focus-visible:ring-3 focus-visible:ring-destructive/40 focus-visible:outline-none"
    >
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
      <p>{message}</p>
    </div>
  );
}

/**
 * A submit button that disables itself while the request is in flight. A double-submit here
 * becomes a double-hold once phase 5 lands, so `disabled` is not cosmetic.
 */
export function SubmitButton({
  pending,
  children,
  pendingLabel,
  className,
  variant,
}: {
  pending: boolean;
  children: ReactNode;
  pendingLabel?: string;
  className?: string;
  variant?: "default" | "outline" | "secondary" | "ghost" | "destructive";
}) {
  return (
    <Button
      type="submit"
      disabled={pending}
      aria-busy={pending}
      variant={variant}
      className={className}
    >
      {pending ? (
        <>
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          {pendingLabel ?? "Saving…"}
        </>
      ) : (
        children
      )}
    </Button>
  );
}
