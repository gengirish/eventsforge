import * as React from "react"

import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        // Matches Input — see the note there on the 16px floor and the lime focus ring.
        "flex field-sizing-content min-h-24 w-full rounded-[var(--radius-base)] border-[1.5px] border-[var(--line)] bg-[var(--surface)] px-3 py-2.5 text-base text-[var(--ink)] transition-[border-color,box-shadow] duration-[var(--dur)] ease-[var(--ease)] outline-none",
        "placeholder:text-[var(--ink-faint)]",
        "focus-visible:border-[var(--line-strong)] focus-visible:ring-3 focus-visible:ring-[var(--accent)]",
        "disabled:cursor-not-allowed disabled:bg-[var(--surface-sunk)] disabled:text-[var(--ink-faint)]",
        "aria-invalid:border-[var(--critical)] aria-invalid:focus-visible:ring-[color-mix(in_oklch,var(--critical),transparent_70%)]",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
