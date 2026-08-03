import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * Badge — DESIGN.md §4.
 *
 * Status in this product is read at a venue door, in sunlight, on a cheap screen, and
 * sometimes by someone who cannot distinguish red from green. So a badge is always a **word
 * plus a colour**, never a bare dot, and the colour is carried by a 1.5px border and a 10%
 * fill rather than a saturated block — a wall of solid status pills competes with the
 * category system, which is the one place saturated colour is allowed to shout.
 *
 * Radius is `tight`, not the old `rounded-4xl` pill: pills are reserved for filter chips and
 * live indicators (DESIGN.md §5), and a squarer badge sits better beside the blocky cards.
 */
const badgeVariants = cva(
  "group/badge label-caps inline-flex w-fit shrink-0 items-center justify-center gap-1.5 rounded-[var(--radius-tight)] border-[1.5px] px-2 py-1 whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3!",
  {
    variants: {
      variant: {
        default: "border-[var(--line-strong)] bg-[var(--ink)] text-[var(--canvas)]",
        outline: "border-[var(--line)] bg-transparent text-[var(--ink-muted)]",
        positive:
          "border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_90%)] text-[var(--positive)]",
        warning:
          "border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_90%)] text-[var(--warning)]",
        destructive:
          "border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_90%)] text-[var(--critical)]",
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
