"use client";

import { useRef, useState, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ATTRIBUTION_FILTER_NONE } from "@/lib/attribution";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/**
 * Search and filters for `/dashboard/orders`.
 *
 * **The URL is the state.** Every control writes a query param and the server component re-reads
 * it, so filtering runs in Postgres over every order rather than over the newest hundred the page
 * happened to fetch. It also means a filtered view is a link — "the four undelivered ones" can be
 * pasted to someone else, and the back button behaves.
 *
 * `useTransition` keeps the previous rows on screen while the server round-trips, so the table
 * does not blank out on every keystroke.
 */

const ALL = "__all__";

const STATUSES = [
  { value: "PAID", label: "Paid" },
  { value: "PENDING", label: "Pending" },
  { value: "REFUNDED", label: "Refunded" },
  { value: "PARTIALLY_REFUNDED", label: "Partially refunded" },
  { value: "CANCELLED", label: "Cancelled" },
  { value: "FAILED", label: "Failed" },
] as const;

const DELIVERY = [
  { value: "DELIVERED", label: "Sent" },
  { value: "NEVER", label: "Never sent" },
  { value: "FAILED", label: "Failed" },
] as const;

/** Only one value today — `?payment=awaiting`. A `Select` rather than a checkbox to match the
 * shape of every other filter on this row and leave room for a future value without a redesign. */
const PAYMENT = [
  { value: "awaiting", label: "Awaiting verification" },
] as const;

/** `?refund=outstanding` — paid orders not yet fully refunded (cancelled events end up here). */
const REFUND = [{ value: "outstanding", label: "Not yet refunded" }] as const;

export function OrderFilters({
  events,
}: {
  events: { id: string; title: string }[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();

  const q = params.get("q") ?? "";
  const [text, setText] = useState(q);
  const [syncedQ, setSyncedQ] = useState(q);

  // Keep the box in step when the URL changes from somewhere *else* — a Clear press, the back
  // button, a pasted link. Adjusted during render rather than in an effect: React re-runs this
  // component immediately with the new state and never commits the stale frame, so there is no
  // cascading render and no flash of the old text. (react.dev, "You Might Not Need an Effect".)
  //
  // Comparing against the last URL value we synced, not against `text`, is what stops it
  // fighting the user mid-type: while they are typing, `q` still equals `syncedQ` (the debounce
  // has not fired), so this branch does not run and their keystrokes survive.
  if (q !== syncedQ) {
    setSyncedQ(q);
    setText(q);
  }

  function push(next: URLSearchParams) {
    const query = next.toString();
    startTransition(() => {
      // `replace`, not `push`: typing four characters should not put four entries in the history
      // and make the back button a chore to escape.
      router.replace(query ? `${pathname}?${query}` : pathname, {
        scroll: false,
      });
    });
  }

  function setParam(key: string, value: string | null) {
    const next = new URLSearchParams(params.toString());
    if (value === null || value === "" || value === ALL) next.delete(key);
    else next.set(key, value);
    // **Any filter change re-shapes the result set, so the page number goes.** This clones the
    // whole query string, so without this line a search typed on page 7 would keep `page=7` and
    // land on an empty page of a two-page result — the organizer sees "no orders match" for a
    // buyer whose order is right there on page 1. Paging is a position *within* a result set;
    // changing the set invalidates the position.
    next.delete("page");
    push(next);
  }

  // Debounced search. Without this every keystroke is a database round trip.
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  function onText(value: string) {
    setText(value);
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(
      () => setParam("q", value.trim() || null),
      300,
    );
  }

  const status = params.get("status") ?? ALL;
  const eventId = params.get("eventId") ?? ALL;
  const delivery = params.get("delivery") ?? ALL;
  const payment = params.get("payment") ?? ALL;
  const refund = params.get("refund") ?? ALL;
  // `?source=&content=` have no input of their own — they arrive from the "Bookings by source"
  // card — so they are shown as a removable chip rather than a control to type into.
  const source = params.get("source")?.trim() ?? "";
  const content = params.get("content")?.trim() ?? "";
  const active = Boolean(
    q ||
    source ||
    content ||
    params.get("status") ||
    params.get("eventId") ||
    params.get("delivery") ||
    params.get("payment") ||
    params.get("refund"),
  );

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div className="min-w-[16rem] flex-1">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--ink-faint)]"
          />
          <Input
            type="search"
            value={text}
            onChange={(e) => onText(e.target.value)}
            placeholder="Search reference, name or email"
            aria-label="Search orders by reference, buyer name or buyer email"
            className="pl-9"
            aria-describedby="order-search-hint"
          />
          {pending ? (
            <Loader2
              aria-hidden="true"
              className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-[var(--ink-faint)]"
            />
          ) : null}
        </div>
        <p
          id="order-search-hint"
          className="mt-1 text-xs text-[var(--ink-muted)]"
        >
          Searches as you type — reference, buyer name or email.
        </p>
      </div>

      <Select value={status} onValueChange={(v) => setParam("status", v)}>
        <SelectTrigger
          className="w-[11rem]"
          aria-label="Filter by order status"
        >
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

      <Select value={delivery} onValueChange={(v) => setParam("delivery", v)}>
        <SelectTrigger
          className="w-[11rem]"
          aria-label="Filter by ticket email state"
        >
          <SelectValue placeholder="Any ticket email" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any ticket email</SelectItem>
          {DELIVERY.map((d) => (
            <SelectItem key={d.value} value={d.value}>
              {d.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={payment} onValueChange={(v) => setParam("payment", v)}>
        <SelectTrigger
          className="w-[13rem]"
          aria-label="Filter by payment verification"
        >
          <SelectValue placeholder="Any payment" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any payment</SelectItem>
          {PAYMENT.map((p) => (
            <SelectItem key={p.value} value={p.value}>
              {p.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={refund} onValueChange={(v) => setParam("refund", v)}>
        <SelectTrigger
          className="w-[13rem]"
          aria-label="Filter by refund state"
        >
          <SelectValue placeholder="Any refund state" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>Any refund state</SelectItem>
          {REFUND.map((r) => (
            <SelectItem key={r.value} value={r.value}>
              {r.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {events.length > 1 ? (
        <Select value={eventId} onValueChange={(v) => setParam("eventId", v)}>
          <SelectTrigger className="w-[14rem]" aria-label="Filter by event">
            <SelectValue placeholder="All events" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All events</SelectItem>
            {events.map((e) => (
              <SelectItem key={e.id} value={e.id}>
                {e.title}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}

      {source || content ? (
        <span className="inline-flex items-center gap-1 rounded-[var(--radius-pill)] border border-[var(--line-strong)] bg-[var(--surface-raised)] py-1 pr-1 pl-3 text-sm">
          <span>
            From: {[
              source && (source === ATTRIBUTION_FILTER_NONE ? "no source" : source),
              content && (content === ATTRIBUTION_FILTER_NONE ? "no image code" : content),
              params.get("paid") === "1" ? "paid" : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <button
            type="button"
            aria-label="Remove the link filter"
            className="inline-flex size-6 items-center justify-center rounded-full text-[var(--ink-muted)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            onClick={() => {
              const next = new URLSearchParams(params.toString());
              next.delete("source");
              next.delete("content");
              next.delete("paid");
              // Same rule as `setParam()`: a filter change drops the page position.
              next.delete("page");
              push(next);
            }}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </span>
      ) : null}

      {active ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => push(new URLSearchParams())}
        >
          <X aria-hidden="true" className="size-4" />
          Clear
        </Button>
      ) : null}
    </div>
  );
}
