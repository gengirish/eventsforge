import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** GATEWAY retired for new choices (2026-12-04). Auth and Prisma mocked; schemas/routes real. */
const h = vi.hoisted(() => ({
  eventFindFirst: vi.fn(),
  eventUpdate: vi.fn(),
  eventCreate: vi.fn(),
  tierCount: vi.fn(),
  orgFindUnique: vi.fn(),
  orgUpdate: vi.fn(),
  getConnectionStatus: vi.fn(),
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
    event: { findFirst: h.eventFindFirst, update: h.eventUpdate, create: h.eventCreate },
    ticketType: { count: h.tierCount },
    organization: { findUnique: h.orgFindUnique, update: h.orgUpdate },
  },
}));
vi.mock("@/lib/razorpay-connect", () => ({ getConnectionStatus: h.getConnectionStatus }));
vi.mock("@/lib/razorpay-connect-dto", () => ({ loadRazorpayConnectDto: async () => null }));
vi.mock("@/app/api/_dto", () => ({
  toEventDto: (e: unknown) => e,
  toEventListItemDto: (e: unknown) => e,
  toOrgDto: (o: unknown) => o,
}));

const req = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api/x", {
    method,
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const ctx = { params: Promise.resolve({ id: "ev1" }) };

const EVENT = {
  title: "Fest",
  startsAt: "2030-01-01T10:00:00+05:30",
  endsAt: "2030-01-01T18:00:00+05:30",
};
const stored = (over: Record<string, unknown> = {}) => ({
  id: "ev1",
  status: "DRAFT",
  startsAt: new Date("2030-01-01T04:30:00Z"),
  endsAt: new Date("2030-01-01T12:30:00Z"),
  publishedAt: null,
  paymentMode: "GATEWAY",
  registrationClosesAt: null,
  _count: { ticketTypes: 1 },
  ...over,
});

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.resetAllMocks();
  h.eventUpdate.mockResolvedValue({ id: "ev1", ticketTypes: [] });
  h.eventCreate.mockResolvedValue({ id: "ev1", ticketTypes: [], _count: { ticketTypes: 0 } });
  h.orgUpdate.mockResolvedValue({ id: "org_A" });
  h.tierCount.mockResolvedValue(1);
  // `plan: "PRO"` is stated rather than inherited: without it the org reads as FREE, and the plan
  // limits (src/lib/plan-limits.ts) refuse Razorpay Connect before the rail checks this file pins.
  h.orgFindUnique.mockResolvedValue({
    defaultPaymentMode: "UPI_VPA",
    collectionVpa: "organizer@okhdfcbank",
    plan: "PRO",
  });
});

async function expectRetired(res: Response) {
  expect(res.status).toBe(409);
  const j = await res.json();
  expect(j.success).toBe(false);
  expect(j.code).toBe("GATEWAY_RETIRED");
}

describe("POST /api/events", () => {
  it("refuses an explicit GATEWAY", async () => {
    const { POST } = await import("@/app/api/events/route");
    await expectRetired(await POST(req("POST", { ...EVENT, paymentMode: "GATEWAY" })));
    expect(h.eventCreate).not.toHaveBeenCalled();
  });
  it("refuses a stale org default of GATEWAY", async () => {
    h.orgFindUnique.mockResolvedValue({ defaultPaymentMode: "GATEWAY" });
    const { POST } = await import("@/app/api/events/route");
    await expectRetired(await POST(req("POST", EVENT)));
  });
  it.each(["UPI_VPA", "RAZORPAY_CONNECT"])("accepts %s", async (m) => {
    const { POST } = await import("@/app/api/events/route");
    const res = await POST(req("POST", { ...EVENT, paymentMode: m }));
    expect(res.status).toBeLessThan(300);
    expect(h.eventCreate.mock.calls[0][0].data.paymentMode).toBe(m);
  });
});

describe("PATCH /api/events/[id]", () => {
  it("refuses switching onto GATEWAY", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ paymentMode: "UPI_VPA" }));
    const { PATCH } = await import("@/app/api/events/[id]/route");
    await expectRetired(await PATCH(req("PATCH", { paymentMode: "GATEWAY" }), ctx));
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });
  it("accepts an unchanged GATEWAY while editing a straggler", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ status: "PUBLISHED" }));
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { description: "new", paymentMode: "GATEWAY" }), ctx);
    expect(res.status).toBe(200);
    expect(h.eventUpdate).toHaveBeenCalled();
  });
  it("refuses publishing a GATEWAY draft, naming the fix", async () => {
    h.eventFindFirst.mockResolvedValue(stored());
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx);
    await expectRetired(res.clone());
    expect((await res.json()).error).toMatch(/Direct UPI/);
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });
  it("lets a published straggler stay published", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ status: "PUBLISHED" }));
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { status: "PUBLISHED", title: "Renamed" }), ctx);
    expect(res.status).toBe(200);
  });
  it("accepts moving a GATEWAY draft to UPI_VPA and publishing", async () => {
    h.eventFindFirst.mockResolvedValue(stored());
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { paymentMode: "UPI_VPA", status: "PUBLISHED" }), ctx);
    expect(res.status).toBe(200);
  });
});

describe("PUT /api/org", () => {
  it("refuses defaultPaymentMode GATEWAY", async () => {
    const { PUT } = await import("@/app/api/org/route");
    await expectRetired(await PUT(req("PUT", { defaultPaymentMode: "GATEWAY" })));
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });
  it.each(["UPI_VPA", "RAZORPAY_CONNECT"])("accepts %s", async (m) => {
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(req("PUT", { defaultPaymentMode: m }));
    expect(res.status).toBe(200);
  });
});
