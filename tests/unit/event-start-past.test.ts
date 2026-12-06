import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  START_IN_PAST_MESSAGE,
  START_PAST_GRACE_MS,
  eventCreateSchema,
  eventCreateSchemaAt,
  eventUpdateSchema,
  startIsInPast,
} from "@/lib/validations";
import { validateComposerDraft, type ComposerDraftFields } from "@/components/dashboard/composer-validation";

const NOW = new Date("2026-12-06T10:00:00Z");
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

describe("startIsInPast", () => {
  it("allows the grace window and refuses beyond it", () => {
    expect(startIsInPast(iso(0), NOW)).toBe(false);
    expect(startIsInPast(iso(-START_PAST_GRACE_MS), NOW)).toBe(false);
    expect(startIsInPast(iso(-START_PAST_GRACE_MS - 1), NOW)).toBe(true);
    expect(startIsInPast(iso(3_600_000), NOW)).toBe(false);
  });
  it("does not call garbage 'past'", () => {
    expect(startIsInPast("nope", NOW)).toBe(false);
  });
});

describe("eventCreateSchemaAt", () => {
  const base = (startOff: number, endOff: number) => ({
    title: "Fest",
    startsAt: iso(startOff),
    endsAt: iso(endOff),
  });
  it("refuses a past start with path startsAt", () => {
    const r = eventCreateSchemaAt(NOW).safeParse(base(-86_400_000, 3_600_000));
    expect(r.success).toBe(false);
    if (!r.success) {
      const issue = r.error.issues.find((i) => i.path[0] === "startsAt");
      expect(issue?.message).toBe(START_IN_PAST_MESSAGE);
    }
  });
  it("accepts a future start", () => {
    expect(eventCreateSchemaAt(NOW).safeParse(base(3_600_000, 7_200_000)).success).toBe(true);
  });
  it("still enforces end after start", () => {
    const r = eventCreateSchemaAt(NOW).safeParse(base(7_200_000, 3_600_000));
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.some((i) => i.path[0] === "endsAt")).toBe(true);
  });
  it("leaves the time-independent schemas alone", () => {
    const past = base(-86_400_000, -3_600_000);
    expect(eventCreateSchema.safeParse(past).success).toBe(true);
    expect(eventUpdateSchema.safeParse({ startsAt: past.startsAt }).success).toBe(true);
  });
});

describe("validateComposerDraft", () => {
  // 2026-12-06T10:00Z = 15:30 IST
  const ok: ComposerDraftFields = {
    title: "Fest",
    timezone: "Asia/Kolkata",
    startDate: "2026-12-07",
    startTime: "10:00",
    endDate: "2026-12-07",
    endTime: "12:00",
    priceRupees: "",
    capacity: "",
  };
  const ctx: { seatCap: number | null; now: Date } = { seatCap: 100, now: NOW };
  const v = (over: Partial<ComposerDraftFields>, c = ctx) =>
    validateComposerDraft({ ...ok, ...over }, c);

  it("accepts a valid draft", () => {
    expect(v({})).toEqual({});
    expect(v({ priceRupees: "499.50", capacity: "100" })).toEqual({});
  });
  it("refuses a negative price", () => {
    expect(v({ priceRupees: "-50" }).priceRupees).toBe("Price can't be negative");
  });
  it("refuses three decimals", () => {
    expect(v({ priceRupees: "10.123" }).priceRupees).toMatch(/2 decimals/);
  });
  it("refuses capacity 0, over the cap, and non-integers; blank is fine", () => {
    expect(v({ capacity: "0" }).capacity).toBeDefined();
    expect(v({ capacity: "500" }).capacity).toMatch(/up to 100/);
    expect(v({ capacity: "1.5" }).capacity).toBeDefined();
    expect(v({ capacity: "" }).capacity).toBeUndefined();
    expect(v({ capacity: "500" }, { seatCap: null, now: NOW }).capacity).toBeUndefined();
  });
  it("refuses end before start", () => {
    expect(v({ endTime: "09:00" }).endDate).toBe("Event must end after it starts");
  });
  it("refuses a start in the past", () => {
    expect(v({ startDate: "2026-12-01", endDate: "2026-12-02" }).startDate).toBe(START_IN_PAST_MESSAGE);
  });
  it("flags missing dates", () => {
    expect(v({ startDate: "" }).startDate).toBeDefined();
  });
});

// ── Routes ─────────────────────────────────────────────────────────────────────────────────
vi.setConfig({ testTimeout: 30_000 });
const h = vi.hoisted(() => ({
  eventCreate: vi.fn(),
  orgFindUnique: vi.fn(),
  duplicateEvent: vi.fn(),
}));
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async () => ({ adminId: "a1", orgId: "org_A", role: "OWNER", email: "o@x.test", clerkUserId: "u1" }),
  };
});
vi.mock("@/lib/prisma", () => ({
  prisma: {
    event: { create: h.eventCreate, findFirst: vi.fn() },
    organization: { findUnique: h.orgFindUnique },
  },
}));
vi.mock("@/lib/event-duplicate", () => ({ duplicateEvent: h.duplicateEvent }));
vi.mock("@/lib/razorpay-connect", () => ({ getConnectionStatus: vi.fn() }));
vi.mock("@/lib/razorpay-connect-dto", () => ({ loadRazorpayConnectDto: async () => null }));
vi.mock("@/app/api/_dto", () => ({
  toEventDto: (e: unknown) => e,
  toEventListItemDto: (e: unknown) => e,
  toOrgDto: (o: unknown) => o,
}));

const req = (body: unknown) =>
  new NextRequest("http://localhost/api/x", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

describe("past-start refusal on the routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.orgFindUnique.mockResolvedValue({ defaultPaymentMode: "UPI_VPA", collectionVpa: "o@okhdfcbank", plan: "PRO" });
    h.eventCreate.mockResolvedValue({ id: "ev1", ticketTypes: [] });
  });

  it("POST /api/events answers 400 for a past start", async () => {
    const { POST } = await import("@/app/api/events/route");
    const res = await POST(
      req({ title: "Fest", startsAt: "2020-01-01T10:00:00Z", endsAt: "2020-01-01T12:00:00Z" })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain(START_IN_PAST_MESSAGE);
    expect(h.eventCreate).not.toHaveBeenCalled();
  });

  it("POST /api/events/[id]/duplicate answers 400 for a past start", async () => {
    const { POST } = await import("@/app/api/events/[id]/duplicate/route");
    const res = await POST(req({ startsAt: "2020-01-01T10:00:00Z" }), {
      params: Promise.resolve({ id: "ev1" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(START_IN_PAST_MESSAGE);
    expect(h.duplicateEvent).not.toHaveBeenCalled();
  });
});
