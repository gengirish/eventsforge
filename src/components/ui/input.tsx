import * as React from "react"

import { cn } from "@/lib/utils"

/**
 * Input — DESIGN.md §4.
 *
 * 44px min height, up from the shadcn default's 32px: these are filled on a phone, often at
 * the last minute before a sale closes, and a 32px target with 8px padding is a mis-tap
 * waiting to happen.
 *
 * `text-base` at every breakpoint rather than dropping to `text-sm` on desktop — iOS Safari
 * zooms the viewport on focus for any input under 16px, and that zoom does not reverse. The
 * old `md:text-sm` was the desktop-only half of exactly that bug.
 *
 * Focus is a 3px violet ring plus a brighter border. Violet is the action colour and focus
 * is the user acting; it is the one non-button place the primary is allowed.
 */
function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        // Sunk rather than raised: an input is a hole in the surface, not a thing on top of it.
        "h-11 w-full min-w-0 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface-sunk)] px-3.5 py-2 text-base text-[var(--ink)] transition-[border-color,box-shadow] duration-[var(--dur)] ease-[var(--ease)] outline-none",
        "file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-semibold file:text-[var(--ink)]",
        "placeholder:text-[var(--ink-faint)]",
        "focus-visible:border-[var(--line-strong)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)]",
        "disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)]",
        "aria-invalid:border-[var(--critical)] aria-invalid:focus-visible:ring-[color-mix(in_oklch,var(--critical),transparent_70%)]",
        className
      )}
      {...props}
    />
  )
}

export { Input }
