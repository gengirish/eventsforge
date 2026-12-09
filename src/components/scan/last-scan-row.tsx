"use client";

import { useState } from "react";
import { Check, Info, TriangleAlert, X } from "lucide-react";
import { listQueue, queueKind, type QueuedCheckin } from "@/lib/scanner-store";
import { ScanSheet } from "@/components/scan/scan-sheet";
import { atTime, relativeAgo, type LastScanTone } from "@/components/scan/scanner-status";

/**
 * "Last scan" and its History sheet.
 *
 * The row answers the question a volunteer asks two seconds after a green card has cleared —
 * *"did that one go through?"* — without making them scan again (which would now, correctly,
 * come back amber). History lists this phone's own recorded check-ins and meals, read from the
 * offline queue, so it survives a reload and works with no signal. Refused scans are not in it:
 * nothing was recorded for them, and the queue is the record.
 */
export function LastScanRow({
  eventId,
  last,
}: {
  eventId: string;
  last: { tone: LastScanTone; title: string; detail: string } | null;
}) {
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<QueuedCheckin[] | null>(null);

  async function openHistory() {
    setOpen(true);
    setEntries(null);
    const all = await listQueue(eventId).catch(() => [] as QueuedCheckin[]);
    setEntries([...all].sort((a, b) => b.scannedAt.localeCompare(a.scannedAt)).slice(0, 50));
  }

  const icon: Record<LastScanTone, { cls: string; node: React.ReactNode }> = {
    admit: { cls: "bg-verdict-admit text-verdict-admit-ink", node: <Check aria-hidden="true" className="size-4" strokeWidth={3} /> },
    repeat: { cls: "bg-verdict-repeat text-verdict-repeat-ink", node: <TriangleAlert aria-hidden="true" className="size-4" /> },
    refuse: { cls: "bg-verdict-refuse text-verdict-refuse-ink", node: <X aria-hidden="true" className="size-4" strokeWidth={3} /> },
    info: { cls: "bg-scan-accent-strong text-white", node: <Info aria-hidden="true" className="size-4" /> },
  };

  return (
    <div className="mx-4 mt-3 flex items-center gap-2.5 rounded-[14px] border border-scan-line bg-scan-surface py-1 pl-3 pr-1">
      {last ? (
        <>
          <span className={`flex size-7 shrink-0 items-center justify-center rounded-full ${icon[last.tone].cls}`}>
            {icon[last.tone].node}
          </span>
          <div className="min-w-0 flex-1 py-1.5">
            <p className="sr-only">Last scan:</p>
            <p className="truncate text-[15px] font-semibold">{last.title}</p>
            <p className="truncate text-[13px] text-scan-muted">{last.detail}</p>
          </div>
        </>
      ) : (
        <p className="min-w-0 flex-1 py-3 text-[15px] text-scan-muted">No scans yet on this phone</p>
      )}
      <button
        type="button"
        onClick={() => void openHistory()}
        aria-haspopup="dialog"
        className="min-h-11 shrink-0 rounded-[10px] px-3 text-[14px] font-semibold text-scan-link hover:text-scan-link-hover focus-visible:outline-2 focus-visible:outline-scan-accent"
      >
        History
      </button>

      <ScanSheet
        open={open}
        onOpenChange={setOpen}
        title="Scan history"
        description="Check-ins and meals recorded on this phone, newest first."
      >
        {entries === null ? (
          <p className="py-6 text-center text-[15px] text-scan-muted">Loading…</p>
        ) : entries.length === 0 ? (
          <p className="py-6 text-center text-[15px] text-scan-muted">Nothing recorded on this phone yet.</p>
        ) : (
          <HistoryList entries={entries} />
        )}
      </ScanSheet>
    </div>
  );
}

function HistoryList({ entries }: { entries: QueuedCheckin[] }) {
  // Read once per open; the sheet is a snapshot, not a live feed.
  const [now] = useState(() => Date.now());
  return (
    <ul className="divide-y divide-scan-line">
      {entries.map((e) => {
        const meal = queueKind(e) === "meal";
        const status =
          e.status === "pending"
            ? "Waiting to sync"
            : e.status === "sent"
              ? "Synced"
              : e.rejectedReason
                ? "Refused by the server"
                : "Not recorded";
        return (
          <li key={e.id} className="flex items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <p className="truncate text-[15px] font-semibold">{e.name ?? e.code ?? "Unnamed ticket"}</p>
              <p className="truncate text-[13px] text-scan-muted">
                {meal ? "Meal" : "Check-in"} · {atTime(e.scannedAt)} · {relativeAgo(e.scannedAt, now)}
              </p>
            </div>
            <span
              className={`shrink-0 text-[13px] font-semibold ${
                e.status === "pending" ? "text-status-wait-ink" : e.status === "sent" ? "text-status-ok-ink" : "text-status-off-ink"
              }`}
            >
              {status}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
