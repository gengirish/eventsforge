"use client";

import { useRef, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Download, Loader2, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * Search, filters and the export button for `/dashboard/events/[id]/attendees`.
 *
 * Modelled on `order-filters.tsx` and deliberately so — same URL-is-the-state rule, same
 * debounce, same `page` reset. Two ops screens whose filter rows behave differently is a small
 * cruelty to whoever uses both on the same afternoon.
 *
 * **The export link carries the current filters.** That is the whole reason it lives in this
 * component rather than in the page header: the filters are in `useSearchParams()` here, and
 * the alternative — rebuilding the query string server-side — is a second place the mapping
 * from filter to param has to be right. An organizer who narrows to "5 km, not yet checked in"
 * and presses Export gets those rows, because the same query string reaches the same
 * `attendeeWhere()`.
 */

const ALL = "__all__";

const STATUSES = [
  { value: "ISSUED", label: "Issued" },
  { value: "REFUNDED", label: "Refunded" },
  { value: "VOIDED", label: "Voided" },
] as const;

const CHECKED_IN = [
  { value: "yes", label: "Checked in" },
  { value: "no", label: "Not checked in" },
] as const;

export function AttendeeFilters({
  eventId,
  tiers,
}: {
  eventId: string;
  tiers: { id: string; name: string }[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();

  const q = params.get("q") ?? "";
  const [text, setText] = useState(q);
  const [syncedQ, setSyncedQ] = useState(q);

  // Adjusted during render rather than in an effect, and compared against the last URL value we
  // synced rather than against `text` — see the same block in `order-filters.tsx` for why both
  // of those matter (it is what stops the box fighting the user mid-type).
  if (q !== syncedQ) {
    setSyncedQ(q);
    setText(q);
  }

  function push(next: URLSearchParams) {
    const query = next.toString();
    startTransition(() => {
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    });
  }

  function setParam(key: string, value: string | null) {
    const next = new URLSearchParams(params.toString());
    if (value === null || value === "" || value === ALL) next.delete(key);
    else next.set(key, value);
    // Any filter change re-shapes the result set, so the page number goes with it. Without this
    // a search typed on page 7 keeps `page=7` and lands on an empty page — the organizer reads
    // "no attendees match" for somebody sitting on page 1.
    next.delete("page");
    push(next);
  }

  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  function onText(value: string) {
    setText(value);
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => setParam("q", value.trim() || null), 300);
  }

  const tierId = params.get("tierId") ?? ALL;
  const status = params.get("status") ?? ALL;
  const checkedIn = params.get("checkedIn") ?? ALL;
  const active = Boolean(
    q || params.get("tierId") || params.get("status") || params.get("checkedIn")
  );

  /*
   * `page` and `pageSize` are stripped from the export link. They are a position within the
   * screen's result set and mean nothing to a file: an organizer on page 3 pressing Export
   * wants every matching attendee, not rows 101–150.
   */
  const exportParams = new URLSearchParams(params.toString());
  exportParams.delete("page");
  exportParams.delete("pageSize");
  const exportQuery = exportParams.toString();
  const exportHref = `/api/events/${eventId}/attendees/export${exportQuery ? `?${exportQuery}` : ""}`;

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="relative min-w-[16rem] flex-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--ink-faint)]"
        />
        <Input
          type="search"
          value={text}
          onChange={(e) => onText(e.target.value)}
          placeholder="Search name, email, ticket code or order"
          aria-label="Search attendees by name, email, ticket code or order reference"
          className="pl-9"
        />
        {pending ? (
          <Loader2
            aria-hidden="true"
            className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-[var(--ink-faint)]"
          />
        ) : null}
      </div>

      <Select value={tierId} onValueChange={(v) => setParam("tierId", v)}>
        <SelectTrigger className="w-[13rem]" aria-label="Filter by ticket type">
          <SelectValue placeholder="Any ticket type" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any ticket type</SelectItem>
          {tiers.map((t) => (
            <SelectItem key={t.id} value={t.id}>
              {t.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={checkedIn} onValueChange={(v) => setParam("checkedIn", v)}>
        <SelectTrigger className="w-[12rem]" aria-label="Filter by check-in state">
          <SelectValue placeholder="Any check-in" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any check-in</SelectItem>
          {CHECKED_IN.map((c) => (
            <SelectItem key={c.value} value={c.value}>
              {c.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={status} onValueChange={(v) => setParam("status", v)}>
        <SelectTrigger className="w-[11rem]" aria-label="Filter by ticket status">
          <SelectValue placeholder="Any status" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any status</SelectItem>
          {STATUSES.map((s) => (
            <SelectItem key={s.value} value={s.value}>
              {s.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {active ? (
        <Button type="button" variant="ghost" size="sm" onClick={() => push(new URLSearchParams())}>
          <X aria-hidden="true" className="size-4" />
          Clear
        </Button>
      ) : null}

      {/*
        A plain anchor, not a fetch. The response is a streamed `Content-Disposition: attachment`,
        so the browser's own download machinery is exactly right — it starts writing to disk as
        bytes arrive rather than buffering a 12,000-row file in memory first, and a slow export
        does not pin a React state update open. `download` is deliberately absent: the filename
        comes from the header, which is where the server already names it after the event.
      */}
      <Button asChild variant="outline" size="sm">
        <a href={exportHref}>
          <Download aria-hidden="true" className="size-4" />
          Export CSV
        </a>
      </Button>
    </div>
  );
}
