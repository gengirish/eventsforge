import type { ProgressSummary } from "@/components/scan/scanner-status";

/**
 * "12 of 400 checked in · on this phone". Copy and arithmetic come from `progressSummary()`; see
 * there for why the scope is stated and why there is no "to go" yet.
 */
export function ScanProgress({ summary }: { summary: ProgressSummary | null }) {
  if (!summary) return null;
  const pct = Math.round(summary.fraction * 100);
  return (
    <section aria-label="Progress" className="px-4 pb-3 pt-1.5">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <p className="text-[15px]">
          <span className="numeric text-[22px] font-extrabold">{summary.done}</span>
          <span className="text-scan-muted"> {summary.ofTotal}</span>
        </p>
        <p className="text-[13px] text-scan-muted">{summary.scope}</p>
      </div>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={summary.total}
        aria-valuenow={summary.done}
        aria-valuetext={`${summary.done} ${summary.ofTotal} ${summary.scope}`}
        className="h-1.5 overflow-hidden rounded-full bg-scan-track"
      >
        <div className="h-full bg-scan-accent transition-[width]" style={{ width: `${pct}%` }} />
      </div>
    </section>
  );
}
