import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * `loadEventSeatStats()` and `loadExpiredHeldByTier()`, against real Postgres.
 * No `DATABASE_URL` -> skipped. Never point this at `.env.local` (production).
 */
const DAY = 24 * 60 * 60 * 1000;
const hasDatabase = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDatabase)("loadEventSeatStats (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let loadEventSeatStats: typeof import("@/components/dashboard/data").loadEventSeatStats;
  let loadExpiredHeldByTier: typeof import("@/components/dashboard/data").loadExpiredHeldByTier;
  const orgIds: string[] = [];
  const TAG = `seatstats-${Date.now()}`;
  let orgA: string;
  let orgB: string;
  let eventA: string;
  let eventB: string;
  let eventEnded: string;
  let endedTier: string;
  let endedHold: string;

  async function mkEvent(
    orgId: string,
    slug: string,
    status: "CANCELLED" | "PUBLISHED",
    past = false
  ) {
    const start = Date.now() + (past ? -10 : 30) * DAY;
    const e = await prisma.event.create({
      data: {
        orgId,
        title: slug,
        slug,
        status,
        paymentMode: "UPI_VPA",
        startsAt: new Date(start),
        endsAt: new Date(start + 3 * 60 * 60 * 1000),
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
      },
      select: { id: true },
    });
    return e.id;
  }

  async function mkOrder(
    orgId: string,
    eventId: string,
    n: string,
    status: "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | "PENDING",
    totalPaise: number,
    refundedPaise: number
  ) {
    await prisma.order.create({
      data: {
        orgId,
        eventId,
        reference: `${TAG}-${n}`,
        status,
        buyerName: "B",
        buyerEmail: "b@example.com",
        subtotalPaise: totalPaise,
        totalPaise,
        refundedPaise,
      },
    });
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    ({ loadEventSeatStats, loadExpiredHeldByTier } = await import("@/components/dashboard/data"));

    for (const k of ["a", "b"]) {
      const o = await prisma.organization.create({
        data: { name: `${TAG}-${k}`, slug: `${TAG}-${k}`, plan: "PRO" },
        select: { id: true },
      });
      orgIds.push(o.id);
    }
    [orgA, orgB] = orgIds;

    eventA = await mkEvent(orgA, `${TAG}-ea`, "CANCELLED");
    eventB = await mkEvent(orgB, `${TAG}-eb`, "PUBLISHED");

    // Event A: a live tier (cap 100, sold 3) and an ARCHIVED tier that sold 5 of 50.
    await prisma.ticketType.create({
      data: { eventId: eventA, name: "Live", quantityTotal: 100, quantitySold: 3 },
    });
    await prisma.ticketType.create({
      data: {
        eventId: eventA,
        name: "Old",
        quantityTotal: 50,
        quantitySold: 5,
        archivedAt: new Date(),
      },
    });
    await prisma.ticketType.create({
      data: { eventId: eventB, name: "Other", quantityTotal: 999, quantitySold: 7 },
    });

    await mkOrder(orgA, eventA, "p1", "PAID", 10_001, 0);
    await mkOrder(orgA, eventA, "p2", "PARTIALLY_REFUNDED", 20_003, 5_000);
    await mkOrder(orgA, eventA, "full", "REFUNDED", 30_000, 30_000);
    await mkOrder(orgA, eventA, "pend", "PENDING", 40_000, 0);
    await mkOrder(orgB, eventB, "other", "PAID", 99_900, 0);

    // An ended event whose hold lapsed and nobody reaped.
    eventEnded = await mkEvent(orgA, `${TAG}-ended`, "PUBLISHED", true);
    const t = await prisma.ticketType.create({
      data: { eventId: eventEnded, name: "T", quantityTotal: 10, quantityHeld: 3 },
      select: { id: true },
    });
    endedTier = t.id;
    const h = await prisma.hold.create({
      data: {
        eventId: eventEnded,
        status: "ACTIVE",
        expiresAt: new Date(Date.now() - 45 * DAY),
        items: { create: [{ ticketTypeId: endedTier, quantity: 1 }] },
      },
      select: { id: true },
    });
    endedHold = h.id;
    // A second, still-live hold on the same tier: held, but NOT expired.
    await prisma.hold.create({
      data: {
        eventId: eventEnded,
        status: "ACTIVE",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        items: { create: [{ ticketTypeId: endedTier, quantity: 2 }] },
      },
    });
  });

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  });

  it("sold includes an archived tier's quantitySold", async () => {
    const s = (await loadEventSeatStats(orgA)).get(eventA)!;
    expect(s.sold).toBe(8);
  });

  it("total counts live tiers only", async () => {
    const s = (await loadEventSeatStats(orgA)).get(eventA)!;
    expect(s.total).toBe(100);
  });

  it("excludes another org's events entirely", async () => {
    const all = await loadEventSeatStats(orgA);
    expect(all.has(eventB)).toBe(false);
    expect((await loadEventSeatStats(orgA, [eventB])).has(eventB)).toBe(false);
    expect((await loadEventSeatStats(orgB)).get(eventB)!.refundsPending).toEqual({
      count: 1,
      outstandingPaise: 99_900,
    });
  });

  it("refunds pending counts PAID and PARTIALLY_REFUNDED, not REFUNDED or PENDING; sums exactly", async () => {
    const s = (await loadEventSeatStats(orgA, [eventA])).get(eventA)!;
    expect(s.refundsPending).toEqual({ count: 2, outstandingPaise: 10_001 + (20_003 - 5_000) });
  });

  it("an empty eventIds list returns nothing", async () => {
    expect((await loadEventSeatStats(orgA, [])).size).toBe(0);
  });

  /*
   * The event page used to SWEEP expired holds on load. Review refused it: an expired hold may
   * belong to a UPI buyer who has paid and awaits verification, and `consumeHold()` accepts that
   * hold on purpose. So the page now only reports them, and these tests pin that it is a read.
   */
  it("reports seats in expired ACTIVE holds per tier, excluding live holds", async () => {
    expect(await loadExpiredHeldByTier(orgA, eventEnded)).toEqual({ [endedTier]: 1 });
  });

  it("is a read: the expired hold stays ACTIVE and quantityHeld is untouched", async () => {
    await loadExpiredHeldByTier(orgA, eventEnded);
    const tier = await prisma.ticketType.findUniqueOrThrow({ where: { id: endedTier } });
    expect(tier.quantityHeld).toBe(3);
    const hold = await prisma.hold.findUniqueOrThrow({ where: { id: endedHold } });
    expect(hold.status).toBe("ACTIVE");
  });

  it("is org-scoped: another org asking for this event gets nothing", async () => {
    expect(await loadExpiredHeldByTier(orgB, eventEnded)).toEqual({});
  });
});
