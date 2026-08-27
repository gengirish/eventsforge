"use client";

import { useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { pageCount, pageWindow, PAGE_GAP } from "@/lib/pagination";
import { DEFAULT_ORDER_PAGE_SIZE, ORDER_PAGE_SIZES } from "@/lib/validations";

/**
 * Page controls for `/dashboard/orders`.
 *
 * **The URL is the state**, exactly as in `order-filters.tsx` — every control writes a query
 * param and the server component re-reads it, so a page is a link. "The undelivered ones, second
 * page" can be pasted to someone else and the back button behaves. It also means the pager holds
 * no page state of its own to drift from what the server actually returned.
 *
 * `useTransition` keeps the current rows on screen while the next page is fetched, so the table
 * does not blank out between clicks — the same reason the filters use it.
 *
 * `page` is the page the server **returned**, not the one the URL asked for: `loadOrders()`
 * clamps against the real match count, so a stale `?page=7` over two pages of results renders
 * page 2 and this control says 2.
 *
 * **Also drives the attendee list**, hence `label` / `pageSizes` / `defaultPageSize`. The three
 * props are the entire difference between the two callers — everything that makes this control
 * correct (clamping, the page-1-is-implicit rule, resize-returns-to-page-1, the hand-edited
 * `?pageSize` fallback option, `replace` over `push`) is behaviour neither screen should have
 * its own copy of. Defaults keep the orders call site unchanged.
 */
export function OrdersPager({
  page,
  pageSize,
  total,
  label = "Orders",
  pageSizes = ORDER_PAGE_SIZES,
  defaultPageSize = DEFAULT_ORDER_PAGE_SIZE,
}: {
  page: number;
  pageSize: number;
  total: number;
  /** Names the row set in the pagination landmark and the rows-per-page label. */
  label?: string;
  pageSizes?: readonly number[];
  defaultPageSize?: number;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();

  const pages = pageCount(total, pageSize);
  // Derived from `label` so two pagers on one page (or two screens in one test run) cannot
  // both claim the id `orders-page-size-label` and cross-wire their `aria-labelledby`.
  const sizeLabelId = `${label.toLowerCase().replace(/\s+/g, "-")}-page-size-label`;

  function push(next: URLSearchParams) {
    const query = next.toString();
    startTransition(() => {
      // `replace` and `scroll: false` match the filters. Paging is a refinement of the same
      // view, not a new destination, and stacking a history entry per page click makes the back
      // button a chore to escape.
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    });
  }

  function goTo(next: number) {
    const params_ = new URLSearchParams(params.toString());
    // Page 1 is the default, so it is deleted rather than written — `?page=1` is noise in a
    // pasted link and would make two URLs for one view.
    if (next <= 1) params_.delete("page");
    else params_.set("page", String(next));
    push(params_);
  }

  function setPageSize(next: string) {
    const params_ = new URLSearchParams(params.toString());
    if (Number(next) === defaultPageSize) params_.delete("pageSize");
    else params_.set("pageSize", next);
    // **Resizing returns to page 1.** Page 3 of 50 is not page 3 of 200; keeping the number
    // would silently land the organizer somewhere unrelated to what they were reading.
    params_.delete("page");
    push(params_);
  }

  // Nothing to navigate and nothing to resize — one page that the smallest size would still
  // hold in one page. The row count line above the table already says how many there are.
  if (pages <= 1 && total <= (pageSizes[0] ?? defaultPageSize)) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <span id={sizeLabelId} className="text-sm text-[var(--ink-muted)]">
          Rows per page
        </span>
        <Select value={String(pageSize)} onValueChange={setPageSize}>
          <SelectTrigger className="w-[5.5rem]" aria-labelledby={sizeLabelId}>
            {/* The number is passed as a child rather than left to `SelectValue` to resolve.
                Radix fills an empty `SelectValue` by portaling the selected item's text in from
                a hidden copy of `SelectContent`, which only exists once React has hydrated — so
                the server HTML carries an empty box that fills in a moment later. That is fine
                for the filters above (a flash on a label nobody is mid-read of) and needless
                here, where the value is a prop the server already has. Supplying children also
                switches Radix's portal off for this trigger, so the two cannot disagree. */}
            <SelectValue>{pageSize}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {pageSizes.map((size) => (
              <SelectItem key={size} value={String(size)}>
                {size}
              </SelectItem>
            ))}
            {/* A hand-edited `?pageSize=75` is accepted by the schema, so the open menu needs an
                option carrying it — without one, nothing in the list is marked selected and
                picking a listed size is the only way back to a consistent state. */}
            {pageSizes.includes(pageSize) ? null : (
              <SelectItem value={String(pageSize)}>{pageSize}</SelectItem>
            )}
          </SelectContent>
        </Select>
        {pending ? (
          <Loader2
            aria-hidden="true"
            className="size-4 animate-spin text-[var(--ink-faint)]"
          />
        ) : null}
      </div>

      {pages > 1 ? (
        <nav aria-label={`${label} pagination`} className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => goTo(page - 1)}
            disabled={page <= 1}
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
            Prev
          </Button>

          {pageWindow(page, pages).map((entry, i) =>
            entry === PAGE_GAP ? (
              // Presentational: a screen reader announcing "ellipsis" between page numbers adds
              // nothing the surrounding numbers do not already say.
              <span
                key={`gap-${i}`}
                aria-hidden="true"
                className="px-1 text-sm text-[var(--ink-faint)]"
              >
                …
              </span>
            ) : (
              <Button
                key={entry}
                type="button"
                variant={entry === page ? "secondary" : "ghost"}
                size="sm"
                className="numeric min-w-9"
                aria-label={`Page ${entry}`}
                aria-current={entry === page ? "page" : undefined}
                onClick={() => goTo(entry)}
              >
                {entry}
              </Button>
            )
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => goTo(page + 1)}
            disabled={page >= pages}
          >
            Next
            <ChevronRight aria-hidden="true" className="size-4" />
          </Button>
        </nav>
      ) : null}
    </div>
  );
}
