"use client";

import { useState } from "react";
import type { OrderMatchVerdict } from "@/lib/scan-resolve";
import { ScanSheet } from "@/components/scan/scan-sheet";
import { atTime } from "@/components/scan/scanner-status";

/**
 * The order picker (OrderPicker design, Phase 3).
 *
 * An order code names a purchase, not a person, so **nothing is checked in by opening this**.
 * The operator ticks who is actually standing there and confirms; the screen then runs each
 * ticked code through `processScan()` — the same resolver, queue and server latch as a typed
 * ticket code — one at a time. This sheet only chooses codes; it decides no verdict (hard rule 5).
 *
 * Rows that are already in or refunded are shown, disabled, with their state — "In 09:12" is
 * how a group arriving in two halves is sorted out at the door. Ready rows start ticked,
 * because the common case is the whole group at once.
 */
export function OrderPickerSheet({
  verdict,
  onCancel,
  onConfirm,
}: {
  verdict: OrderMatchVerdict;
  onCancel: () => void;
  onConfirm: (codes: string[]) => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(verdict.tickets.filter((t) => t.status === "ready").map((t) => t.id))
  );
  const count = verdict.tickets.filter((t) => selected.has(t.id)).length;
  const ready = verdict.tickets.filter((t) => t.status === "ready").length;

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <ScanSheet
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title={`Order ${verdict.reference}`}
      description={`${verdict.tickets.length} ticket${verdict.tickets.length === 1 ? "" : "s"} on this phone's list. Tick everyone who is here.`}
    >
      <ul className="divide-y divide-scan-line overflow-hidden rounded-[14px] border border-scan-line">
        {verdict.tickets.map((t) => {
          const disabled = t.status !== "ready";
          const status =
            t.status === "in"
              ? `In ${atTime(t.evidence?.at ?? null) ?? ""}`.trim()
              : t.status === "revoked"
                ? "Refunded"
                : "Not in";
          return (
            <li key={t.id}>
              <label
                className={`flex min-h-[60px] items-center gap-3 px-3 py-2 ${disabled ? "opacity-70" : "cursor-pointer"}`}
              >
                <input
                  type="checkbox"
                  checked={selected.has(t.id)}
                  disabled={disabled}
                  onChange={() => toggle(t.id)}
                  className="size-6 shrink-0 accent-scan-accent-strong"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[16px] font-semibold">{t.name}</span>
                  <span className="block truncate text-[13px] text-scan-muted">{t.tierName}</span>
                  {/* Its own line and never truncated: the -NN suffix is the only part that
                      tells the rows of one order apart. */}
                  <span className="block font-[family-name:var(--font-mono)] text-[14px] leading-tight break-all text-scan-muted">
                    {t.code}
                  </span>
                </span>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-1 text-[13px] font-semibold ${
                    t.status === "in"
                      ? "bg-status-wait-bg text-status-wait-ink"
                      : t.status === "revoked"
                        ? "bg-status-off-bg text-status-off-ink"
                        : "bg-scan-canvas text-scan-muted"
                  }`}
                >
                  {status}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {ready === 0 ? (
        <p className="mt-3 text-[15px] text-scan-muted">Everyone on this order is already in or refunded.</p>
      ) : null}
      <div className="mt-4 flex flex-col gap-2">
        <button
          type="button"
          disabled={count === 0}
          onClick={() =>
            onConfirm(verdict.tickets.filter((t) => selected.has(t.id)).map((t) => t.code))
          }
          className="min-h-12 w-full rounded-[14px] bg-scan-accent-strong text-[17px] font-bold text-white disabled:opacity-50"
        >
          {count === 0 ? "Tick someone to check in" : `Check in ${count} ${count === 1 ? "person" : "people"}`}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="min-h-12 w-full rounded-[14px] border-2 border-scan-line text-[17px] font-bold"
        >
          Cancel
        </button>
      </div>
    </ScanSheet>
  );
}
