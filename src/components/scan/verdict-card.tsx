"use client";

import { useEffect, useRef } from "react";
import { Check, Repeat, Search, TriangleAlert, X } from "lucide-react";
import { batchLine, type VerdictBatch, type VerdictTone, type VerdictView } from "@/components/scan/verdict-copy";

/**
 * The verdict, full screen. Layout only: **every word on it comes from `verdictView()`** and which
 * card to show was decided by `resolveScan()` (hard rule 5). Nothing here records anything.
 *
 * Drawn from the Admit / AlreadyIn / NotFound designs (2026-12 redesign, Phase 3):
 *
 * - **Icon and word before colour.** A 112–132 px icon disc, then the word in capitals (CSS
 *   uppercase only, so a screen reader says "Admit", not "A-D-M-I-T").
 * - **Green clears itself, with a visible countdown.** The bar empties over `resumeMs`, the
 *   same constant the timer in `scanner-screen.tsx` uses, and a tap anywhere clears it sooner.
 *   Under reduced motion the bar stays still and the sentence beside it carries the time.
 * - **Everything else stays until "Back to scanning".** An amber or red card that vanished on its
 *   own is a refusal nobody read (F1).
 * - **The middle scrolls; the buttons never do.** A long "Before turning them away" box on a
 *   360×740 phone must not push the way out of the card below the fold.
 *
 * Accessibility (Phase 4):
 *
 * - **The card is not its own live region.** A live region that mounts already filled is
 *   announced unreliably (often not at all), and this card remounts for every scan. The screen
 *   keeps one always-mounted `aria-live="assertive"` region and fills it from
 *   `verdictAnnouncement()` — see `scanner-screen.tsx`.
 * - **The page behind is `inert` while a card is up**, so Tab cannot wander into controls the
 *   card is covering; the screen also puts focus back where it was when the card goes.
 * - **Esc dismisses**, like every sheet on this screen.
 */

const TONE: Record<
  VerdictTone,
  { card: string; disc: string; panel: string; primary: string; secondary: string; meta: string }
> = {
  admit: {
    card: "bg-verdict-admit text-verdict-admit-ink",
    disc: "bg-verdict-admit-ink text-verdict-admit",
    panel: "bg-verdict-admit-ink/10",
    primary: "bg-verdict-admit-ink text-verdict-admit",
    secondary: "border-2 border-verdict-admit-ink/60",
    meta: "text-verdict-admit-ink/90",
  },
  repeat: {
    card: "bg-verdict-repeat text-verdict-repeat-ink",
    disc: "bg-verdict-repeat-ink text-verdict-repeat",
    panel: "bg-verdict-repeat-panel",
    primary: "bg-verdict-repeat-ink text-verdict-repeat",
    secondary: "border-2 border-verdict-repeat-ink/60",
    meta: "text-verdict-repeat-ink/80",
  },
  refuse: {
    card: "bg-verdict-refuse text-verdict-refuse-ink",
    disc: "bg-verdict-refuse-ink text-verdict-refuse",
    panel: "bg-verdict-refuse-panel",
    primary: "bg-verdict-refuse-ink text-verdict-refuse",
    secondary: "border-2 border-verdict-refuse-ink/70",
    meta: "text-verdict-refuse-ink/85",
  },
  info: {
    card: "bg-scan-canvas text-scan-ink",
    disc: "bg-scan-accent-strong text-white",
    panel: "border border-scan-line bg-scan-surface",
    primary: "bg-scan-accent-strong text-white",
    secondary: "border-2 border-scan-line",
    meta: "text-scan-muted",
  },
};

function ToneIcon({ view }: { view: VerdictView }) {
  const cls = "size-[55%]";
  if (view.tone === "admit") return <Check aria-hidden="true" strokeWidth={3} className={cls} />;
  if (view.tone === "repeat") return <TriangleAlert aria-hidden="true" strokeWidth={2.5} className={cls} />;
  if (view.tone === "info") return <Repeat aria-hidden="true" strokeWidth={2.5} className={cls} />;
  return <X aria-hidden="true" strokeWidth={3} className={cls} />;
}

