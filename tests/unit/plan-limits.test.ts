import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PLAN_LIMITS,
  committedSeats,
  fieldTypeRefusal,
  liveEventRefusal,
  paymentModeRefusal,
  resolveOrgLimits,
  seatRefusal,
} from "@/lib/plan-limits";

/** A plan's limits with no override — what the pure rules take. */
const L = (plan: "FREE" | "PARTNER" | "PRO") => resolveOrgLimits(plan, null);

/**
 * Organization plans (2026-12-04). The pure rules first, then each route that enforces one, with
 * auth and Prisma mocked and the routes and schemas real.
 *
 * The property every route test protects: a limit is enforced where an organizer configures, and
 * a change that does not move an event further past a limit is never refused — so an org that was
 * already over a FREE limit when it landed there (every org did) can still edit what it has.
 */

const h = vi.hoisted(() => ({
  orgFindUnique: vi.fn(),
  orgUpdate: vi.fn(),
  actionCreate: vi.fn(),
  eventFindFirst: vi.fn(),
  eventUpdate: vi.fn(),
  eventCount: vi.fn(),
  tierCount: vi.fn(),
  tierFindMany: vi.fn(),
  tierFindFirst: vi.fn(),
  tierCreate: vi.fn(),
  tierUpdate: vi.fn(),
  executeRaw: vi.fn(),
  fieldCount: vi.fn(),
  fieldCreate: vi.fn(),
  fieldAggregate: vi.fn(),
  getConnectionStatus: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async () => ({
      adminId: "a1",
      orgId: "org_A",
      role: "OWNER",
      email: "o@x.test",
      clerkUserId: "u1",
    }),
  };
});
vi.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = {
    organization: { findUnique: h.orgFindUnique, update: h.orgUpdate },
    operatorAction: { create: h.actionCreate },
    event: { findFirst: h.eventFindFirst, update: h.eventUpdate, count: h.eventCount },
    ticketType: {
      count: h.tierCount,
      findMany: h.tierFindMany,
      findFirst: h.tierFindFirst,
      create: h.tierCreate,
      update: h.tierUpdate,
    },
    registrationField: {
      count: h.fieldCount,
      create: h.fieldCreate,
      aggregate: h.fieldAggregate,
    },
    $executeRaw: h.executeRaw,
  };
  client.$transaction = async (fn: (tx: unknown) => unknown) => fn(client);
  return { prisma: client };
});
vi.mock("@/lib/razorpay-connect", () => ({ getConnectionStatus: h.getConnectionStatus }));
vi.mock("@/app/api/_dto", () => ({
  toEventDto: (e: unknown) => e,
  toTierDto: (t: unknown) => t,
  tierCapacityConflictMessage: () => "floor",
}));

vi.setConfig({ testTimeout: 30_000 });

const req = (method: string, body: unknown, headers: Record<string, string> = {}) =>
  new NextRequest("http://localhost/api/x", {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
const ctx = { params: Promise.resolve({ id: "ev1" }) };

const tier = (over: Record<string, unknown> = {}) => ({
  id: "t1",
  quantityTotal: 50,
  quantitySold: 0,
  quantityHeld: 0,
  archivedAt: null,
  ...over,
});

const plan = (p: "FREE" | "PARTNER" | "PRO") => h.orgFindUnique.mockResolvedValue({ plan: p });

async function expectPlanLimit(res: Response) {
  expect(res.status).toBe(409);
  const j = await res.json();
  expect(j.success).toBe(false);
  expect(j.code).toBe("PLAN_LIMIT");
  return j.error as string;
}

beforeEach(() => {
  vi.resetAllMocks();
  plan("FREE");
  h.eventFindFirst.mockResolvedValue({ id: "ev1" });
  h.tierCreate.mockImplementation(async ({ data }: { data: unknown }) => data);
  h.tierUpdate.mockImplementation(async ({ data }: { data: unknown }) => data);
  h.eventUpdate.mockResolvedValue({ id: "ev1", ticketTypes: [] });
  h.executeRaw.mockResolvedValue(1);
  h.tierCount.mockResolvedValue(1);
  h.eventCount.mockResolvedValue(0);
  h.fieldCount.mockResolvedValue(0);
  h.tierFindMany.mockResolvedValue([]);
  h.fieldAggregate.mockResolvedValue({ _max: { sortOrder: null } });
  h.fieldCreate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "f1",
    ...data,
    archivedAt: null,
  }));
});

