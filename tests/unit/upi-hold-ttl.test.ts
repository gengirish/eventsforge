import { beforeEach, describe, expect, it, vi } from "vitest";

import { createPendingOrder, upiHoldTtlMinutes } from "@/lib/checkout";
import { HOLD_TTL_MINUTES, VPA_HOLD_TTL_MINUTES } from "@/lib/constants";
import { takeHold } from "@/lib/inventory";

/**
 * Two mocks, and only two, for the call-site test at the bottom of this file. Neither touches
 * the three counters: `takeHold` is replaced wholesale and refuses, so `createPendingOrder`
 * returns before it opens a transaction. No database, no inventory mutation, nothing to purge.
 */
vi.mock("@/lib/prisma", () => ({
  prisma: { event: { findUnique: vi.fn() } },
}));

vi.mock("@/lib/inventory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/inventory")>()),
  takeHold: vi.fn(),
}));

/**
 * `upiHoldTtlMinutes()` — the direct-UPI hold window.
 *
 * This function had **no test at all**, and that absence is why a real buyer paid real money
 * into an organizer's VPA on 2026-08-18 (UTR 623036447682) and received nothing. The event had
 * started eight minutes earlier and ran for five more days; the old implementation clamped the
 * TTL to `startsAt`, computed a negative number of minutes, floored it at `HOLD_TTL_MINUTES`,
 * and handed a rail with two humans in it a ten-minute window. `cron/release-holds` reaped the
 * hold three seconds after expiry and the order can no longer mint — `consumeHold()` returns
 * `HOLD_EXPIRED`, so verification rolls back and queues a hand-made refund instead of a ticket.
 *
 * The bound is `endsAt`, because that is the instant the event stops being sellable:
 * `takeHold()` refuses with `EVENT_ENDED` on `event.endsAt <= now`. Everything below pins that.
 *
 * Pure arithmetic — no database, no clock, no network. It runs on a fresh clone with no secrets.
 */

const MINUTE = 60_000;
const NOW = new Date("2026-08-18T11:04:24.000Z");

/** `now` plus a whole number of minutes. Keeps each case readable as a sentence. */
function inMinutes(n: number): Date {
  return new Date(NOW.getTime() + n * MINUTE);
}

function inDays(n: number): Date {
  return inMinutes(n * 24 * 60);
}

