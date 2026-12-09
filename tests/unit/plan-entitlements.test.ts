import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PLAN_LIMITS, getPlanEntitlements, resolveOrgLimits } from "@/lib/plan-limits";

/**
 * QA D3 (05/12/2026): Billing contradicted the rest of the dashboard and itself —
 * "Published events at a time 0 of 1" beside five PUBLISHED events, "Seats per event: Up to 100"
 * beside an event with 1,000,000, and "Your own Razorpay account: Included" while Settings and
 * the new-event screen said "not available yet".
 *
 * `getPlanEntitlements()` is pure; `loadPlanUsage()` is pinned against real Postgres (skipped
 * without `DATABASE_URL` — never point it at `.env.local`, which is production).
 */

describe("getPlanEntitlements", () => {
  it("carries PLAN_LIMITS' numbers unchanged, so display and server refusals cannot disagree", () => {
    for (const plan of ["FREE", "PARTNER", "PRO"] as const) {
      const e = getPlanEntitlements(resolveOrgLimits(plan, null), { razorpayConnectConfigured: true });
      expect(e.plan).toBe(plan);
      expect(e.maxLiveEvents).toBe(PLAN_LIMITS[plan].maxLiveEvents);
      expect(e.maxSeatsPerEvent).toBe(PLAN_LIMITS[plan].maxSeatsPerEvent);
      expect(e.fileQuestions).toBe(PLAN_LIMITS[plan].fileQuestions);
      expect(e.razorpayConnect).toBe(PLAN_LIMITS[plan].razorpayConnect);
    }
  });

  it("a plan that includes Connect on a deployment without it is COMING_SOON, not 'Included'", () => {
    // Production today: Connect is open to every plan, and the partner app is not configured.
    expect(getPlanEntitlements(resolveOrgLimits("FREE", null), { razorpayConnectConfigured: false }).razorpayConnectAvailability).toBe(
      "COMING_SOON"
    );
    expect(getPlanEntitlements(resolveOrgLimits("PRO", null), { razorpayConnectConfigured: true }).razorpayConnectAvailability).toBe(
      "AVAILABLE"
    );
  });

  it("NOT_IN_PLAN wins over configuration when a plan excludes Connect", () => {
    const original = PLAN_LIMITS.FREE.razorpayConnect;
    PLAN_LIMITS.FREE.razorpayConnect = false;
    try {
      expect(getPlanEntitlements(resolveOrgLimits("FREE", null), { razorpayConnectConfigured: true }).razorpayConnectAvailability).toBe(
        "NOT_IN_PLAN"
      );
      expect(getPlanEntitlements(resolveOrgLimits("FREE", null), { razorpayConnectConfigured: false }).razorpayConnectAvailability).toBe(
        "NOT_IN_PLAN"
      );
    } finally {
      PLAN_LIMITS.FREE.razorpayConnect = original;
    }
  });
});