// ─────────────────────────────────────────────────────────────────────────────
// Pure rules
// ─────────────────────────────────────────────────────────────────────────────

describe("PLAN_LIMITS", () => {
  it("pins the FREE plan the owner chose on 2026-12-04", () => {
    expect(PLAN_LIMITS.FREE).toEqual({
      maxLiveEvents: 1,
      maxSeatsPerEvent: 100,
      fileQuestions: false,
      // Open to every plan for now (2026-12-04); the gate is one boolean in PLAN_LIMITS.
      razorpayConnect: true,
    });
  });

  it("leaves PARTNER and PRO unlimited", () => {
    for (const p of ["PARTNER", "PRO"] as const) {
      expect(PLAN_LIMITS[p]).toEqual({
        maxLiveEvents: null,
        maxSeatsPerEvent: null,
        fileQuestions: true,
        razorpayConnect: true,
      });
    }
  });
});

describe("committedSeats", () => {
  it("counts a live tier's full capacity and an archived tier's sold seats only", () => {
    expect(
      committedSeats([
        { quantityTotal: 60, quantitySold: 10, archivedAt: null },
        { quantityTotal: 500, quantitySold: 7, archivedAt: new Date() },
        { quantityTotal: 40, quantitySold: 0, archivedAt: "2026-12-01T00:00:00Z" },
      ])
    ).toBe(67);
  });
});

describe("seatRefusal", () => {
  it("accepts up to the cap and refuses one past it", () => {
    expect(seatRefusal(L("FREE"), 0, 100)).toBeNull();
    expect(seatRefusal(L("FREE"), 0, 101)?.kind).toBe("SEATS");
  });

  it("lets an event already over the cap shrink or stay put, never grow", () => {
    expect(seatRefusal(L("FREE"), 1_000_000, 1_000_000)).toBeNull();
    expect(seatRefusal(L("FREE"), 1_000_000, 500)).toBeNull();
    expect(seatRefusal(L("FREE"), 500, 501)?.kind).toBe("SEATS");
  });

  it("never refuses an unlimited plan", () => {
    expect(seatRefusal(L("PRO"), 0, 1_000_000)).toBeNull();
    expect(seatRefusal(L("PARTNER"), 0, 1_000_000)).toBeNull();
  });
});