export function VerdictCard({
  view,
  modeLabel,
  operator,
  progress,
  batch,
  resumeMs,
  onDismiss,
  onAction,
  onUseSuggestion,
  onSearch,
}: {
  view: VerdictView;
  /** "Entry" / "Food coupon" — what the phone was doing when it said this. */
  modeLabel: string;
  operator: string | null;
  /** "12 of 400 in", for the green card's corner. */
  progress: string | null;
  /** Set when this card closes an order-picker batch. */
  batch: VerdictBatch | null;
  /** The green card's auto-clear, in ms; `null` for every card that waits for a tap. */
  resumeMs: number | null;
  onDismiss: () => void;
  onAction: (action: NonNullable<VerdictView["action"]>) => void;
  onUseSuggestion: (code: string) => void;
  /** Opens "Search by name"; shown only when `view.searchable`. */
  onSearch: () => void;
}) {
  const t = TONE[view.tone];
  const auto = resumeMs !== null;
  const primaryRef = useRef<HTMLButtonElement>(null);

  // A card that waits for a human takes the keyboard focus, so Enter — the key that just
  // submitted the code — is not sent on to whatever the card is covering.
  useEffect(() => {
    if (!auto) primaryRef.current?.focus();
  }, [auto]);

  const cardRef = useRef<HTMLDivElement>(null);

  /*
   * The green card's clock starts HERE, when the card has been committed — not when the verdict
   * was set. On a slow phone the two are far apart: measured at 4× CPU throttling, a timer started
   * at `setState` had spent 1.6 s of its 2 s before the card painted, and the card showed for
   * 0.4 s. Started on mount, the timer and the countdown bar (which animates from first paint)
   * share a start, so "Camera resumes in 2 s" is true on every phone.
   */
  useEffect(() => {
    if (resumeMs === null) return;
    const id = window.setTimeout(onDismiss, resumeMs);
    return () => window.clearTimeout(id);
  }, [resumeMs, onDismiss]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onDismiss();
        return;
      }
      // A real focus trap. `inert` behind the card stops Tab reaching covered controls, but Tab
      // from the last button would still leave the page; wrap it round instead.
      if (e.key !== "Tab" || !cardRef.current) return;
      const focusable = [...cardRef.current.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]")];
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && cardRef.current.contains(active);
      if (e.shiftKey && (active === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDismiss]);

  const batchText = batchLine(batch, view.tone);

  return (
    <div
      ref={cardRef}
      data-testid="verdict-card"
      data-tone={view.tone}
      // Green: a tap anywhere scans the next person sooner. The "Next scan" button is the
      // keyboard path to the same thing.
      onClick={auto ? onDismiss : undefined}
      className={`fixed inset-0 z-40 flex flex-col ${t.card} [padding-top:max(0.75rem,env(safe-area-inset-top))] [padding-bottom:max(1rem,env(safe-area-inset-bottom))]`}
    >
      <div className={`flex items-center justify-between gap-3 px-5 text-[13px] font-semibold ${t.meta}`}>
        <span className="min-w-0 truncate">
          {modeLabel}
          {operator ? ` · ${operator}` : ""}
        </span>
        <span className="shrink-0">{auto ? progress : "Stays until you tap"}</span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-4">
        <div className="flex flex-col items-center text-center">
          <div
            aria-hidden="true"
            className={`flex size-[clamp(88px,16dvh,132px)] items-center justify-center rounded-full ${t.disc}`}
          >
            <ToneIcon view={view} />
          </div>
          <p
            data-testid="verdict-word"
            className="mt-4 font-sans text-[clamp(2.25rem,11vw,3.5rem)] leading-[0.95] font-black tracking-tight uppercase"
          >
            {view.word}
          </p>
          {view.name ? (
            <p className="mt-3 text-[clamp(1.5rem,7vw,2rem)] leading-tight font-bold break-words">{view.name}</p>
          ) : null}
          {view.input ? (
            <p className="mt-3 rounded-[10px] border-2 border-current/40 px-3 py-1 font-[family-name:var(--font-mono)] text-xl font-bold break-all">
              {view.input}
            </p>
          ) : null}
          {view.chips.length > 0 ? (
            <div className="mt-3 flex flex-wrap justify-center gap-2">
              {view.chips.map((c) => (
                <span
                  key={c.label}
                  className={`rounded-full border border-current/40 px-3 py-1 text-[15px] font-semibold ${
                    c.mono ? "font-[family-name:var(--font-mono)]" : ""
                  }`}
                >
                  {c.label}
                </span>
              ))}
            </div>
          ) : null}
          {[...view.lines, ...(batchText ? [batchText] : [])].map((line) => (
            <p key={line} className="mt-3 max-w-md text-[17px] leading-snug font-medium">
              {line}
            </p>
          ))}
          {view.status ? <p className={`mt-2 text-[15px] font-semibold ${t.meta}`}>{view.status}</p> : null}
        </div>

        {view.rows.length > 0 ? (
          <dl className={`mx-auto mt-5 w-full max-w-md rounded-[16px] px-4 py-2 ${t.panel}`}>
            {view.rows.map((r) => (
              <div key={r.label} className="flex items-baseline justify-between gap-4 border-b border-current/15 py-2.5 last:border-0">
                <dt className="text-[15px] font-medium opacity-85">{r.label}</dt>
                <dd className="text-right text-[17px] font-bold">{r.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        {view.box ? (
          <div className={`mx-auto mt-5 w-full max-w-md rounded-[16px] px-4 py-3 ${t.panel}`}>
            <p className="text-[15px] font-bold">{view.box.title}</p>
            <p className="mt-1 text-[15px] leading-snug">{view.box.body}</p>
          </div>
        ) : null}

        {view.suggestions.length > 0 ? (
          <div className="mx-auto mt-5 w-full max-w-md">
            <p className="text-[15px] font-bold">Did you mean</p>
            <ul className="mt-2 space-y-2">
              {view.suggestions.map((s) => (
                <li
                  key={s.code}
                  className="flex items-center justify-between gap-3 rounded-[14px] bg-white px-3 py-2 text-scan-canvas"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-[16px] font-bold">{s.name}</span>
                    <span className="block font-[family-name:var(--font-mono)] text-[14px] text-scan-canvas/75">
                      {s.code}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => onUseSuggestion(s.code)}
                    className="min-h-11 shrink-0 rounded-[10px] bg-scan-accent-strong px-4 text-[15px] font-bold text-white"
                  >
                    Use this
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="h-4 shrink-0" />
      </div>

      <div className="shrink-0 px-5 pt-3">
        {auto ? (
          <>
            <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-current/20">
              <div
                // The duration is the timer's own constant, so the bar and the timer agree.
                style={{ "--countdown-ms": `${resumeMs}ms` } as React.CSSProperties}
                className="h-full origin-left rounded-full bg-current animate-[verdict-countdown_var(--countdown-ms)_linear_forwards] motion-reduce:animate-none"
              />
            </div>
            <p className={`mt-2 text-center text-[13px] font-semibold ${t.meta}`}>
              Camera resumes in {Math.round(resumeMs / 1000)} s · tap anywhere to scan now
            </p>
            <button
              type="button"
              onClick={onDismiss}
              className={`mt-3 min-h-12 w-full rounded-[14px] text-[17px] font-bold ${t.primary}`}
            >
              Next scan
            </button>
          </>
        ) : (
          <div className="flex flex-col gap-2">
            {view.action ? (
              <button
                type="button"
                onClick={() => onAction(view.action!)}
                className={`min-h-12 w-full rounded-[14px] text-[17px] font-bold ${t.secondary}`}
              >
                {view.action.label}
              </button>
            ) : null}
            <div className={view.searchable ? "grid grid-cols-2 gap-2" : ""}>
              {view.searchable ? (
                <button
                  type="button"
                  onClick={onSearch}
                  className={`flex min-h-12 w-full items-center justify-center gap-1.5 rounded-[14px] px-2 text-[16px] font-bold ${t.secondary}`}
                >
                  <Search aria-hidden="true" className="size-5 shrink-0" />
                  Search by name
                </button>
              ) : null}
              <button
                ref={primaryRef}
                type="button"
                onClick={onDismiss}
                className={`min-h-12 w-full rounded-[14px] px-2 text-[16px] font-bold ${t.primary}`}
              >
                Back to scanning
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
