import Link from "next/link";
import { SPLIT_ROWS, SplitSection } from "@/components/public/home/split-section";
import { HOME_OUTCOMES } from "@/lib/constants";
import { helpHref } from "@/lib/help/links";

/**
 * What EventsForge does, in three outcomes: Sell, Register, Scan.
 *
 * The copy lives in `src/lib/constants.ts` next to the source of each claim. This component
 * only lays it out. Each row ends in a link to the help article that explains it: a prospect
 * who wants the detail gets the real page, not marketing copy.
 */
export function Outcomes() {
  return (
    <SplitSection id="what-it-does" title="Selling, registration and the door, in one place.">
      <ul className={SPLIT_ROWS}>
        {HOME_OUTCOMES.map((o) => (
          <li key={o.key} className="grid gap-2 py-6 sm:grid-cols-[6rem_minmax(0,1fr)] sm:gap-6">
            <p className="label-caps pt-1 text-[var(--ink-muted)]">{o.eyebrow}</p>
            <div>
              <h3 className="text-lg leading-snug">{o.title}</h3>
              <p className="mt-2 max-w-[60ch] text-[var(--ink-muted)]">{o.body}</p>
              <Link
                href={helpHref(o.help)}
                className="mt-1 inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-tight)] text-sm font-semibold text-[var(--violet-text)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
              >
                {o.helpLabel} <span aria-hidden="true">→</span>
                <span className="sr-only"> (help article)</span>
              </Link>
            </div>
          </li>
        ))}
      </ul>
    </SplitSection>
  );
}
