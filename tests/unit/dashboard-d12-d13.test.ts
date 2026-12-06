import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatDateEcho } from "@/components/format";
import { DateEcho } from "@/components/dashboard/date-echo";
import { shouldInterceptClick } from "@/components/dashboard/unsaved-changes";
import { parseClientUat } from "@/components/public/signed-in-hint";

describe("formatDateEcho", () => {
  it("writes weekday + DD/MM/YYYY", () => {
    expect(formatDateEcho("2026-12-05")).toBe("Sat, 05/12/2026");
    expect(formatDateEcho("2026-05-12")).toBe("Tue, 12/05/2026");
  });
  it("gets the leap day and month/year boundaries right", () => {
    expect(formatDateEcho("2024-02-29")).toBe("Thu, 29/02/2024");
    expect(formatDateEcho("2026-12-31")).toBe("Thu, 31/12/2026");
    expect(formatDateEcho("2027-01-01")).toBe("Fri, 01/01/2027");
    expect(formatDateEcho("2000-02-29")).toBe("Tue, 29/02/2000");
  });
  it("appends the time for datetime-local values", () => {
    expect(formatDateEcho("2026-12-05T18:30")).toBe("Sat, 05/12/2026, 18:30");
  });
  it("returns null for empty or impossible values", () => {
    for (const v of ["", "  ", "2026-02-30", "2025-02-29", "2026-13-01", "2026-00-10", "5/12/2026", "2026-12-05T25:00", "nope"]) {
      expect(formatDateEcho(v)).toBeNull();
    }
  });
  it("renders nothing visible for an empty value and the echo otherwise", () => {
    expect(renderToStaticMarkup(createElement(DateEcho, { value: "" }))).toContain("></span>");
    expect(renderToStaticMarkup(createElement(DateEcho, { value: "2026-12-05" }))).toContain(
      "Sat, 05/12/2026",
    );
  });
});

describe("shouldInterceptClick", () => {
  const click = { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
  const here = { origin: "https://app.test", pathname: "/dashboard/events/new", search: "" };
  const a = (href: string, extra: Partial<{ target: string | null; download: boolean }> = {}) => ({
    href,
    target: null,
    download: false,
    ...extra,
  });

  it("intercepts a same-origin link to another page", () => {
    expect(shouldInterceptClick(click, a("https://app.test/dashboard/events"), here)).toBe(true);
    expect(shouldInterceptClick(click, a("/dashboard"), here)).toBe(true);
    expect(shouldInterceptClick(click, a("https://app.test/dashboard/events/new?x=1"), here)).toBe(true);
  });
  it("skips modified, non-primary and already-handled clicks", () => {
    expect(shouldInterceptClick({ ...click, metaKey: true }, a("/x"), here)).toBe(false);
    expect(shouldInterceptClick({ ...click, ctrlKey: true }, a("/x"), here)).toBe(false);
    expect(shouldInterceptClick({ ...click, shiftKey: true }, a("/x"), here)).toBe(false);
    expect(shouldInterceptClick({ ...click, altKey: true }, a("/x"), here)).toBe(false);
    expect(shouldInterceptClick({ ...click, button: 1 }, a("/x"), here)).toBe(false);
    expect(shouldInterceptClick({ ...click, defaultPrevented: true }, a("/x"), here)).toBe(false);
  });
  it("skips _blank, downloads, hash-only, other origins and non-http schemes", () => {
    expect(shouldInterceptClick(click, a("/x", { target: "_blank" }), here)).toBe(false);
    expect(shouldInterceptClick(click, a("/x", { download: true }), here)).toBe(false);
    expect(shouldInterceptClick(click, a("https://app.test/dashboard/events/new#map"), here)).toBe(false);
    expect(shouldInterceptClick(click, a("https://other.test/x"), here)).toBe(false);
    expect(shouldInterceptClick(click, a("mailto:a@b.co"), here)).toBe(false);
  });
  it("still intercepts target=_self", () => {
    expect(shouldInterceptClick(click, a("/x", { target: "_self" }), here)).toBe(true);
  });
});

describe("parseClientUat", () => {
  it("is true only for a positive timestamp", () => {
    expect(parseClientUat("a=1; __client_uat=1733400000; b=2")).toBe(true);
    expect(parseClientUat("__client_uat=0")).toBe(false);
    expect(parseClientUat("")).toBe(false);
    expect(parseClientUat("other=5")).toBe(false);
    expect(parseClientUat("__client_uat=abc")).toBe(false);
  });
  it("accepts the suffixed cookie name", () => {
    expect(parseClientUat("__client_uat_Ab12=1733400000")).toBe(true);
    expect(parseClientUat("__client_uat_Ab12=0; __client_uat=0")).toBe(false);
  });
});
