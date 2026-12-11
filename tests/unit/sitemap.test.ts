import { afterEach, describe, expect, it, vi } from "vitest";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ prisma: { event: { findMany } } }));

import sitemap from "@/app/sitemap";
import { buildSitemapEntries, loadSitemapEntries } from "@/lib/sitemap-entries";

const NOW = new Date("2026-12-10T00:00:00Z");
const BASE = "https://x.test";
const row = (slug: string, org: string, endsAt: string, updatedAt = "2026-12-01T00:00:00Z") => ({
  slug,
  updatedAt: new Date(updatedAt),
  endsAt: new Date(endsAt),
  org: { slug: org },
});

afterEach(() => {
  vi.restoreAllMocks();
  findMany.mockReset();
});

describe("buildSitemapEntries", () => {
  it("marks upcoming events daily/0.8 and ended ones monthly/0.4, with absolute URLs", () => {
    const out = buildSitemapEntries(
      [row("up", "a", "2027-01-01T00:00:00Z"), row("old", "a", "2026-01-01T00:00:00Z")],
      NOW,
      BASE
    );
    expect(out.find((e) => e.url === `${BASE}/e/up`)).toMatchObject({
      changeFrequency: "daily",
      priority: 0.8,
    });
    expect(out.find((e) => e.url === `${BASE}/e/old`)).toMatchObject({
      changeFrequency: "monthly",
      priority: 0.4,
    });
  });

  it("emits one /o/ entry per org and passes lastModified through", () => {
    const out = buildSitemapEntries(
      [
        row("e1", "acme", "2027-01-01T00:00:00Z", "2026-11-01T00:00:00Z"),
        row("e2", "acme", "2027-01-01T00:00:00Z", "2026-12-05T00:00:00Z"),
        row("e3", "acme", "2027-01-01T00:00:00Z", "2026-10-01T00:00:00Z"),
      ],
      NOW,
      BASE
    );
    const orgs = out.filter((e) => e.url.includes("/o/"));
    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({
      url: `${BASE}/o/acme`,
      changeFrequency: "weekly",
      priority: 0.5,
    });
    expect(orgs[0].lastModified).toEqual(new Date("2026-12-05T00:00:00Z"));
    expect(out.find((e) => e.url === `${BASE}/e/e1`)?.lastModified).toEqual(
      new Date("2026-11-01T00:00:00Z")
    );
  });

  it("returns nothing for no rows", () => {
    expect(buildSitemapEntries([], NOW, BASE)).toEqual([]);
  });
});

describe("loadSitemapEntries", () => {
  it("queries only listed, publicly served events, bounded and ordered", async () => {
    findMany.mockResolvedValue([]);
    await loadSitemapEntries();
    const arg = findMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      status: { in: ["PUBLISHED", "COMPLETED"] },
      hiddenFromPublic: false,
    });
    expect(arg.take).toBe(5000);
    expect(arg.orderBy).toEqual({ startsAt: "desc" });
  });

  it("warns and returns [] instead of throwing when the database fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    findMany.mockRejectedValue(new Error("P1001 unreachable"));
    await expect(loadSitemapEntries()).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][1])).toContain("P1001");
  });
});

describe("sitemap()", () => {
  it("still lists / and the help centre when the loader fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    findMany.mockRejectedValue(new Error("down"));
    const out = await sitemap();
    expect(out[0].priority).toBe(1);
    expect(out.some((e) => e.url.includes("/help"))).toBe(true);
    expect(out.some((e) => e.url.includes("/e/"))).toBe(false);
  });

  it("appends event and org entries on success and never lists bearer surfaces", async () => {
    findMany.mockResolvedValue([row("up", "acme", "2999-01-01T00:00:00Z")]);
    const urls = (await sitemap()).map((e) => e.url);
    expect(urls.some((u) => u.endsWith("/e/up"))).toBe(true);
    expect(urls.some((u) => u.endsWith("/o/acme"))).toBe(true);
    expect(urls.some((u) => /\/(t|refund|transfer|scan)(\/|$)/.test(u))).toBe(false);
  });
});