const DAY = 24 * 60 * 60 * 1000;
const hasDatabase = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDatabase)("loadPlanUsage (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let loadPlanUsage: typeof import("@/lib/plans").loadPlanUsage;
  const TAG = `planusage-${Date.now()}`;
  const orgIds: string[] = [];
  let freeOrg: string;
  let proOrg: string;
  let bigLive: string;

  async function mkEvent(
    orgId: string,
    slug: string,
    status: "PUBLISHED" | "DRAFT" | "CANCELLED",
    endsInDays: number,
    capacities: number[]
  ) {
    const endsAt = new Date(Date.now() + endsInDays * DAY);
    const e = await prisma.event.create({
      data: {
        orgId,
        title: slug,
        slug,
        status,
        paymentMode: "UPI_VPA",
        startsAt: new Date(endsAt.getTime() - 3 * 60 * 60 * 1000),
        endsAt,
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
        ticketTypes: {
          create: capacities.map((q, i) => ({ name: `T${i}`, pricePaise: 0, quantityTotal: q })),
        },
      },
      select: { id: true },
    });
    return e.id;
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    ({ loadPlanUsage } = await import("@/lib/plans"));
    for (const plan of ["FREE", "PRO"] as const) {
      const o = await prisma.organization.create({
        data: { name: `${TAG}-${plan}`, slug: `${TAG}-${plan.toLowerCase()}`, plan },
        select: { id: true },
      });
      orgIds.push(o.id);
    }
    [freeOrg, proOrg] = orgIds;

    // The QA shape on FREE: published events that have ended, two live ones (over the cap of 1,
    // i.e. grandfathered), one of them sized "Unlimited", plus a draft and a cancelled event.
    bigLive = await mkEvent(freeOrg, `${TAG}-big`, "PUBLISHED", 10, [1_000_000]);
    await mkEvent(freeOrg, `${TAG}-small`, "PUBLISHED", 12, [40, 30]);
    for (let i = 0; i < 5; i++) await mkEvent(freeOrg, `${TAG}-ended-${i}`, "PUBLISHED", -5 - i, [10]);
    await mkEvent(freeOrg, `${TAG}-draft`, "DRAFT", 20, [500]);
    await mkEvent(freeOrg, `${TAG}-cancelled`, "CANCELLED", 20, [500]);

    await mkEvent(proOrg, `${TAG}-pro-big`, "PUBLISHED", 10, [1_000_000]);
  }, 120_000);

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  });

  it("counts live events as PUBLISHED and not ended, and reports the ended ones beside them", async () => {
    const u = await loadPlanUsage(freeOrg);
    expect(u.plan).toBe("FREE");
    expect(u.liveEvents).toBe(2);
    expect(u.endedPublishedEvents).toBe(5);
  });

  it("names a live event above the seat cap as grandfathered; drafts and cancelled are not listed", async () => {
    const u = await loadPlanUsage(freeOrg);
    expect(u.grandfatheredEvents).toEqual([{ id: bigLive, title: `${TAG}-big`, seats: 1_000_000 }]);
    expect(u.largestLiveEventSeats).toBe(1_000_000);
  });

  it("an override moves the limits, the grandfathering and the round trip through Postgres", async () => {
    const { setOrgPlanOverrides, loadOrgLimits } = await import("@/lib/plans");
    // Raise the cap past the 1,000,000-seat event: nothing is grandfathered any more.
    const audit = {
      operator: { kind: "CLERK" as const, clerkUserId: "user_operator", label: "ops@example.test" },
      reason: "Agreed on a call",
    };
    const set = await setOrgPlanOverrides(
      freeOrg,
      { patch: { maxSeatsPerEvent: 2_000_000, maxLiveEvents: null } },
      audit
    );
    expect(set?.changed).toBe(true);
    let u = await loadPlanUsage(freeOrg);
    expect(u.limits).toMatchObject({ plan: "FREE", maxSeatsPerEvent: 2_000_000, maxLiveEvents: null });
    expect(u.limits.overridden).toEqual(["maxLiveEvents", "maxSeatsPerEvent"]);
    expect(u.grandfatheredEvents).toEqual([]);

    // null survives JSONB as "unlimited", not as an absent key.
    const row = await prisma.organization.findUnique({ where: { id: freeOrg }, select: { planOverrides: true } });
    expect(row?.planOverrides).toEqual({ maxSeatsPerEvent: 2_000_000, maxLiveEvents: null });

    // Clearing every override writes SQL NULL and puts the plan back.
    await setOrgPlanOverrides(freeOrg, { clearAll: true }, audit);
    // A repeat clear is a no-op and logs nothing.
    expect((await setOrgPlanOverrides(freeOrg, { clearAll: true }, audit))?.changed).toBe(false);
    const cleared = await prisma.organization.findUnique({ where: { id: freeOrg }, select: { planOverrides: true } });
    expect(cleared?.planOverrides).toBeNull();
    u = await loadPlanUsage(freeOrg);
    expect(u.limits.overridden).toEqual([]);
    expect((await loadOrgLimits(freeOrg)).maxSeatsPerEvent).toBe(100);
    expect(u.grandfatheredEvents.map((e) => e.id)).toEqual([bigLive]);

    // Both changes were logged in their own transactions, with who, why, before and after.
    const log = await prisma.operatorAction.findMany({
      where: { orgId: freeOrg },
      orderBy: { createdAt: "asc" },
    });
    expect(log.map((a) => a.kind)).toEqual(["LIMITS_SET", "LIMITS_SET"]);
    expect(log[0]).toMatchObject({
      actorKind: "CLERK",
      actorId: "user_operator",
      actorLabel: "ops@example.test",
      reason: "Agreed on a call",
      before: {},
      after: { maxSeatsPerEvent: 2_000_000, maxLiveEvents: null },
    });
    expect(log[1]).toMatchObject({ before: { maxSeatsPerEvent: 2_000_000, maxLiveEvents: null }, after: {} });
  });

  it("an unlimited plan grandfathers nothing", async () => {
    const u = await loadPlanUsage(proOrg);
    expect(u.grandfatheredEvents).toEqual([]);
    expect(u.liveEvents).toBe(1);
    expect(u.endedPublishedEvents).toBe(0);
  });
});