describe("fieldTypeRefusal / paymentModeRefusal / liveEventRefusal", () => {
  it("refuses only FILE, only on FREE", () => {
    expect(fieldTypeRefusal(L("FREE"), "FILE")?.kind).toBe("FILE_QUESTIONS");
    expect(fieldTypeRefusal(L("FREE"), "TEXT")).toBeNull();
    expect(fieldTypeRefusal(L("PRO"), "FILE")).toBeNull();
  });

  it("refuses Razorpay Connect on no plan while it is open to every plan", () => {
    for (const p of ["FREE", "PARTNER", "PRO"] as const) {
      expect(paymentModeRefusal(L(p), "RAZORPAY_CONNECT")).toBeNull();
      expect(paymentModeRefusal(L(p), "UPI_VPA")).toBeNull();
    }
  });

  it("allows the first live event and refuses the second", () => {
    expect(liveEventRefusal(L("FREE"), 0)).toBeNull();
    expect(liveEventRefusal(L("FREE"), 1)?.message).toMatch(/1 published event at a time/);
    expect(liveEventRefusal(L("PRO"), 40)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────

const TIER = { name: "General", pricePaise: 0, quantityTotal: 100 };

describe("POST /api/events/[id]/tiers — seats per event", () => {
  it("accepts a first tier at exactly the FREE cap", async () => {
    const { POST } = await import("@/app/api/events/[id]/tiers/route");
    const res = await POST(req("POST", TIER), ctx);
    expect(res.status).toBe(201);
    expect(h.tierCreate).toHaveBeenCalled();
  });

  it("refuses a tier that takes the event past 100 seats, and creates nothing", async () => {
    h.tierFindMany.mockResolvedValue([tier({ quantityTotal: 60 })]);
    const { POST } = await import("@/app/api/events/[id]/tiers/route");
    const msg = await expectPlanLimit(await POST(req("POST", { ...TIER, quantityTotal: 41 }), ctx));
    expect(msg).toMatch(/up to 100 seats per event/);
    expect(h.tierCreate).not.toHaveBeenCalled();
  });

  it("accepts the same tier on PRO", async () => {
    plan("PRO");
    const { POST } = await import("@/app/api/events/[id]/tiers/route");
    const res = await POST(req("POST", { ...TIER, quantityTotal: 1_000_000 }), ctx);
    expect(res.status).toBe(201);
  });
});

describe("PATCH /api/events/[id]/tiers — resizing and restoring", () => {
  it("lets an over-cap legacy tier shrink while still over the cap", async () => {
    const legacy = tier({ quantityTotal: 1_000_000 });
    h.tierFindFirst.mockResolvedValue(legacy);
    h.tierFindMany.mockResolvedValue([legacy]);
    const { PATCH } = await import("@/app/api/events/[id]/tiers/route");
    const res = await PATCH(req("PATCH", { id: "t1", quantityTotal: 500 }), ctx);
    expect(res.status).toBe(200);
    expect(h.executeRaw).toHaveBeenCalled();
  });

  it("refuses growing a tier past the cap before the capacity UPDATE runs", async () => {
    const t = tier({ quantityTotal: 100 });
    h.tierFindFirst.mockResolvedValue(t);
    h.tierFindMany.mockResolvedValue([t]);
    const { PATCH } = await import("@/app/api/events/[id]/tiers/route");
    await expectPlanLimit(await PATCH(req("PATCH", { id: "t1", quantityTotal: 101 }), ctx));
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it("refuses restoring an archived tier when that crosses the cap", async () => {
    const archived = tier({ id: "t1", quantityTotal: 80, archivedAt: new Date() });
    h.tierFindFirst.mockResolvedValue(archived);
    h.tierFindMany.mockResolvedValue([archived, tier({ id: "t2", quantityTotal: 50 })]);
    const { PATCH } = await import("@/app/api/events/[id]/tiers/route");
    await expectPlanLimit(await PATCH(req("PATCH", { id: "t1", archived: false }), ctx));
    expect(h.tierUpdate).not.toHaveBeenCalled();
  });

  it("does not consult the plan for an edit that leaves capacity alone", async () => {
    h.tierFindFirst.mockResolvedValue(tier({ quantityTotal: 1_000_000 }));
    const { PATCH } = await import("@/app/api/events/[id]/tiers/route");
    const res = await PATCH(req("PATCH", { id: "t1", name: "Renamed" }), ctx);
    expect(res.status).toBe(200);
    expect(h.tierFindMany).not.toHaveBeenCalled();
  });
});

const stored = (over: Record<string, unknown> = {}) => ({
  id: "ev1",
  status: "DRAFT",
  startsAt: new Date("2030-01-01T04:30:00Z"),
  endsAt: new Date("2030-01-01T12:30:00Z"),
  publishedAt: null,
  paymentMode: "UPI_VPA",
  registrationClosesAt: null,
  _count: { ticketTypes: 1 },
  ...over,
});

describe("PATCH /api/events/[id] — publishing on FREE", () => {
  beforeEach(() => {
    h.eventFindFirst.mockResolvedValue(stored());
    h.orgFindUnique.mockResolvedValue({ plan: "FREE", collectionVpa: "organizer@okhdfcbank" });
    h.tierFindMany.mockResolvedValue([tier({ quantityTotal: 100 })]);
  });

  it("publishes the first live event", async () => {
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx);
    expect(res.status).toBe(200);
    expect(h.eventUpdate).toHaveBeenCalled();
  });

  it("refuses a second while another has not ended, and excludes itself from the count", async () => {
    h.eventCount.mockResolvedValue(1);
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const msg = await expectPlanLimit(await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx));
    expect(msg).toMatch(/1 published event at a time/);
    expect(h.eventUpdate).not.toHaveBeenCalled();
    const where = h.eventCount.mock.calls[0][0].where;
    expect(where).toMatchObject({ orgId: "org_A", status: "PUBLISHED", id: { not: "ev1" } });
    expect(where.endsAt.gt).toBeInstanceOf(Date);
  });

  it("refuses publishing a draft sized past the cap", async () => {
    h.tierFindMany.mockResolvedValue([tier({ quantityTotal: 1_000_000 })]);
    const { PATCH } = await import("@/app/api/events/[id]/route");
    await expectPlanLimit(await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx));
  });

  it("refuses publishing a draft carrying a FILE question", async () => {
    h.fieldCount.mockResolvedValue(1);
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const msg = await expectPlanLimit(await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx));
    expect(msg).toMatch(/File-upload questions/);
  });

  it("accepts an already-Connect event echoing its rail on an ordinary edit", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ status: "PUBLISHED", paymentMode: "RAZORPAY_CONNECT" }));
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { title: "Renamed", paymentMode: "RAZORPAY_CONNECT" }), ctx);
    expect(res.status).toBe(200);
  });

  it("does not plan-refuse switching a FREE org's event onto Razorpay Connect", async () => {
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { paymentMode: "RAZORPAY_CONNECT" }), ctx);
    const j = await res.json();
    expect(j.code).not.toBe("PLAN_LIMIT");
  });

  it("skips every count on an unlimited plan", async () => {
    h.orgFindUnique.mockResolvedValue({ plan: "PARTNER", collectionVpa: "organizer@okhdfcbank" });
    h.eventCount.mockResolvedValue(9);
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx);
    expect(res.status).toBe(200);
    expect(h.eventCount).not.toHaveBeenCalled();
  });
});