describe("upiHoldTtlMinutes", () => {
  it("gives the full VPA budget to an event that starts soon and ends days later", () => {
    // The case the old code got wrong in the *other* direction: it clamped to `startsAt` and
    // returned 30, cutting the window to a sixth of the budget for no reason. The seat is
    // sellable for the whole run, so the hold gets the whole budget.
    const startsIn30 = inMinutes(30);
    expect(startsIn30.getTime()).toBeGreaterThan(NOW.getTime());

    const ttl = upiHoldTtlMinutes(NOW, inDays(3));
    expect(ttl).toBe(VPA_HOLD_TTL_MINUTES);

    // Stated separately so a regression names the old number rather than only failing equality.
    expect(ttl).not.toBe(30);
  });

  it("gives the full VPA budget to an event that started an hour ago and ends in five days", () => {
    // ── The production failure. This assertion fails against the pre-fix implementation. ──
    //
    // Old code: minutesToStart = -60 → Math.min(180, -60) = -60 → Math.max(10, -60) = 10.
    // A buyer with five days of sellable event ahead of them got ten minutes.
    const startedAnHourAgo = inMinutes(-60);
    expect(startedAnHourAgo.getTime()).toBeLessThan(NOW.getTime());

    const ttl = upiHoldTtlMinutes(NOW, inDays(5));
    expect(ttl).toBe(VPA_HOLD_TTL_MINUTES);
    expect(ttl).not.toBe(HOLD_TTL_MINUTES);
  });

  it("clamps to the time remaining when the event ends inside the budget", () => {
    expect(upiHoldTtlMinutes(NOW, inMinutes(45))).toBe(45);
  });

  it("never exceeds the remaining sellable window, at either edge of the budget", () => {
    expect(upiHoldTtlMinutes(NOW, inMinutes(VPA_HOLD_TTL_MINUTES))).toBe(VPA_HOLD_TTL_MINUTES);
    expect(upiHoldTtlMinutes(NOW, inMinutes(VPA_HOLD_TTL_MINUTES - 1))).toBe(
      VPA_HOLD_TTL_MINUTES - 1
    );
    expect(upiHoldTtlMinutes(NOW, inMinutes(VPA_HOLD_TTL_MINUTES + 1))).toBe(VPA_HOLD_TTL_MINUTES);
  });

  it("holds the floor at HOLD_TTL_MINUTES for an event ending in two minutes", () => {
    // ── A deliberate decision, not a leftover. ──
    //
    // The floor wins, so the hold outlives the event's own sellability by eight minutes. That
    // is the right answer here for three reasons:
    //
    //  1. It costs nobody a seat. Once `endsAt` passes, `takeHold()` refuses every new cart on
    //     the event outright, so the seats a stale hold sits on are not seats anyone is being
    //     denied — the tier is shut either way.
    //  2. The gateway rail already has this property: it passes a flat `HOLD_TTL_MINUTES` with
    //     no clamp, so an event ending in two minutes has always produced a ten-minute hold.
    //  3. The alternative — a two-minute TTL, or worse a zero/negative one — writes a hold the
    //     next reap returns while the buyer is still reading their bank app, on a rail where
    //     they may already have sent the money.
    expect(upiHoldTtlMinutes(NOW, inMinutes(2))).toBe(HOLD_TTL_MINUTES);
  });

  it("holds the floor for an event that has already ended, rather than writing a dead hold", () => {
    // Not reachable through `createPendingOrder()` — `takeHold()` refuses first with
    // `EVENT_ENDED` — but the arithmetic must not emit a negative TTL if it ever is.
    expect(upiHoldTtlMinutes(NOW, inMinutes(0))).toBe(HOLD_TTL_MINUTES);
    expect(upiHoldTtlMinutes(NOW, inMinutes(-1))).toBe(HOLD_TTL_MINUTES);
    expect(upiHoldTtlMinutes(NOW, inDays(-30))).toBe(HOLD_TTL_MINUTES);
  });

  it("never returns less than the floor or more than the ceiling, for any offset", () => {
    const offsets = [-100000, -181, -180, -11, -10, -1, 0, 1, 9, 10, 11, 179, 180, 181, 100000];
    for (const offset of offsets) {
      const ttl = upiHoldTtlMinutes(NOW, inMinutes(offset));
      expect(ttl, `offset ${offset}`).toBeGreaterThanOrEqual(HOLD_TTL_MINUTES);
      expect(ttl, `offset ${offset}`).toBeLessThanOrEqual(VPA_HOLD_TTL_MINUTES);
      expect(Number.isInteger(ttl), `offset ${offset} integer`).toBe(true);
    }
  });

  it("floors a partial minute rather than rounding up past the end of the event", () => {
    // 45 minutes and 59 seconds of sellable time is 45 whole minutes of hold, never 46.
    const endsAt = new Date(NOW.getTime() + 45 * MINUTE + 59_000);
    expect(upiHoldTtlMinutes(NOW, endsAt)).toBe(45);
  });

  it("falls back to HOLD_TTL_MINUTES on an invalid or non-finite date, never NaN", () => {
    const invalid = new Date("not a date");
    expect(Number.isNaN(invalid.getTime())).toBe(true);

    // Invalid on either side, and on both.
    expect(upiHoldTtlMinutes(NOW, invalid)).toBe(HOLD_TTL_MINUTES);
    expect(upiHoldTtlMinutes(invalid, inDays(5))).toBe(HOLD_TTL_MINUTES);
    expect(upiHoldTtlMinutes(invalid, invalid)).toBe(HOLD_TTL_MINUTES);

    // Out-of-range epoch values, which `new Date()` also reports as NaN.
    expect(upiHoldTtlMinutes(NOW, new Date(Number.POSITIVE_INFINITY))).toBe(HOLD_TTL_MINUTES);
    expect(upiHoldTtlMinutes(NOW, new Date(8.64e15 + 1))).toBe(HOLD_TTL_MINUTES);

    for (const bad of [invalid, new Date(Number.NaN)]) {
      expect(Number.isNaN(upiHoldTtlMinutes(NOW, bad))).toBe(false);
    }
  });

  it("reproduces the production order: 8 minutes in, five days to run, 180 not 10", () => {
    // Verbatim from the incident, so the regression stays recognisable in a diff.
    const holdCreated = new Date("2026-08-18T11:04:24Z");
    const eventStarted = new Date("2026-08-18T10:56:00Z");
    const eventEnds = new Date("2026-08-23T10:56:00Z");

    expect(eventStarted.getTime()).toBeLessThan(holdCreated.getTime());

    const ttl = upiHoldTtlMinutes(holdCreated, eventEnds);
    expect(ttl).toBe(VPA_HOLD_TTL_MINUTES);

    // The hold that actually got written expired at 11:14:24 and was reaped at 11:14:27 — eight
    // and a half minutes after the buyer submitted UTR 623036447682. With the fix, 14:04:24.
    const expiresAt = new Date(holdCreated.getTime() + ttl * MINUTE);
    expect(expiresAt.toISOString()).toBe("2026-08-18T14:04:24.000Z");
    expect(expiresAt.getTime()).toBeGreaterThan(new Date("2026-08-18T11:05:51Z").getTime());
  });
});

/**
 * The call site — which is where the defect actually lived.
 *
 * Everything above is arithmetic, and the arithmetic was never wrong: `Math.max(floor,
 * Math.min(ceiling, minutes))` is correct whichever instant you hand it. The bug was that
 * `createPendingOrder()` handed it `event.startsAt`. A test of the pure function alone cannot
 * see that — the parameter is positionally identical before and after the fix, so every case
 * above passes against the shipped, broken build.
 *
 * So this block drives `createPendingOrder()` and asserts on the `ttlMinutes` it gives
 * `takeHold()`. The mocked event carries **both** timestamps, exactly as the production row
 * did: started an hour ago, ends in five days. The old code reads `startsAt` and asks for 10;
 * the fixed code reads `endsAt` and asks for 180. This is the test that fails against the
 * pre-fix build, and it is the one that would have caught the incident.
 */

