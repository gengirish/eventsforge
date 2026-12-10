"use client";

import { useState } from "react";
import { ChevronLeft, Loader2, RefreshCw } from "lucide-react";
import { HelpLink } from "@/components/help/help-link";
import { ScanSheet } from "@/components/scan/scan-sheet";
import type { SyncChip } from "@/components/scan/scanner-status";

/**
 * The scanner's top bar: Exit, the event, who this phone is, and the sync chip.
 *
 * The chip is the only sync status on the screen and it is a button, because the next question
 * after "3 waiting" is always "so what do I do?" — the answer lives in the sheet it opens, with
 * **Re-download list** in it, rather than as a bare refresh icon nobody could name (F6).
 */
export function ScannerTopBar({
  eventTitle,
  roleLine,
  chip,
  onExit,
  sheet,
}: {
  eventTitle: string;
  /** "Door · Ravi" */
  roleLine: string;
  chip: SyncChip;
  onExit: () => void;
  sheet: SyncSheetProps;
}) {
  const [open, setOpen] = useState(false);

  // Static strings per tone; an interpolated Tailwind class is purged silently.
  const toneClasses: Record<SyncChip["tone"], { pill: string; dot: string }> = {
    ok: { pill: "bg-status-ok-bg text-status-ok-ink", dot: "bg-verdict-admit" },
    waiting: { pill: "bg-status-wait-bg text-status-wait-ink", dot: "bg-verdict-repeat" },
    offline: { pill: "bg-status-off-bg text-status-off-ink", dot: "bg-status-off-dot" },
    none: { pill: "bg-scan-surface text-scan-muted", dot: "bg-scan-muted" },
  };
  const tone = toneClasses[chip.tone];

  return (
    <header className="flex items-center gap-2 px-3 pb-1.5 [padding-top:max(0.625rem,env(safe-area-inset-top))]">
      <button
        type="button"
        onClick={onExit}
        aria-label="Exit scanner"
        className="flex size-11 shrink-0 items-center justify-center rounded-[12px] border border-scan-line bg-scan-surface text-scan-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-scan-accent"
      >
        <ChevronLeft aria-hidden="true" className="size-5" />
      </button>
      <div className="min-w-0 flex-1">
        <p className="truncate text-base font-bold">{eventTitle}</p>
        <p className="truncate text-[13px] text-scan-muted">{roleLine}</p>
      </div>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`${chip.description} Open sync details.`}
        aria-haspopup="dialog"
        data-testid="sync-chip"
        className={`flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-scan-accent ${tone.pill}`}
      >
        <span aria-hidden="true" className={`size-2 rounded-full ${tone.dot}`} />
        <span aria-hidden="true">{chip.label}</span>
      </button>
      <ScanSheet open={open} onOpenChange={setOpen} title="Sync" description={chip.description}>
        <SyncSheetBody {...sheet} />
      </ScanSheet>
    </header>
  );
}

export type SyncSheetProps = {
  /** "This phone's list has 412 tickets, downloaded 8 min ago." */
  listSummary: string;
  pending: number;
  online: boolean;
  lastError: string | null;
  syncError: string | null;
  syncing: boolean;
  draining: boolean;
  onSyncNow: () => void;
  onRedownload: () => void;
};

function SyncSheetBody({
  listSummary,
  pending,
  online,
  lastError,
  syncError,
  syncing,
  draining,
  onSyncNow,
  onRedownload,
}: SyncSheetProps) {
  return (
    <div className="space-y-4">
      <div className="rounded-[14px] border border-scan-line bg-scan-canvas p-3 text-[15px]">
        <p>{listSummary}</p>
        {lastError && pending > 0 ? (
          <p className="mt-2 text-[13px] text-status-wait-ink">Last attempt: {lastError}.</p>
        ) : null}
        {syncError ? <p className="mt-2 text-[13px] text-status-wait-ink">{syncError}</p> : null}
      </div>

      <div className="grid gap-2">
        <button
          type="button"
          onClick={onSyncNow}
          disabled={!online || pending === 0 || draining}
          className="flex min-h-12 items-center justify-center gap-2 rounded-[12px] border border-scan-line bg-scan-surface text-[15px] font-semibold disabled:opacity-50"
        >
          {draining ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
          {pending > 0 ? `Send ${pending} waiting now` : "Nothing waiting to send"}
        </button>
        <button
          type="button"
          onClick={onRedownload}
          disabled={syncing || !online}
          className="flex min-h-12 items-center justify-center gap-2 rounded-[12px] bg-scan-accent-strong text-[15px] font-bold text-white disabled:opacity-50"
        >
          <RefreshCw aria-hidden="true" className={syncing ? "size-4 animate-spin" : "size-4"} />
          {syncing ? "Downloading…" : "Re-download list"}
        </button>
        {!online ? (
          <p className="text-[13px] text-scan-muted">
            Re-downloading needs signal. Scanning keeps working from the list already on this phone.
          </p>
        ) : null}
      </div>

      <div className="flex flex-col border-t border-scan-line pt-2">
        <HelpLink
          to="door/what-each-verdict-means"
          label="What the verdicts mean"
          className="min-h-11 text-[15px]"
        />
        <HelpLink
          to="door/entry-vs-food-mode"
          label="Entry and Food coupon modes"
          className="min-h-11 text-[15px]"
        />
      </div>
    </div>
  );
}
