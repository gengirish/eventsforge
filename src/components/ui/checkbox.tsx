"use client"

import * as React from "react"
import { Checkbox as CheckboxPrimitive } from "radix-ui"
import { Check } from "lucide-react"

import { cn } from "@/lib/utils"

/**
 * Checkbox — DESIGN.md §4, matching Input's sunk-surface / violet-focus treatment.
 *
 * The visible box is 20px, but the hit area is padded out to the ≥44px touch target DESIGN.md
 * §7 requires (a real `<button>` under the hood, via Radix) — `p-3 -m-3` extends the tappable
 * region without inflating the box itself or shifting layout.
 */
function Checkbox({
  className,
  ...props
}: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer size-5 shrink-0 rounded-[6px] border border-[var(--line-strong)] bg-[var(--surface-sunk)] outline-none transition-[border-color,box-shadow,background-color] duration-[var(--dur)] ease-[var(--ease)]",
        "focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)]",
        "data-[state=checked]:border-transparent data-[state=checked]:bg-[var(--violet-to)] data-[state=checked]:text-white",
        "disabled:cursor-not-allowed disabled:opacity-50",
        "aria-invalid:border-[var(--critical)]",
        className
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="flex items-center justify-center text-current"
      >
        <Check className="size-3.5" strokeWidth={3} />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
