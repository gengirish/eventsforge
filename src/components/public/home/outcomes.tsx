import Link from "next/link";
import { HOME_OUTCOMES, HOME_STEPS } from "@/lib/constants";
import { helpHref } from "@/lib/help/links";

/**
 * What EventsForge does, in three outcomes (Sell / Register / Scan) and three steps.
 *
 * The copy lives in `src/lib/constants.ts` next to the source of each claim. This component
 * only lays it out. Each block ends in a link to the help article that explains it: a
 * prospect who wants the detail gets the real page, not marketing copy.
 */
export function Outcomes() {
  return (
    <section aria-labelledby="what-it-does" className="space-y-10">
      <div className="max-w-[60ch] space-y-3">
        <p className="label-caps text-[var(--ink-muted)]">What it does</p>
        <h2 id="what-it-does" className="text-[clamp(1.6rem,4vw,2.1rem)] leading-tight tracking-[-0.02em] text-balance">
          Selling, registration and the door, in one place.
        </h2>
      </div>

      <ul className="grid gap-4 md:grid-cols-3">
        {HOME_OUTCOMES.map((o) => (
          <li
            key={o.key}
            className="flex flex-col rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-6"
          >
            <p className="label-caps text-[var(--violet-text)]">{o.eyebrow}</p>
            <h3 className="mt-2 text-xl leading-snug tracking-[-0.01em]">{o.title}</h3>
            <p className="mt-3 text-[var(--ink-muted)]">{o.body}</p>
            <ul className="mt-4 space-y-2 text-sm">
              {o.points.map((pt) => (
                <li key={pt} className="flex gap-2">
                  <span aria-hidden="true" className="mt-[0.45rem] size-1.5 shrink-0 rounded-full bg-[var(--violet-text)]" />
                  {pt}
                </li>
              ))}
            </ul>
            <Link
              href={helpHref(o.help)}
              className="mt-auto inline-flex min-h-11 items-center pt-4 text-sm font-semibold text-[var(--violet-text)] underline decoration-1 underline-offset-4 hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            >
              {o.helpLabel}
              <span className="sr-only"> (help article)</span>
            </Link>
          </li>
        ))}
      </ul>

      <section aria-labelledby="how-it-works" className="rounded-[var(--radius-lg)] border border-[var(--line)] p-6 sm:p-8">
        <h3 id="how-it-works" className="label-caps text-[var(--ink-muted)]">
          Create, publish, scan
        </h3>
        <ol className="mt-5 grid gap-6 sm:grid-cols-3">
          {HOME_STEPS.map((s) => (
            <li key={s.n} className="flex gap-4">
              <span
                aria-hidden="true"
                className="numeric flex size-9 shrink-0 items-center justify-center rounded-full border border-[var(--line-strong)] text-sm font-bold"
              >
                {s.n}
              </span>
              <div>
                <p className="font-semibold">{s.title}</p>
                <p className="text-sm text-[var(--ink-muted)]">{s.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>
    </section>
  );
}
