import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GATEWAY (IntelliForge's own Razorpay account) is a live choice again since 2026-12-06, after
 * being retired for new choices on 2026-12-04. Every write path that used to answer 409
 * `GATEWAY_RETIRED` must now accept it — and the take rate it charges is the operator's, so
 * `PUT /api/org` refuses the fee fields. Auth and Prisma mocked; schemas/routes real.
 */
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
vi.mock("@/lib/platform-fees", () => ({ loadGatewayFee: async () => null }));
vi.mock("@/lib/whatsapp-switch", () => ({ loadWhatsAppSwitchView: async () => null }));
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

async function expectNotRetired(res: Response) {
  const j = await res.clone().json();
  expect(j.code).not.toBe("GATEWAY_RETIRED");
  expect(res.status).toBeLessThan(300);
}

describe("POST /api/events", () => {
  it.each(["UPI_VPA", "GATEWAY", "RAZORPAY_CONNECT"])("accepts an explicit %s", async (m) => {
    const { POST } = await import("@/app/api/events/route");
    await expectNotRetired(await POST(req("POST", { ...EVENT, paymentMode: m })));
    expect(h.eventCreate.mock.calls[0][0].data.paymentMode).toBe(m);
  });
  it("seeds GATEWAY from an org default of GATEWAY", async () => {
    h.orgFindUnique.mockResolvedValue({ defaultPaymentMode: "GATEWAY", plan: "FREE" });
    const { POST } = await import("@/app/api/events/route");
    await expectNotRetired(await POST(req("POST", EVENT)));
    expect(h.eventCreate.mock.calls[0][0].data.paymentMode).toBe("GATEWAY");
  });
  it("is open to a FREE org — the gateway is in every plan", async () => {
    h.orgFindUnique.mockResolvedValue({ defaultPaymentMode: "UPI_VPA", plan: "FREE" });
    const { POST } = await import("@/app/api/events/route");
    await expectNotRetired(await POST(req("POST", { ...EVENT, paymentMode: "GATEWAY" })));
  });
});

describe("PATCH /api/events/[id]", () => {
  it("accepts switching a draft onto GATEWAY", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ paymentMode: "UPI_VPA" }));
    const { PATCH } = await import("@/app/api/events/[id]/route");
    await expectNotRetired(await PATCH(req("PATCH", { paymentMode: "GATEWAY" }), ctx));
    expect(h.eventUpdate).toHaveBeenCalled();
  });
  it("accepts switching a PUBLISHED event onto GATEWAY", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ status: "PUBLISHED", paymentMode: "UPI_VPA" }));
    const { PATCH } = await import("@/app/api/events/[id]/route");
    await expectNotRetired(await PATCH(req("PATCH", { paymentMode: "GATEWAY" }), ctx));
  });
  it("publishes a GATEWAY draft", async () => {
    h.eventFindFirst.mockResolvedValue(stored());
    const { PATCH } = await import("@/app/api/events/[id]/route");
    await expectNotRetired(await PATCH(req("PATCH", { status: "PUBLISHED" }), ctx));
    expect(h.eventUpdate).toHaveBeenCalled();
  });
  /*
   * `enteringUpiRail`: a LIVE gateway page switched onto UPI with nowhere for the money to go
   * would refuse every paid cart. Added while the rail was retired, kept now — it was only ever
   * about the destination rail, and e2e no longer pins it.
   */
  it("refuses moving a PUBLISHED GATEWAY event onto UPI_VPA when the org has no collection VPA", async () => {
    h.eventFindFirst.mockResolvedValue(stored({ status: "PUBLISHED" }));
    h.orgFindUnique.mockResolvedValue({ collectionVpa: null, plan: "PRO" });
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { paymentMode: "UPI_VPA" }), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/collection UPI id/);
    expect(h.eventUpdate).not.toHaveBeenCalled();
  });
  it("still lets a GATEWAY event move to UPI_VPA and publish", async () => {
    h.eventFindFirst.mockResolvedValue(stored());
    const { PATCH } = await import("@/app/api/events/[id]/route");
    const res = await PATCH(req("PATCH", { paymentMode: "UPI_VPA", status: "PUBLISHED" }), ctx);
    expect(res.status).toBe(200);
  });
});

describe("PUT /api/org", () => {
  it.each(["UPI_VPA", "GATEWAY", "RAZORPAY_CONNECT"])("accepts defaultPaymentMode %s", async (m) => {
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(req("PUT", { defaultPaymentMode: m }));
    expect(res.status).toBe(200);
    expect(h.orgUpdate.mock.calls[0][0].data.defaultPaymentMode).toBe(m);
  });

  /**
   * The take rate is the operator's (POST /api/admin/fees). An OWNER writing it is a
   * self-granted discount, so the fields are refused out loud — never stripped, which would read
   * as "saved" — and nothing is written, not even the other fields in the same body.
   */
  it.each([
    [{ platformFeeBps: 0 }],
    [{ platformFeeFlatPaise: 0 }],
    [{ name: "Renamed", platformFeeBps: 0, platformFeeFlatPaise: 0 }],
  ])("refuses an OWNER writing the fee: %j", async (body) => {
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(req("PUT", body));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("FEE_OPERATOR_ONLY");
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("never writes a fee column on an ordinary save", async () => {
    const { PUT } = await import("@/app/api/org/route");
    await PUT(req("PUT", { name: "Renamed", feeBearer: "ORGANIZER" }));
    const data = h.orgUpdate.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("platformFeeBps");
    expect(data).not.toHaveProperty("platformFeeFlatPaise");
    expect(data.feeBearer).toBe("ORGANIZER");
  });

  /**
   * The operator's WhatsApp block is not the organizer's to lift. Refused out loud like the fee,
   * and nothing is written — not even the owner's own switch riding in the same body.
   */
  it.each([[{ whatsappBlocked: false }], [{ whatsappEnabled: true, whatsappBlocked: false }]])(
    "refuses an OWNER writing the operator's WhatsApp block: %j",
    async (body) => {
      const { PUT } = await import("@/app/api/org/route");
      const res = await PUT(req("PUT", body));
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("WHATSAPP_OPERATOR_ONLY");
      expect(h.orgUpdate).not.toHaveBeenCalled();
    }
  );

  it("writes the owner's own WhatsApp switch, and leaves it alone when the body omits it", async () => {
    const { PUT } = await import("@/app/api/org/route");
    await PUT(req("PUT", { whatsappEnabled: true }));
    expect(h.orgUpdate.mock.calls[0][0].data.whatsappEnabled).toBe(true);
    expect(h.orgUpdate.mock.calls[0][0].data).not.toHaveProperty("whatsappBlocked");
    h.orgUpdate.mockClear();
    await PUT(req("PUT", { name: "Renamed" }));
    expect(h.orgUpdate.mock.calls[0][0].data.whatsappEnabled).toBeUndefined();
  });
});
