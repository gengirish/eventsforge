"use client";

import { useId, useState } from "react";
import { Search } from "lucide-react";
import type { QueuedCheckin } from "@/lib/scanner-store";
import type { ScanMode } from "@/components/scan/scan-mode";
import type { ProgressManifest } from "@/components/scan/scanner-status";
import { atTime } from "@/components/scan/scanner-status";
import { ScanSheet } from "@/components/scan/scan-sheet";
import { NAME_SEARCH_MIN_CHARS, searchByName } from "@/components/scan/name-search";

/**
 * "Search by name" — a sheet over the scanner. Reads the cached list only (works offline), and a
 * pick hands a **code** back to the screen, which runs it through the same resolver as typing it.
 * Nothing here checks anyone in. See `name-search.ts`.
 */
export function NameSearchSheet({
  open,
  onOpenChange,
  mode,
  manifest,
  queue,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: ScanMode;
  manifest: ProgressManifest | null;
  queue: readonly QueuedCheckin[];
  onPick: (code: string) => void;
}) {
  const [query, setQuery] = useState("");
  const inputId = useId();
  const result = manifest ? searchByName({ query, mode, manifest, queue }) : null;
  const food = mode === "food";

  // A count announced politely as it changes, so a screen-reader user typing knows the list moved
  // without tabbing through it. Not a role="status": that is the verdict's.
  const summary = !manifest
    ? "This phone has no list downloaded."
    : result?.kind === "too_short"
      ? `Type at least ${NAME_SEARCH_MIN_CHARS} letters of a name.`
      : result && result.total === 0
        ? `No one on this phone's list matches “${query.trim()}”.`
        : result && result.total > result.matches.length
          ? `Showing ${result.matches.length} of ${result.total} — keep typing to narrow it down.`
          : result
            ? `${result.total} ${result.total === 1 ? "match" : "matches"}`
            : "";

  return (
    <ScanSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        onOpenChange(next);
      }}
      title="Search by name"
      description={
        food
          ? "Finds meal coupons on this phone's list. Works offline. Picking one checks it like a scanned coupon."
          : "Finds tickets on this phone's list. Works offline. Picking one checks it like a scanned ticket."
      }
    >
      <label htmlFor={inputId} className="mb-1.5 block text-[13px] text-scan-muted">
        Attendee name
      </label>
      <div className="relative h-12 rounded-[12px] border border-scan-field-line bg-scan-canvas focus-within:border-scan-accent focus-within:ring-2 focus-within:ring-scan-accent/50">
        <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-scan-muted" />
        <input
          id={inputId}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          placeholder="e.g. Priya Sha"
          className="h-full w-full rounded-[12px] bg-transparent pr-3 pl-10 text-base text-scan-ink placeholder:text-scan-placeholder focus:outline-none"
        />
      </div>
      <p aria-live="polite" data-testid="name-search-summary" className="mt-2 text-[13px] text-scan-muted">
        {summary}
      </p>

      {result?.kind === "results" && result.matches.length > 0 ? (
        <ul className="mt-2 divide-y divide-scan-line overflow-hidden rounded-[14px] border border-scan-line">
          {result.matches.map((m) => (
            <li key={m.code}>
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  onPick(m.code);
                }}
                className="flex min-h-[60px] w-full items-center gap-3 px-3 py-2 text-left hover:bg-scan-canvas focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-scan-accent"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[16px] font-semibold">{m.name}</span>
                  {m.tierName ? <span className="block truncate text-[13px] text-scan-muted">{m.tierName}</span> : null}
                  <span className="block font-[family-name:var(--font-mono)] text-[13px] leading-tight break-all text-scan-muted">
                    {m.code}
                  </span>
                </span>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-1 text-[13px] font-semibold ${
                    m.status === "in"
                      ? "bg-status-wait-bg text-status-wait-ink"
                      : m.status === "revoked"
                        ? "bg-status-off-bg text-status-off-ink"
                        : "bg-scan-canvas text-scan-muted"
                  }`}
                >
                  {m.status === "in"
                    ? `${food ? "Served" : "In"} ${atTime(m.at) ?? ""}`.trim()
                    : m.status === "revoked"
                      ? "Refunded"
                      : food
                        ? "Not served"
                        : "Not in"}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </ScanSheet>
  );
}
