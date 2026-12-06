import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { EventStatus } from "@prisma/client";
import {
  displayEventStatus,
  filterAndSortEvents,
  isFinishedEvent,
  parseEventView,
} from "@/lib/event-display-status";
import { AWAITING_STALE_DAYS, isAwaitingStale } from "@/lib/order-staleness";
import { EventStatusBadge } from "@/components/dashboard/states";
import { EventViewFilter } from "@/components/dashboard/event-view-filter";

const NOW = new Date("2026-12-06T12:00:00.000Z");
const ev = (status: EventStatus, endsAt: string, startsAt = "2026-12-01T00:00:00.000Z") => ({
  status,
  endsAt,
  startsAt,
});

describe("displayEventStatus", () => {
  it("is ENDED only strictly after endsAt", () => {
    expect(displayEventStatus(ev("PUBLISHED", "2026-12-06T12:00:00.000Z"), NOW)).toBe("PUBLISHED");
    expect(displayEventStatus(ev("PUBLISHED", "2026-12-06T11:59:59.999Z"), NOW)).toBe("ENDED");
    expect(displayEventStatus(ev("PUBLISHED", "2026-12-07T00:00:00.000Z"), NOW)).toBe("PUBLISHED");
  });
  it("shows every other stored status as stored, even past endsAt", () => {
    for (const s of ["DRAFT", "CANCELLED", "COMPLETED"] as const) {
      expect(displayEventStatus(ev(s, "2020-01-01T00:00:00.000Z"), NOW)).toBe(s);
    }
  });
  it("does not call an unparseable date ended", () => {
    expect(displayEventStatus(ev("PUBLISHED", "nonsense"), NOW)).toBe("PUBLISHED");
  });
  it("isFinishedEvent covers ended, completed, cancelled but not live or draft", () => {
    const past = "2020-01-01T00:00:00.000Z";
    expect(isFinishedEvent(ev("PUBLISHED", past), NOW)).toBe(true);
    expect(isFinishedEvent(ev("COMPLETED", past), NOW)).toBe(true);
    expect(isFinishedEvent(ev("CANCELLED", past), NOW)).toBe(true);
    expect(isFinishedEvent(ev("DRAFT", past), NOW)).toBe(false);
    expect(isFinishedEvent(ev("PUBLISHED", "2030-01-01T00:00:00.000Z"), NOW)).toBe(false);
  });
  it("renders the Ended badge", () => {
    expect(renderToStaticMarkup(createElement(EventStatusBadge, { status: "ENDED" }))).toContain("Ended");
  });
});

describe("filterAndSortEvents", () => {
  const events = [
    { id: "old", ...ev("PUBLISHED", "2026-01-02T00:00:00.000Z", "2026-01-01T00:00:00.000Z") },
    { id: "later", ...ev("PUBLISHED", "2027-02-02T00:00:00.000Z", "2027-02-01T00:00:00.000Z") },
    { id: "soon", ...ev("PUBLISHED", "2026-12-20T00:00:00.000Z", "2026-12-19T00:00:00.000Z") },
    { id: "draft", ...ev("DRAFT", "2026-12-20T00:00:00.000Z") },
    { id: "cx", ...ev("CANCELLED", "2026-12-20T00:00:00.000Z") },
    { id: "done", ...ev("COMPLETED", "2026-06-01T00:00:00.000Z", "2026-05-31T00:00:00.000Z") },
  ];
  const ids = (v: Parameters<typeof filterAndSortEvents>[1]) =>
    filterAndSortEvents(events, v, NOW).map((e) => e.id);

  it("lists upcoming first by default ordering", () => {
    expect(ids("all")).toEqual(["soon", "later", "draft", "done", "old", "cx"]);
  });
  it("filters each view", () => {
    expect(ids("upcoming")).toEqual(["soon", "later"]);
    expect(ids("ended")).toEqual(["done", "old"]);
    expect(ids("drafts")).toEqual(["draft"]);
    expect(ids("cancelled")).toEqual(["cx"]);
  });
  it("parses the view param, ignoring junk", () => {
    expect(parseEventView("ended")).toBe("ended");
    expect(parseEventView("bogus")).toBe("all");
    expect(parseEventView(undefined)).toBe("all");
  });
  it("renders a link per view and marks the current one", () => {
    const html = renderToStaticMarkup(createElement(EventViewFilter, { view: "ended" }));
    expect(html).toContain('href="/dashboard?view=upcoming"');
    expect(html).toContain('href="/dashboard"');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });
});

describe("isAwaitingStale", () => {
  const day = 24 * 60 * 60 * 1000;
  const claimed = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  it("uses a 7 day threshold, strictly greater", () => {
    expect(AWAITING_STALE_DAYS).toBe(7);
    expect(isAwaitingStale({ status: "PENDING", paymentClaimedAt: claimed(7 * day) }, NOW)).toBe(false);
    expect(isAwaitingStale({ status: "PENDING", paymentClaimedAt: claimed(7 * day + 1) }, NOW)).toBe(true);
  });
  it("needs a PENDING order with a claim", () => {
    expect(isAwaitingStale({ status: "PENDING", paymentClaimedAt: null }, NOW)).toBe(false);
    expect(isAwaitingStale({ status: "PAID", paymentClaimedAt: claimed(30 * day) }, NOW)).toBe(false);
  });
});
