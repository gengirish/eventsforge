/**
 * The two pure decisions behind `event-composer.tsx`.
 *
 * The composer itself is a React tree that needs a browser and three API routes, so it is
 * covered end to end by `tests/e2e/event-composer.spec.ts`. What lives here is the arithmetic
 * that spec cannot isolate — the "Unlimited" label and the split date/time recomposition —
 * because in both cases the interesting failure is silent and produces a page that still
 * renders.
 */
import { describe, expect, it } from "vitest";

import { formatCapacity, isUnlimitedCapacity, zonedInputToIso } from "@/components/format";
import { UNLIMITED_CAPACITY, UNLIMITED_CAPACITY_FLOOR } from "@/lib/constants";

// ─────────────────────────────────────────────────────────────────────────────
// Capacity
// ─────────────────────────────────────────────────────────────────────────────

describe("unlimited capacity is a label over a number", () => {
  it("reads the sentinel as Unlimited", () => {
    expect(isUnlimitedCapacity(UNLIMITED_CAPACITY)).toBe(true);
    expect(formatCapacity(UNLIMITED_CAPACITY)).toBe("Unlimited");
  });

  /**
   * The reason this is a floor and not `=== UNLIMITED_CAPACITY`.
   *
   * Availability is `quantityTotal - held - sold`, so an unlimited tier stops equalling the
   * sentinel the instant somebody buys a seat. An equality test would render "Unlimited" on the
   * dashboard and "999,993 available" on `/e/[slug]` for the same tier, and only the public
   * half would be wrong — which is the half nobody on the team is looking at.
   */
  it("still reads as Unlimited after seats are sold against it", () => {
    expect(formatCapacity(UNLIMITED_CAPACITY - 7)).toBe("Unlimited");
    expect(formatCapacity(UNLIMITED_CAPACITY - 400_000)).toBe("Unlimited");
    expect(formatCapacity(UNLIMITED_CAPACITY_FLOOR)).toBe("Unlimited");
  });

  it("renders a real capacity as a number, grouped en-IN", () => {
    expect(formatCapacity(0)).toBe("0");
    expect(formatCapacity(1)).toBe("1");
    expect(formatCapacity(250)).toBe("250");
    expect(isUnlimitedCapacity(UNLIMITED_CAPACITY_FLOOR - 1)).toBe(false);
    // en-IN groups by lakh — 99,999 rather than 99,999 the other way round. Asserted because
    // the composer and the tier editor both print this next to a rupee figure that is already
    // grouped this way, and a mismatch between the two reads as a bug in one of them.
    expect(formatCapacity(UNLIMITED_CAPACITY_FLOOR - 1)).toBe("99,999");
  });

  /**
   * `UNLIMITED_CAPACITY` is exactly `tierBase.quantityTotal`'s Zod maximum. That is deliberate —
   * it is the largest thing the API will accept — but it means an unlimited tier sits at the
   * ceiling and cannot be edited upward. Pinned so that raising the Zod bound without revisiting
   * this constant is a failing test rather than a discovery.
   */
  it("sits at the schema's ceiling, which is what makes it unraisable", async () => {
    const { tierCreateSchema } = await import("@/lib/validations");
    expect(
      tierCreateSchema.safeParse({ name: "x", pricePaise: 0, quantityTotal: UNLIMITED_CAPACITY })
        .success
    ).toBe(true);
    expect(
      tierCreateSchema.safeParse({
        name: "x",
        pricePaise: 0,
        quantityTotal: UNLIMITED_CAPACITY + 1,
      }).success
    ).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A date box beside a time box
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The composer shows two controls where `EventForm` shows one `datetime-local`, and recombines
 * them before handing the result to `zonedInputToIso`. This is a copy of `joinDateTime` rather
 * than an import because the function is private to the component — what is under test is the
 * *contract* it has to satisfy, which is that its output is something `zonedInputToIso` accepts.
 */
function joinDateTime(date: string, time: string): string {
  if (!date || !time) return "";
  return `${date}T${time.slice(0, 5)}`;
}

describe("splitting the date and time inputs adds no time arithmetic", () => {
  it("recombines into something zonedInputToIso accepts", () => {
    const joined = joinDateTime("2026-09-05", "09:30");
    expect(joined).toBe("2026-09-05T09:30");
    expect(zonedInputToIso(joined, "Asia/Kolkata")).toBe("2026-09-05T04:00:00.000Z");
  });

  /**
   * The slice is load-bearing, not defensive tidying.
   *
   * An `<input type="time">` emits `HH:mm:ss` whenever a seconds step is in play, and some
   * platforms volunteer it. `zonedInputToIso` matches `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$` exactly
   * and returns `null` for anything longer — which the submit handler reports as "That date
   * could not be read", on a field the organizer filled in correctly.
   */
  it("drops the seconds a time input may volunteer", () => {
    expect(joinDateTime("2026-09-05", "09:30:00")).toBe("2026-09-05T09:30");
    expect(zonedInputToIso(joinDateTime("2026-09-05", "09:30:00"), "Asia/Kolkata")).not.toBeNull();
    // What it would have been without the slice.
    expect(zonedInputToIso("2026-09-05T09:30:00", "Asia/Kolkata")).toBeNull();
  });

  it("yields nothing when either half is missing, so the handler can say which", () => {
    expect(joinDateTime("", "09:30")).toBe("");
    expect(joinDateTime("2026-09-05", "")).toBe("");
  });

  /**
   * Across a DST boundary in a zone that actually has one — India does not, so a suite that
   * only ever tests Asia/Kolkata cannot tell a correct implementation from one that ignores
   * offsets entirely.
   *
   * 2026-03-29 is the day Europe/London goes to BST at 01:00 UTC. 00:30 local is still GMT
   * (UTC+0); 02:30 local is BST (UTC+1), so the same clock face is one hour apart in UTC on
   * either side of it.
   */
  it("lands on the right side of a DST boundary", () => {
    const before = zonedInputToIso(joinDateTime("2026-03-29", "00:30"), "Europe/London");
    const after = zonedInputToIso(joinDateTime("2026-03-29", "02:30"), "Europe/London");

    expect(before).toBe("2026-03-29T00:30:00.000Z");
    expect(after).toBe("2026-03-29T01:30:00.000Z");
    // Two hours on the clock face, one hour of real time. That gap is the whole test.
    expect(Date.parse(after!) - Date.parse(before!)).toBe(60 * 60_000);
  });
});