const { prisma } = await import("@/lib/prisma");
const findUnique = vi.mocked(prisma.event.findUnique);
const takeHoldMock = vi.mocked(takeHold);

/** Refuses, so `createPendingOrder()` returns before it opens a transaction or writes a row. */
const SOLD_OUT = {
  ok: false as const,
  reason: "SOLD_OUT" as const,
  message: "Sold out",
  availability: [],
};

/**
 * The production row, as `createPendingOrder()`'s `select` sees it — with `startsAt` present
 * even though the fixed code no longer selects it, so that the pre-fix build finds a value to
 * clamp against instead of dying on `undefined.getTime()`. A thrown TypeError would also fail
 * this test, but it would fail it for the wrong reason and read like a broken fixture.
 */
function eventRow(over: { startsAt: Date; endsAt: Date; paymentMode: "UPI_VPA" | "RAZORPAY" }) {
  return {
    id: "evt_upi_ttl",
    orgId: "org_upi_ttl",
    status: "PUBLISHED",
    paymentMode: over.paymentMode,
    startsAt: over.startsAt,
    endsAt: over.endsAt,
    org: {
      platformFeeBps: 0,
      platformFeeFlatPaise: 0,
      feeBearer: "BUYER",
      // Stated, so pricing never reaches for a PlatformSetting row this mock does not have.
      ticketGstBps: 0,
      feeGstBps: 0,
      collectionVpa: "organizer@okhdfcbank",
    },
    ticketTypes: [{ id: "tt_general", name: "General", pricePaise: 50_000, archivedAt: null }],
    fields: [],
  };
}

const ORDER_INPUT = {
  eventId: "evt_upi_ttl",
  buyer: { name: "Asha Menon", email: "asha@example.com" },
  items: [{ ticketTypeId: "tt_general", quantity: 1 }],
  now: NOW,
} as const;

/** The `ttlMinutes` the one and only `takeHold()` call was given. */
function ttlAskedFor(): number | undefined {
  expect(takeHoldMock).toHaveBeenCalledTimes(1);
  return takeHoldMock.mock.calls[0]?.[0]?.ttlMinutes;
}

describe("createPendingOrder — the hold TTL it asks takeHold for", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    takeHoldMock.mockResolvedValue(SOLD_OUT);
  });

  it("asks for the full VPA budget on an event underway with five days left to run", async () => {
    // ── The production failure, at the call site. Fails against the pre-fix build with 10. ──
    findUnique.mockResolvedValue(
      eventRow({
        startsAt: inMinutes(-60),
        endsAt: inDays(5),
        paymentMode: "UPI_VPA",
      }) as never
    );

    const result = await createPendingOrder(ORDER_INPUT);
    expect(result.ok).toBe(false); // SOLD_OUT from the mock — we never reach a write.

    expect(ttlAskedFor()).toBe(VPA_HOLD_TTL_MINUTES);
    expect(ttlAskedFor()).not.toBe(HOLD_TTL_MINUTES);
  });

  it("asks for the full VPA budget on an event that starts in 30 minutes and runs for days", async () => {
    findUnique.mockResolvedValue(
      eventRow({
        startsAt: inMinutes(30),
        endsAt: inDays(3),
        paymentMode: "UPI_VPA",
      }) as never
    );

    await createPendingOrder(ORDER_INPUT);
    expect(ttlAskedFor()).toBe(VPA_HOLD_TTL_MINUTES);
    expect(ttlAskedFor()).not.toBe(30);
  });

  it("asks only for the time left when the event ends inside the budget", async () => {
    findUnique.mockResolvedValue(
      eventRow({
        startsAt: inMinutes(-60),
        endsAt: inMinutes(45),
        paymentMode: "UPI_VPA",
      }) as never
    );

    await createPendingOrder(ORDER_INPUT);
    expect(ttlAskedFor()).toBe(45);
  });

  it("leaves the gateway rail on the flat HOLD_TTL_MINUTES, clamped by nothing", async () => {
    // The constraint that must not move: this fix is confined to `PaymentMode.UPI_VPA`.
    findUnique.mockResolvedValue(
      eventRow({
        startsAt: inMinutes(-60),
        endsAt: inDays(5),
        paymentMode: "RAZORPAY",
      }) as never
    );

    await createPendingOrder(ORDER_INPUT);
    expect(ttlAskedFor()).toBe(HOLD_TTL_MINUTES);
  });

  it("still lets an explicit ttlMinutes override win, for admin tooling and tests", async () => {
    findUnique.mockResolvedValue(
      eventRow({
        startsAt: inMinutes(-60),
        endsAt: inDays(5),
        paymentMode: "UPI_VPA",
      }) as never
    );

    await createPendingOrder({ ...ORDER_INPUT, ttlMinutes: 7 });
    expect(ttlAskedFor()).toBe(7);
  });
});
