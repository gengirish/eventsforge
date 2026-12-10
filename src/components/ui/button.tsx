import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "@/lib/utils"

/**
 * Button — DESIGN.md §4.
 *
 * **Pill geometry, gradient fill, glow on lift.** That is intelliforge.tech's button and it is
 * not a stylistic choice made here. `default` is the indigo→violet gradient; `signature` is
 * solid amber and is capped at one per screen.
 *
 * Three properties carried over from the previous system because they were right on their own
 * merits, not because of any brand:
 *
 *   - **Sizes clear 44px.** Half this product is operated one-handed at a venue door, and the
 *     tier stepper and scanner controls are this component. `sm` is for dense dashboard
 *     toolbars only.
 *   - **No `transition-all`.** It forces layout recalculation every frame and animates
 *     properties nobody chose. Each variant lists what it animates.
 *   - **Disabled states are explicit,** never a blanket opacity on top of explicit colours —
 *     that double-dims into illegibility, which is exactly what happened to the inert
 *     "Get tickets" button in dark mode last time.
 */
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center gap-2 rounded-[var(--radius-pill)] text-sm font-semibold whitespace-nowrap outline-none select-none [touch-action:manipulation] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--canvas)] disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "grad-primary text-white shadow-[0_1px_2px_oklch(0_0_0/40%)] transition-[transform,box-shadow] duration-[var(--dur)] ease-[var(--ease)] hover:-translate-y-px hover:shadow-[var(--shadow-hover)] active:translate-y-0 active:scale-[0.98] disabled:bg-none disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)] disabled:shadow-none",
        /** The amber signature. At most one on any screen. */
        signature:
          "bg-[var(--forge)] text-[var(--forge-ink)] shadow-[0_1px_2px_oklch(0_0_0/40%)] transition-[transform,box-shadow,background-color] duration-[var(--dur)] ease-[var(--ease)] hover:-translate-y-px hover:shadow-[0_6px_20px_-6px_var(--forge)] active:translate-y-0 active:scale-[0.98] disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)] disabled:shadow-none",
        outline:
          "border border-[var(--line-strong)] bg-transparent text-[var(--ink)] transition-[background-color,border-color,transform] duration-[var(--dur)] ease-[var(--ease)] hover:bg-[var(--surface-raised)] active:scale-[0.98] disabled:text-[var(--ink-faint)]",
        secondary:
          "bg-[var(--surface-sunk)] text-[var(--ink)] border border-[var(--line)] transition-[background-color,border-color] duration-[var(--dur)] ease-[var(--ease)] hover:border-[var(--line-strong)] disabled:text-[var(--ink-faint)]",
        ghost:
          "text-[var(--ink-muted)] transition-colors duration-[var(--dur)] ease-[var(--ease)] hover:bg-[var(--surface-raised)] hover:text-[var(--ink)] disabled:text-[var(--ink-faint)]",
        destructive:
          "border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_88%)] text-[var(--critical)] transition-[background-color] duration-[var(--dur)] ease-[var(--ease)] hover:bg-[color-mix(in_oklch,var(--critical),transparent_80%)] focus-visible:ring-[var(--critical)] disabled:border-[var(--line)] disabled:text-[var(--ink-faint)]",
        link: "text-[var(--violet-text)] underline decoration-1 underline-offset-4 transition-colors duration-[var(--dur)] ease-[var(--ease)] hover:text-[var(--ink)] disabled:text-[var(--ink-faint)] disabled:no-underline",
      },
      size: {
        default: "h-11 px-5",
        sm: "h-9 px-4 text-[0.8rem]",
        lg: "h-12 px-7 text-base",
        icon: "size-11",
        "icon-sm": "size-9",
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
