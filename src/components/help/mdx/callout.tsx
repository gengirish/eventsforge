import type { ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * The aside every help article uses to raise the stakes on one paragraph.
 *
 * Built on `ErrorPanel`'s recipe from `src/components/dashboard/states.tsx` — a 1px status
 * border over the same colour mixed to 92% transparent — generalised to four tones, so a
 * warning in an article and a warning in the dashboard are visibly the same object.
 *
 * **No `role="alert"`.** `ErrorPanel` has one because it appears in response to something the
 * user just did. An article is not a live region: announcing four callouts on page load buries
 * the heading a screen-reader user actually navigated to. `role="note"` carries the semantic
 * without the interruption.
 *
 * **The title is a `<p>`, not a heading**, so a callout never enters the document outline and
 * cannot appear as a phantom section between two real ones.
 *
 * DESIGN.md §10 caps this at **one `warning` per article**: `--warning` (#f99c00) sits close
 * enough to the `--forge` signature (#f59e0b) that two on a page read as competing accents.
 */
const TONE = {
  note: {
    icon: Info,
    className: "border-[var(--line-strong)] bg-[var(--surface-raised)]",
    iconClassName: "text-[var(--ink-muted)]",
  },
  positive: {
    icon: CircleCheck,
    className:
      "border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_92%)]",
    iconClassName: "text-[var(--positive)]",
  },
  warning: {
    icon: TriangleAlert,
    className:
      "border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)]",
    iconClassName: "text-[var(--warning)]",
  },
  critical: {
    icon: CircleAlert,
    className:
      "border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)]",
    iconClassName: "text-[var(--critical)]",
  },
} as const;

export type CalloutTone = keyof typeof TONE;

export function Callout({
  tone = "note",
  title,
  children,
}: {
  tone?: CalloutTone;
  title?: string;
  children: ReactNode;
}) {
  const { icon: Icon, className, iconClassName } = TONE[tone];

  return (
    <div
      role="note"
      className={cn(
        // `not-prose` so the surrounding article's margins do not fight the panel's padding;
        // prose is re-applied to the body below, at the smaller scale.
        "not-prose my-6 flex gap-3 rounded-[var(--radius-base)] border px-4 py-3",
        className
      )}
    >
      <Icon aria-hidden="true" className={cn("mt-0.5 size-4 shrink-0", iconClassName)} />
      <div className="min-w-0 flex-1">
        {title ? <p className="text-sm font-semibold text-[var(--ink)]">{title}</p> : null}
        <div
          className={cn(
            "prose prose-forge max-w-none text-sm [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
            title && "mt-1"
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
