import { describe, expect, it } from "vitest";

import {
  clampPage,
  PAGE_GAP,
  pageCount,
  pageRange,
  pageWindow,
  type PageWindowEntry,
} from "@/lib/pagination";

/**
 * The offset arithmetic behind `/dashboard/orders`.
 *
 * Pure functions, so this file needs no database and no DOM — which is the reason they were
 * extracted out of the pager in the first place. The behaviours pinned here are the ones whose
 * failures are silent on screen: a page count of zero renders "Page 1 of 0", an unclamped page
 * renders an empty table under a row count, and a jittering strip moves the button out from under
 * the pointer between clicks.
 */

describe("pageCount", () => {
  it("is never zero, so an empty result set is still page 1 of 1", () => {
    expect(pageCount(0, 50)).toBe(1);
  });

  it("does not round a partial page away", () => {
    expect(pageCount(51, 50)).toBe(2);
    expect(pageCount(1, 50)).toBe(1);
  });

  it("does not invent a trailing empty page at an exact multiple", () => {
    expect(pageCount(50, 50)).toBe(1);
    expect(pageCount(100, 50)).toBe(2);
    expect(pageCount(600, 200)).toBe(3);
  });

  it("survives junk rather than returning NaN or Infinity", () => {
    // These reach the pager from `searchParams`; a NaN here becomes `Page 1 of NaN` on screen.
    expect(pageCount(Number.NaN, 50)).toBe(1);
    expect(pageCount(100, 0)).toBe(1);
    expect(pageCount(100, Number.NaN)).toBe(1);
    expect(pageCount(-5, 50)).toBe(1);
  });
});

describe("clampPage", () => {
  it("pulls a page past the end back to the last real one", () => {
    // The stale-bookmark case: `?page=999` must render the last page, not an empty table.
    expect(clampPage(999, 312, 50)).toBe(7);
  });

  it("pulls a page below 1 up to 1", () => {
    expect(clampPage(0, 312, 50)).toBe(1);
    expect(clampPage(-4, 312, 50)).toBe(1);
  });

  it("returns 1 for an empty result set rather than 0", () => {
    expect(clampPage(3, 0, 50)).toBe(1);
  });

  it("leaves a page that exists alone", () => {
    expect(clampPage(4, 312, 50)).toBe(4);
    expect(clampPage(7, 312, 50)).toBe(7);
  });

  it("survives junk", () => {
    expect(clampPage(Number.NaN, 312, 50)).toBe(1);
    expect(clampPage(2.7, 312, 50)).toBe(2);
  });
});

describe("pageWindow", () => {
  const nums = (w: PageWindowEntry[]) => w.filter((e): e is number => e !== PAGE_GAP);

  it("renders every page when the strip is short enough to hold them", () => {
    expect(pageWindow(1, 1)).toEqual([1]);
    expect(pageWindow(3, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("gaps both sides when the current page is in the middle of a long strip", () => {
    expect(pageWindow(6, 12)).toEqual([1, PAGE_GAP, 5, 6, 7, PAGE_GAP, 12]);
  });

  it("gaps only the far side at each end", () => {
    expect(pageWindow(1, 12)).toEqual([1, 2, PAGE_GAP, 12]);
    expect(pageWindow(12, 12)).toEqual([1, PAGE_GAP, 11, 12]);
  });

  it("never hides exactly one page behind a gap", () => {
    // An ellipsis standing in for a single number costs a click and a guess to reach a page the
    // same ink could have offered, and it makes the strip's width jitter as the user pages.
    for (let pages = 1; pages <= 40; pages++) {
      for (let at = 1; at <= pages; at++) {
        const w = pageWindow(at, pages);
        const shown = nums(w);
        for (let i = 0; i < w.length; i++) {
          if (w[i] !== PAGE_GAP) continue;
          const before = w[i - 1] as number;
          const after = w[i + 1] as number;
          expect(
            after - before,
            `page ${at} of ${pages}: gap between ${before} and ${after} hides one page`
          ).toBeGreaterThan(2);
        }
        // The invariants every strip must hold, whatever its shape.
        expect(shown).toContain(1);
        expect(shown).toContain(pages);
        expect(shown).toContain(at);
        expect([...shown]).toEqual([...shown].sort((a, b) => a - b));
        expect(new Set(shown).size).toBe(shown.length);
      }
    }
  });

  it("clamps a current page outside the range instead of dropping it", () => {
    expect(pageWindow(99, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageWindow(0, 5)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("pageRange", () => {
  it("reports the 1-based inclusive rows on the page", () => {
    expect(pageRange(1, 50, 587)).toEqual({ from: 1, to: 50 });
    expect(pageRange(3, 50, 587)).toEqual({ from: 101, to: 150 });
  });

  it("bounds the last page by the total, not the page size", () => {
    // "Showing 551–600 of 587" is the sentence this exists to prevent.
    expect(pageRange(12, 50, 587)).toEqual({ from: 551, to: 587 });
  });

  it("is 0–0 on an empty set", () => {
    expect(pageRange(1, 50, 0)).toEqual({ from: 0, to: 0 });
  });

  it("clamps a page past the end, matching what loadOrders would return", () => {
    expect(pageRange(999, 50, 587)).toEqual({ from: 551, to: 587 });
  });
});
