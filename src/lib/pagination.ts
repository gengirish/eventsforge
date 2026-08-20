/**
 * Offset-pagination arithmetic, kept pure and free of React and Prisma.
 *
 * The numbers are shared by a server component (which clamps before it queries) and a client
 * pager (which renders the strip), so they live where both can import them without either
 * pulling in the other's stack — the same reason `src/lib/help/links.ts` exists apart from the
 * registry it mirrors.
 *
 * Everything here tolerates junk rather than throwing. These values originate in `searchParams`,
 * which is to say in whatever was last pasted into the address bar, and an ops screen that
 * renders an error instead of the list is worse than one that ignores a typo.
 */

/**
 * How many pages `total` rows fill, **never less than 1**.
 *
 * An empty result set is still "page 1 of 1", not "page 1 of 0": every caller here divides by or
 * compares against this, and a zero would make `clampPage()` return 0 and the pager render
 * "Page 1 of 0". The empty *table* is what tells the organizer there is nothing to see; the page
 * count is not the place to say it twice.
 */
export function pageCount(total: number, pageSize: number): number {
  if (!Number.isFinite(total) || total <= 0) return 1;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return 1;
  return Math.max(1, Math.ceil(total / pageSize));
}

/**
 * The page actually renderable for this result set — `page` clamped into `[1, pageCount]`.
 *
 * **Clamping, not 404-ing, is the point.** A stale `?page=7` survives in a bookmark, in a pasted
 * link, and in the back button after somebody else refunded four orders out from under the
 * filter. Every one of those lands on a page that no longer exists, and the honest answer is the
 * last page of what *does* — an empty table under a "Showing 0–0 of 312" line is a bug report
 * waiting to be filed.
 */
export function clampPage(page: number, total: number, pageSize: number): number {
  const pages = pageCount(total, pageSize);
  if (!Number.isFinite(page)) return 1;
  return Math.min(pages, Math.max(1, Math.floor(page)));
}

/** A gap in the page strip — one or more page numbers not rendered. */
export const PAGE_GAP = "gap" as const;
export type PageWindowEntry = number | typeof PAGE_GAP;

/**
 * How many pages flank the current one in the strip. 1 → `1 … 4 [5] 6 … 12`.
 */
const SIBLINGS = 1;

/**
 * The windowed page strip: always the first page, always the last, always `SIBLINGS` either side
 * of the current one, and `PAGE_GAP` standing in for whatever that leaves out.
 *
 * **A gap never stands in for a single page.** Collapsing one number into an ellipsis costs the
 * reader a click and a guess to reach a page the same amount of ink could have offered outright,
 * and it makes the strip's width jitter as the user pages through — 7 entries, then 6, then 7
 * again — so the button under the pointer moves between clicks. Where the elided run is one page
 * long, the number is rendered instead.
 */
export function pageWindow(current: number, totalPages: number): PageWindowEntry[] {
  const pages = Math.max(1, Math.floor(totalPages) || 1);
  const at = Math.min(pages, Math.max(1, Math.floor(current) || 1));

  // The widest strip that needs no gaps at all: first, last, the current page, its siblings, and
  // the two slots a gap would otherwise occupy. Below this, render every page — a strip of
  // consecutive numbers is cheaper to read than one with holes in it.
  const full = SIBLINGS * 2 + 5;
  if (pages <= full) return range(1, pages);

  const from = Math.max(2, at - SIBLINGS);
  const to = Math.min(pages - 1, at + SIBLINGS);

  const out: PageWindowEntry[] = [1];
  // `from - 1 > 2` means at least two pages are hidden on the left; exactly one becomes the
  // number itself. Same shape on the right.
  if (from > 3) out.push(PAGE_GAP);
  else if (from === 3) out.push(2);
  out.push(...range(from, to));
  if (to < pages - 2) out.push(PAGE_GAP);
  else if (to === pages - 2) out.push(pages - 1);
  out.push(pages);
  return out;
}

/**
 * The 1-based inclusive row range shown on `page`, for "Showing 101–150 of 587".
 *
 * `to` is bounded by `total` so the last page reports what it actually rendered rather than the
 * page size — the difference between "Showing 551–600 of 587" and a sentence that is true.
 */
export function pageRange(
  page: number,
  pageSize: number,
  total: number
): { from: number; to: number } {
  if (total <= 0) return { from: 0, to: 0 };
  const at = clampPage(page, total, pageSize);
  const from = (at - 1) * pageSize + 1;
  return { from, to: Math.min(total, at * pageSize) };
}

function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(i);
  return out;
}
