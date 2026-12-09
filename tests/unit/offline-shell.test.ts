import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SCAN_PAGE_CACHE } from "@/components/scan/offline-shell";

/**
 * `public/sw.js` is plain JavaScript served as-is and cannot import from `src/`, so the scanner
 * page cache name exists twice. If they drift, the page warms a cache the worker never reads and
 * an offline reload lands on `/offline` again — silently, with every other test green.
 */
const sw = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");

describe("scanner offline shell", () => {
  it("the page and the service worker name the same cache", () => {
    const version = /const VERSION = "([^"]+)"/.exec(sw)?.[1];
    expect(version).toBeTruthy();
    expect(sw).toContain("const SCAN_PAGE_CACHE = `ef-scan-pages-${VERSION}`;");
    expect(SCAN_PAGE_CACHE).toBe(`ef-scan-pages-${version}`);
  });

  it("the worker keeps that cache on activate and routes scanner navigations through it", () => {
    expect(sw).toMatch(/const keep = new Set\(\[[^\]]*SCAN_PAGE_CACHE[^\]]*\]\)/);
    expect(sw).toMatch(/isScannerPage\(url\) \? scannerPage\(request\) : networkFirst\(request\)/);
  });

  it("matches /scan/<id> but not /scan itself or deeper paths", () => {
    const re = /function isScannerPage\(url\) \{\s*return [^;]*?(\/\^[^\n]*?\$\/)\.test/.exec(sw)?.[1];
    expect(re).toBeTruthy();
    const pattern = new RegExp(re!.slice(1, -1));
    expect(pattern.test("/scan/cmabc123")).toBe(true);
    expect(pattern.test("/scan/cmabc123/")).toBe(true);
    expect(pattern.test("/scan")).toBe(false);
    expect(pattern.test("/scan/")).toBe(false);
    expect(pattern.test("/scan/abc/extra")).toBe(false);
  });

  it("never caches /api — the worker's first rule is untouched", () => {
    expect(sw).toContain('if (url.pathname.startsWith("/api/")) return;');
  });
});