describe("POST /api/events/[id]/fields — FILE questions", () => {
  it("refuses a FILE question on FREE and creates nothing", async () => {
    const { POST } = await import("@/app/api/events/[id]/fields/route");
    await expectPlanLimit(await POST(req("POST", { label: "Medical form", type: "FILE" }), ctx));
    expect(h.fieldCreate).not.toHaveBeenCalled();
  });

  it("accepts a TEXT question on FREE", async () => {
    const { POST } = await import("@/app/api/events/[id]/fields/route");
    const res = await POST(req("POST", { label: "T-shirt", type: "TEXT" }), ctx);
    expect(res.status).toBe(201);
  });
});

describe("GET /api/org/razorpay/connect", () => {
  it("does not send a FREE org back with plan_limit", async () => {
    const { GET } = await import("@/app/api/org/razorpay/connect/route");
    const res = await GET(new NextRequest("http://localhost/api/org/razorpay/connect"));
    expect(res.headers.get("location") ?? "").not.toMatch(/razorpay=plan_limit/);
  });
});

describe("POST /api/admin/orgs/plan", () => {
  const SECRET = "s3cret-for-tests";
  beforeEach(() => {
    process.env.ADMIN_SECRET = SECRET;
  });

  it("refuses without the admin secret", async () => {
    const { POST } = await import("@/app/api/admin/orgs/plan/route");
    const res = await POST(req("POST", { orgSlug: "club", plan: "PRO" }));
    expect(res.status).toBe(401);
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("moves an org by slug and records when", async () => {
    h.orgFindUnique
      .mockResolvedValueOnce({ id: "org_A" })
      .mockResolvedValueOnce({ id: "org_A", slug: "club", plan: "FREE" });
    const { POST } = await import("@/app/api/admin/orgs/plan/route");
    const res = await POST(
      req("POST", { orgSlug: "club", plan: "PARTNER" }, { authorization: `Bearer ${SECRET}` })
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({
      orgId: "org_A",
      slug: "club",
      plan: "PARTNER",
      previous: "FREE",
    });
    const update = h.orgUpdate.mock.calls[0][0];
    expect(update.data.plan).toBe("PARTNER");
    expect(update.data.planUpdatedAt).toBeInstanceOf(Date);
  });

  it("refuses naming the org both ways at once", async () => {
    const { POST } = await import("@/app/api/admin/orgs/plan/route");
    const res = await POST(
      req(
        "POST",
        { orgSlug: "club", orgId: "org_A", plan: "PRO" },
        { authorization: `Bearer ${SECRET}` }
      )
    );
    expect(res.status).toBe(400);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Per-organization overrides (2026-12-09)
// ─────────────────────────────────────────────────────────────────────────────

describe("resolveOrgLimits", () => {
  it("is the plan unchanged when there is no override, and lists nothing as overridden", () => {
    for (const p of ["FREE", "PARTNER", "PRO"] as const) {
      expect(resolveOrgLimits(p, null)).toEqual({ ...PLAN_LIMITS[p], plan: p, overridden: [] });
    }
  });

  it("lets a present key win and an absent key inherit", () => {
    const l = resolveOrgLimits("FREE", { maxSeatsPerEvent: 500 });
    expect(l.maxSeatsPerEvent).toBe(500);
    expect(l.maxLiveEvents).toBe(PLAN_LIMITS.FREE.maxLiveEvents);
    expect(l.fileQuestions).toBe(false);
    expect(l.overridden).toEqual(["maxSeatsPerEvent"]);
  });

  it("reads null on a numeric limit as unlimited, not as inherit", () => {
    const l = resolveOrgLimits("FREE", { maxLiveEvents: null });
    expect(l.maxLiveEvents).toBeNull();
    expect(liveEventRefusal(l, 40)).toBeNull();
  });

  it("can hold a plan tighter than it is", () => {
    const l = resolveOrgLimits("PRO", { maxLiveEvents: 2, fileQuestions: false });
    expect(liveEventRefusal(l, 2)?.kind).toBe("LIVE_EVENTS");
    expect(fieldTypeRefusal(l, "FILE")?.kind).toBe("FILE_QUESTIONS");
  });

  it("ignores a value that does not parse — whole, not key by key — and so never widens access", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // One good key beside one bad one: applying the good key alone would hand out 5000 seats on
    // the strength of a row nobody can vouch for.
    for (const raw of [{ maxSeatsPerEvent: 5000, maxLiveEvents: -1 }, { bogus: true }, "500", [1], 0]) {
      expect(resolveOrgLimits("FREE", raw)).toEqual({ ...PLAN_LIMITS.FREE, plan: "FREE", overridden: [] });
    }
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("names the override, not the plan, in a refusal it caused", () => {
    const l = resolveOrgLimits("FREE", { maxSeatsPerEvent: 250 });
    const msg = seatRefusal(l, 0, 251)?.message ?? "";
    expect(msg).toMatch(/custom plan allows up to 250 seats/);
    expect(msg).not.toMatch(/Free plan/);
    // An inherited limit on the same org still names the plan.
    expect(liveEventRefusal(l, 1)?.message).toMatch(/The Free plan allows 1 published event/);
  });
});

describe("plan overrides reach the routes that enforce them", () => {
  it("lets a FREE org with 500 seats agreed size a tier at 300, and refuses 501", async () => {
    h.orgFindUnique.mockResolvedValue({ plan: "FREE", planOverrides: { maxSeatsPerEvent: 500 } });
    const { POST } = await import("@/app/api/events/[id]/tiers/route");
    expect((await POST(req("POST", { ...TIER, quantityTotal: 300 }), ctx)).status).toBe(201);
    const msg = await expectPlanLimit(await POST(req("POST", { ...TIER, quantityTotal: 501 }), ctx));
    expect(msg).toMatch(/up to 500 seats/);
  });

  it("lets a FREE org with 3 live events agreed publish a third, and refuses a fourth", async () => {
    h.eventFindFirst.mockResolvedValue(stored());
    h.orgFindUnique.mockResolvedValue({
      plan: "FREE",
      planOverrides: { maxLiveEvents: 3 },
      collectionVpa: "organizer@okhdfcbank",
    });
    h.tierFindMany.mockResolvedValue([tier({ quantityTotal: 100 })]);
    const { PATCH } = await import("@/app/api/events/[id]/route");
    h.eventCount.mockResolvedValue(2);
    expect((await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx)).status).toBe(200);
    h.eventCount.mockResolvedValue(3);
    const msg = await expectPlanLimit(await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx));
    expect(msg).toMatch(/3 published events at a time/);
  });

  it("lets a FREE org with file questions enabled add one", async () => {
    h.orgFindUnique.mockResolvedValue({ plan: "FREE", planOverrides: { fileQuestions: true } });
    const { POST } = await import("@/app/api/events/[id]/fields/route");
    const res = await POST(req("POST", { label: "Medical form", type: "FILE" }), ctx);
    expect(res.status).not.toBe(409);
  });
});

describe("/api/admin/orgs/limits", () => {
  const SECRET = "s3cret-for-tests";
  const auth = { authorization: `Bearer ${SECRET}` };
  const row = (planOverrides: unknown) => ({
    id: "org_A",
    slug: "club",
    plan: "FREE",
    planOverrides,
    planOverridesUpdatedAt: null,
  });
  beforeEach(() => {
    process.env.ADMIN_SECRET = SECRET;
    h.orgUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      ...row(data.planOverrides === Prisma.DbNull ? null : data.planOverrides),
      planOverridesUpdatedAt: data.planOverridesUpdatedAt,
    }));
  });

  it("refuses without the admin secret, on read and on write", async () => {
    const { GET, POST } = await import("@/app/api/admin/orgs/limits/route");
    expect((await GET(new NextRequest("http://localhost/api/x?orgSlug=club"))).status).toBe(401);
    const res = await POST(req("POST", { orgSlug: "club", limits: { maxSeatsPerEvent: 500 } }));
    expect(res.status).toBe(401);
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("merges a patch onto what is stored, and answers with the effective limits", async () => {
    h.orgFindUnique.mockResolvedValueOnce({ id: "org_A" }).mockResolvedValueOnce(row({ fileQuestions: true }));
    const { POST } = await import("@/app/api/admin/orgs/limits/route");
    const res = await POST(
      req("POST", { orgSlug: "club", limits: { maxSeatsPerEvent: 500, maxLiveEvents: null } }, auth)
    );
    expect(res.status).toBe(200);
    const update = h.orgUpdate.mock.calls[0][0];
    expect(update.data.planOverrides).toEqual({ fileQuestions: true, maxSeatsPerEvent: 500, maxLiveEvents: null });
    expect(update.data.planOverridesUpdatedAt).toBeInstanceOf(Date);
    const data = (await res.json()).data;
    expect(data.changed).toBe(true);
    expect(data.planLimits).toEqual(PLAN_LIMITS.FREE);
    expect(data.effective).toMatchObject({
      plan: "FREE",
      maxSeatsPerEvent: 500,
      maxLiveEvents: null,
      fileQuestions: true,
      razorpayConnect: PLAN_LIMITS.FREE.razorpayConnect,
    });
  });

  it('removes one override with "inherit", and stores SQL NULL once none are left', async () => {
    h.orgFindUnique.mockResolvedValueOnce({ id: "org_A" }).mockResolvedValueOnce(row({ maxSeatsPerEvent: 500 }));
    const { POST } = await import("@/app/api/admin/orgs/limits/route");
    const res = await POST(req("POST", { orgSlug: "club", limits: { maxSeatsPerEvent: "inherit" } }, auth));
    expect(res.status).toBe(200);
    expect(h.orgUpdate.mock.calls[0][0].data.planOverrides).toBe(Prisma.DbNull);
    expect((await res.json()).data.effective.maxSeatsPerEvent).toBe(PLAN_LIMITS.FREE.maxSeatsPerEvent);
  });

  it("clears everything with inherit: true", async () => {
    h.orgFindUnique
      .mockResolvedValueOnce({ id: "org_A" })
      .mockResolvedValueOnce(row({ maxSeatsPerEvent: 500, fileQuestions: true }));
    const { POST } = await import("@/app/api/admin/orgs/limits/route");
    const res = await POST(req("POST", { orgSlug: "club", inherit: true }, auth));
    expect(res.status).toBe(200);
    expect(h.orgUpdate.mock.calls[0][0].data.planOverrides).toBe(Prisma.DbNull);
  });

  it("writes nothing when the patch already matches", async () => {
    h.orgFindUnique.mockResolvedValueOnce({ id: "org_A" }).mockResolvedValueOnce(row({ maxSeatsPerEvent: 500 }));
    const { POST } = await import("@/app/api/admin/orgs/limits/route");
    const res = await POST(req("POST", { orgSlug: "club", limits: { maxSeatsPerEvent: 500 } }, auth));
    expect(res.status).toBe(200);
    expect((await res.json()).data.changed).toBe(false);
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("refuses out-of-bounds values, unknown keys and an empty patch before touching the org", async () => {
    const { POST } = await import("@/app/api/admin/orgs/limits/route");
    for (const limits of [
      { maxSeatsPerEvent: 0 },
      { maxSeatsPerEvent: 2.5 },
      { maxLiveEvents: 1001 },
      { fileQuestions: "yes" },
      { plan: "PRO" },
      {},
    ]) {
      const res = await POST(req("POST", { orgSlug: "club", limits }, auth));
      expect(res.status, JSON.stringify(limits)).toBe(400);
    }
    expect(h.orgFindUnique).not.toHaveBeenCalled();
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("answers 404 for an org that does not exist", async () => {
    h.orgFindUnique.mockResolvedValue(null);
    const { POST } = await import("@/app/api/admin/orgs/limits/route");
    const res = await POST(req("POST", { orgSlug: "nope", limits: { fileQuestions: true } }, auth));
    expect(res.status).toBe(404);
  });
});
