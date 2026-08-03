import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * Badge — DESIGN.md §4.
 *
 * Status in this product is read at a venue door, in sunlight, on a cheap screen, and
 * sometimes by someone who cannot distinguish red from green. So a badge is always a **word
 * plus a colour**, never a bare dot, and the colour is carried by a 1px border over a 12%
 * fill rather than a saturated block — a wall of solid status pills would compete with the
 * category system, which is the one place saturated colour is allowed to shout.
 *
 * Pill radius, matching the parent brand's chip geometry (DESIGN.md §5).
 */
const badgeVariants = cva(
  "group/badge label-caps inline-flex w-fit shrink-0 items-center justify-center gap-1.5 rounded-[var(--radius-pill)] border px-2.5 py-1 whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3!",
  {
    variants: {
      variant: {
        default: "border-[var(--line-strong)] bg-[var(--surface-raised)] text-[var(--ink)]",
        outline: "border-[var(--line-strong)] bg-transparent text-[var(--ink-muted)]",
        positive:
          "border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_88%)] text-[var(--positive)]",
        warning:
          "border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_88%)] text-[var(--warning)]",
        destructive:
          "border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_88%)] text-[var(--critical)]",
        secondary: "border-[var(--line)] bg-[var(--surface-sunk)] text-[var(--ink-muted)]",
        /** Takes its colour from an ancestor `cat-*` class. Used for the category chip. */
        category: "border-transparent cat",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

function Badge({
  className,
  variant = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "span"

  return (
    <Comp
      data-slot="badge"
      data-variant={variant}
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  )
}

export { Badge, badgeVariants }
