import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * Button — DESIGN.md §4.
 *
 * Three deliberate departures from the shadcn default this replaces:
 *
 * 1. **Depth is a solid offset, not a blur.** `block-edge` + `block-press` (globals.css) give
 *    the surface a hard shadow that it slides into on hover and sits flush inside on press.
 *    That is the product's one signature interaction, and it composites on transform and
 *    box-shadow alone.
 * 2. **Sizes clear 44px.** The default was `h-8` — 32px. Half of this product is operated
 *    one-handed at a venue door on a mid-range Android, and the tier stepper and scanner
 *    controls are the same component. `sm` exists for dense dashboard toolbars only.
 * 3. **No `transition-all`.** It forces layout recalculation on every frame and animates
 *    properties nobody chose. Every variant lists its properties.
 *
 * `accent` is the lime action colour and is reserved for the single primary action on a
 * screen — buy, publish, create. `default` is ink. If two lime buttons are visible at once,
 * one of them is wrong.
 */
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center gap-2 rounded-[var(--radius-base)] text-sm font-semibold whitespace-nowrap outline-none select-none [touch-action:manipulation] focus-visible:ring-3 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--canvas)] disabled:pointer-events-none aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "block-edge block-press bg-[var(--ink)] text-[var(--canvas)] disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)] disabled:shadow-none",
        accent:
          "block-edge block-press bg-[var(--accent)] text-[var(--ink)] hover:bg-[var(--accent-press)] disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)] disabled:shadow-none",
        outline:
          "block-edge block-press bg-[var(--surface)] text-[var(--ink)] disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)] disabled:shadow-none",
        secondary:
          "border-[1.5px] border-[var(--line)] bg-[var(--surface-sunk)] text-[var(--ink)] transition-colors duration-[var(--dur)] ease-[var(--ease)] hover:border-[var(--line-strong)] disabled:text-[var(--ink-faint)]",
        ghost:
          "text-[var(--ink)] transition-colors duration-[var(--dur)] ease-[var(--ease)] hover:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)]",
        destructive:
          "block-edge block-press border-[var(--critical)] bg-[var(--surface)] text-[var(--critical)] focus-visible:ring-[var(--critical)] disabled:border-[var(--line)] disabled:text-[var(--ink-faint)] disabled:shadow-none",
        link: "text-[var(--ink)] underline decoration-[1.5px] underline-offset-4 transition-colors duration-[var(--dur)] ease-[var(--ease)] hover:text-[var(--ink-muted)] disabled:text-[var(--ink-faint)] disabled:no-underline",
      },
      size: {
        // 44px. The touch-target floor, and the default for a reason.
        default: "h-11 px-5",
        sm: "h-9 rounded-[var(--radius-tight)] px-3 text-[0.8rem]",
        lg: "h-12 px-6 text-base",
        icon: "size-11",
        "icon-sm": "size-9 rounded-[var(--radius-tight)]",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }
