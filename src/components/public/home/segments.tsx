import { HOME_SEGMENTS } from "@/lib/constants";
import { FIELD_SEMANTIC_LABELS, FIELD_TYPE_LABELS } from "@/lib/field-type-labels";

/**
 * "Built for Indian event types": four cards, each showing registration fields the builder
 * really offers (names from `field-type-labels.ts`, the builder's own) and one line on why.
 */
export function Segments() {
  return (
    // The page's one lighter band (DESIGN.md stays dark-only: this is the raised `--surface`
    // navy with a hairline and a soft top highlight, not a light theme). Cards inside step
    // *down* to the canvas so the band reads as the lifted layer.
    <section
      aria-labelledby="segments"
      className="space-y-8 rounded-[var(--radius-xl)] border border-[var(--line-strong)] bg-[var(--surface)] bg-[linear-gradient(180deg,oklch(1_0_0/5%),transparent_40%)] px-5 py-10 sm:px-10 sm:py-14"
    >
      <div className="max-w-[60ch] space-y-3">
        <p className="label-caps text-[var(--ink-muted)]">Made for your kind of event</p>
        <h2 id="segments" className="text-[clamp(1.6rem,4vw,2.1rem)] leading-tight tracking-[-0.02em] text-balance">
          Ask the questions your event actually needs.
        </h2>
        <p className="text-[var(--ink-muted)]">
          Example registration questions, built from the field types in the form builder.
        </p>
      </div>
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {HOME_SEGMENTS.map((seg) => (
          <li
            key={seg.key}
            className="flex flex-col rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--canvas)] p-5"
          >
            <h3 className="text-lg">{seg.title}</h3>
            <ul aria-label={`Example questions for ${seg.title.toLowerCase()}`} className="mt-4 space-y-2">
              {seg.fields.map((f) => {
                const label = f.semantic ? FIELD_SEMANTIC_LABELS[f.semantic] : f.label;
                return (
                  <li
                    key={label}
                    className="flex items-baseline justify-between gap-3 rounded-[var(--radius-tight)] border border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-sm"
                  >
                    <span>{label}</span>
                    <span className="shrink-0 text-xs text-[var(--ink-muted)]">{FIELD_TYPE_LABELS[f.type]}</span>
                  </li>
                );
              })}
            </ul>
            <p className="mt-4 text-sm text-[var(--ink-muted)]">{seg.why}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
