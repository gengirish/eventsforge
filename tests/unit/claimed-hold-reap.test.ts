import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * An expired hold whose order carries an unverified UPI claim is never reaped — by the inline
 * reap, by `reapExpiredHolds()` or by `sweepExpiredHolds()`. That buyer has paid the organizer's
 * VPA and is waiting on a human; reaping first turns "Verify" into HOLD_EXPIRED and a refund
 * (the 2026-08-18 incident; raised again by the Phase 1 review of QA D2, 06/12/2026).
 *
 * Real Postgres only — the rule is a conjunct in raw SQL. No `DATABASE_URL` -> skipped. Never
 * point this at `.env.local` (production).
 *
 * **SKIPPED — the change it pins was reverted pending an owner decision (06/12/2026).** The Phase 2
 * review showed an unbounded version is an inventory lock anyone can take by typing invented UTRs,
 * which `claimUpiPayment()`'s own comment in `checkout.ts` already rules out. Kept (not deleted) so
 * a bounded version — e.g. only claims made while the hold was live, for a capped time — can
 * re-enable it. Against current code 4 of these 6 fail, by design.
 */
const DAY = 24 * 60 * 60 * 1000;

describe.skip("claimed UPI holds survive the reap (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let inv: typeof import("@/lib/inventory");
  const TAG = `claimreap-${Date.now()}`;
  let orgId: string;
  let eventId: string;
  let tierId: string;
  let n = 0;

  async function holdWithOrder(claimed: boolean, status: "PENDING" | "CANCELLED" = "PENDING") {
    n += 1;
    const res = await inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 2 }] });
    if (!res.ok) throw new Error(res.message);
    const order = await prisma.order.create({
      data: {
        orgId,
        eventId,
        reference: `${TAG}-${n}`,
        status,
        buyerName: "B",
        buyerEmail: "b@example.com",
        subtotalPaise: 200_000,
        totalPaise: 200_000,
        paymentModeSnapshot: "UPI_VPA",
        ...(claimed ? { upiUtr: `${Date.now()}${n}`.slice(-12).padStart(12, "1"), paymentClaimedAt: new Date() } : {}),
      },
      select: { id: true },
    });
    await prisma.hold.update({
      where: { id: res.hold.id },
      data: { orderId: order.id, expiresAt: new Date(Date.now() - 60_000) },
    });
    return { holdId: res.hold.id, orderId: order.id };
  }

  const held = async () =>
    (await prisma.ticketType.findUniqueOrThrow({ where: { id: tierId }, select: { quantityHeld: true } }))
      .quantityHeld;
  const holdStatus = async (id: string) =>
    (await prisma.hold.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    inv = await import("@/lib/inventory");
    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG, plan: "PRO", collectionVpa: "organizer@okhdfcbank" },
      select: { id: true },
    });
    orgId = org.id;
    const start = Date.now() + 10 * DAY;
    const event = await prisma.event.create({
      data: {
        orgId,
        title: TAG,
        slug: TAG,
        status: "PUBLISHED",
        paymentMode: "UPI_VPA",
        startsAt: new Date(start),
        endsAt: new Date(start + 3 * 60 * 60 * 1000),
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
      },
      select: { id: true },
    });
    eventId = event.id;
    const tier = await prisma.ticketType.create({
      data: { eventId, name: "GA", pricePaise: 200_000, quantityTotal: 50 },
      select: { id: true },
    });
    tierId = tier.id;
  }, 120_000);

  afterAll(async () => {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
  });

  it("reapExpiredHolds skips a claimed hold and still reaps an unclaimed one beside it", async () => {
    const claimed = await holdWithOrder(true);
    const unclaimed = await holdWithOrder(false);
    const before = await held();

    const r = await inv.reapExpiredHolds({ eventIds: [eventId] });

    expect(await holdStatus(claimed.holdId)).toBe("ACTIVE");
    expect(await holdStatus(unclaimed.holdId)).toBe("EXPIRED");
    expect(r.holdsReleased).toBe(1);
    expect(await held()).toBe(before - 2);
  });

  it("the inline reap inside takeHold() leaves the claimed hold's seats held", async () => {
    const claimed = await holdWithOrder(true);
    const before = await held();
    const next = await inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 1 }] });
    expect(next.ok).toBe(true);
    expect(await holdStatus(claimed.holdId)).toBe("ACTIVE");
    expect(await held()).toBe(before + 1);
  });

  it("sweepExpiredHolds neither reaps it nor counts the event as having work", async () => {
    // Every other expired hold on this event is gone after the first test, so only protected
    // ones remain: the event must not be chosen at all.
    await inv.reapExpiredHolds({ eventIds: [eventId] });
    const claimed = await holdWithOrder(true);
    const r = await inv.sweepExpiredHolds({ eventIds: [eventId] });
    expect(r.eventsSwept).toBe(0);
    expect(await holdStatus(claimed.holdId)).toBe("ACTIVE");
  });

  it("once the claim is rejected (paymentClaimedAt cleared, order still PENDING) the hold is reaped", async () => {
    const claimed = await holdWithOrder(true);
    await prisma.order.update({
      where: { id: claimed.orderId },
      data: { upiUtr: null, paymentClaimedAt: null },
    });
    await inv.reapExpiredHolds({ eventIds: [eventId] });
    expect(await holdStatus(claimed.holdId)).toBe("EXPIRED");
  });

  it("a claim on an order that is no longer PENDING protects nothing", async () => {
    const h = await holdWithOrder(true, "CANCELLED");
    await inv.reapExpiredHolds({ eventIds: [eventId] });
    expect(await holdStatus(h.holdId)).toBe("EXPIRED");
  });

  it("a claimed hold is still converted by consumeHold() when the organizer verifies late", async () => {
    const claimed = await holdWithOrder(true);
    await inv.reapExpiredHolds({ eventIds: [eventId] });
    const result = await prisma.$transaction((tx) => inv.consumeHold(claimed.holdId, tx));
    expect(result.ok).toBe(true);
    expect(await holdStatus(claimed.holdId)).toBe("CONSUMED");
  });
});
