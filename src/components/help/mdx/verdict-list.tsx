import {
  ALREADY_CHECKED_IN_HELP,
  ALREADY_REDEEMED_HELP,
  SCAN_REFUSAL_HELP,
} from "@/lib/help/verdicts";

type Entry = {
  heading: string;
  whatHappened: string;
  whatToDo: string;
  blame: boolean;
};

/**
 * The scanner's refusals, rendered from `SCAN_REFUSAL_HELP` — which is keyed by `ScanRefusal`,
 * so this list cannot fall behind the scanner it documents.
 *
 * **A `<dl>`, not a table.** Three columns of prose do not fit the 68ch measure DESIGN.md §5
 * fixes, and widening the article column to make one fit would break the rule for every other
 * page in the section. A description list is also what this actually is.
 *
 * The two "already used" outcomes are appended separately because neither is a `ScanRefusal`:
 * the check-in one is a zero-row conditional UPDATE and the meal one is its own verdict variant
 * carrying `at` and `by`. Flattening them into the record would mean typing the record more
 * loosely, and the type is the only thing keeping this honest.
 */
export function VerdictList() {
  const refusals = Object.values(SCAN_REFUSAL_HELP) as Entry[];
  const entries: Entry[] = [
    ...refusals,
    { ...ALREADY_CHECKED_IN_HELP },
    { ...ALREADY_REDEEMED_HELP },
  ];

  return (
    <dl className="not-prose my-6 space-y-4">
      {entries.map((entry) => (
        <div
          key={entry.heading}
          className="rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] px-4 py-3"
        >
          <dt className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--ink)]">
            {entry.heading}
            {entry.blame ? (
              <span className="label-caps rounded-[var(--radius-pill)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_88%)] px-2 py-0.5 text-[var(--critical)]">
                Do not admit
              </span>
            ) : null}
          </dt>
          <dd className="mt-2 space-y-1.5 text-sm text-[var(--ink-muted)]">
            <p>{entry.whatHappened}</p>
            <p className="text-[var(--ink)]">{entry.whatToDo}</p>
          </dd>
        </div>
      ))}
    </dl>
  );
}
