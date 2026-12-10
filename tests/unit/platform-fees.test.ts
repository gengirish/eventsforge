import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The GATEWAY take rate at two levels (2026-12-06): a platform rate in `PlatformSetting`, and a
 * nullable per-org override on `Organization`. `src/lib/platform-fees.ts` is the one definition
 * of the effective rate; `POST /api/admin/fees` is its only writer. Prisma mocked.
 */
const h = vi.hoisted(() => ({
  settingFindUnique: vi.fn(),
  settingUpsert: vi.fn(),
  orgFindUnique: vi.fn(),
  orgFindMany: vi.fn(),
  orgUpdate: vi.fn(),
  actionCreate: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = {
    platformSetting: { findUnique: h.settingFindUnique, upsert: h.settingUpsert },
    organization: { findUnique: h.orgFindUnique, findMany: h.orgFindMany, update: h.orgUpdate },
    operatorAction: { create: h.actionCreate },
  };
  client.$transaction = async (fn: (tx: unknown) => unknown) => fn(client);
  return { prisma: client };
});

import { feeRateForOrder, resolveGatewayFee, SEEDED_PLATFORM_FEE } from "@/lib/platform-fees";
import { computeOrderMoney } from "@/lib/checkout";

const PLATFORM = { bps: 300, flatPaise: 300 };
const INHERIT = { platformFeeBps: null, platformFeeFlatPaise: null };
const SECRET = "test-admin-secret-0123456789";
const previousSecret = process.env.ADMIN_SECRET;

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.resetAllMocks();
  process.env.ADMIN_SECRET = SECRET;
  h.settingFindUnique.mockResolvedValue({
    id: "default",
    gatewayFeeBps: 300,
    gatewayFeeFlatPaise: 300,
    updatedAt: new Date("2026-12-06T00:00:00Z"),
  });
});
afterAll(() => {
  if (previousSecret === undefined) delete process.env.ADMIN_SECRET;
  else process.env.ADMIN_SECRET = previousSecret;
});

describe("resolveGatewayFee", () => {
  it("inherits the platform rate when the org has no override", () => {
    expect(resolveGatewayFee(INHERIT, PLATFORM)).toEqual({ bps: 300, flatPaise: 300, source: "PLATFORM" });
  });
  it("uses a complete org override, zero included", () => {
    expect(resolveGatewayFee({ platformFeeBps: 0, platformFeeFlatPaise: 0 }, PLATFORM)).toEqual({
      bps: 0,
      flatPaise: 0,
      source: "ORG",
    });
  });
  it("never mixes an overridden half with an inherited half", () => {
    // The DB CHECK forbids this row; the resolver must not invent a third rate from it either.
    expect(resolveGatewayFee({ platformFeeBps: 100, platformFeeFlatPaise: null }, PLATFORM).source).toBe(
      "PLATFORM"
    );
  });
});

describe("feeRateForOrder", () => {
  it("reads the platform row for a GATEWAY order on an inheriting org", async () => {
    h.settingFindUnique.mockResolvedValue({ gatewayFeeBps: 250, gatewayFeeFlatPaise: 0, updatedAt: new Date() });
    expect(await feeRateForOrder(INHERIT, "GATEWAY")).toEqual({ bps: 250, flatPaise: 0 });
  });
  it.each(["UPI_VPA", "RAZORPAY_CONNECT"] as const)("costs no query on %s", async (mode) => {
    expect(await feeRateForOrder(INHERIT, mode)).toEqual({ bps: 0, flatPaise: 0 });
    expect(h.settingFindUnique).not.toHaveBeenCalled();
  });
  it("prefers the org override and skips the platform read", async () => {
    expect(await feeRateForOrder({ platformFeeBps: 150, platformFeeFlatPaise: 100 }, "GATEWAY")).toEqual({
      bps: 150,
      flatPaise: 100,
    });
    expect(h.settingFindUnique).not.toHaveBeenCalled();
  });
  it("falls back to the seeded rate, loudly, if the singleton row is missing", async () => {
    h.settingFindUnique.mockResolvedValue(null);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await feeRateForOrder(INHERIT, "GATEWAY")).toEqual(SEEDED_PLATFORM_FEE);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
  it("prices a ₹500 gateway ticket at the resolved rate, and a UPI one at zero", async () => {
    const line = [{ ticketTypeId: "t", quantity: 1, unitPricePaise: 50_000, tierNameSnapshot: "GA" }];
    const gw = await feeRateForOrder(INHERIT, "GATEWAY");
    const gateway = computeOrderMoney(line, {
      platformFeeBps: gw.bps,
      platformFeeFlatPaise: gw.flatPaise,
      feeBearer: "BUYER",
      paymentMode: "GATEWAY",
      ticketGstBps: 0,
      feeGstBps: 0,
    });
    expect(gateway.platformFeePaise).toBe(1_500 + 300);
    const upi = await feeRateForOrder(INHERIT, "UPI_VPA");
    const direct = computeOrderMoney(line, {
      platformFeeBps: upi.bps,
      platformFeeFlatPaise: upi.flatPaise,
      feeBearer: "BUYER",
      paymentMode: "UPI_VPA",
      ticketGstBps: 0,
      feeGstBps: 0,
    });
    expect(direct.platformFeePaise).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// /api/admin/fees
// ─────────────────────────────────────────────────────────────────────────────

const adminReq = (method: "GET" | "POST", body?: unknown, query = "", secret: string | null = SECRET) =>
  new NextRequest(`http://localhost/api/admin/fees${query}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { authorization: `Bearer ${secret}` }),
    },
  });

describe("/api/admin/fees", () => {
  it.each([null, "wrong-secret-of-another-len", SECRET.replace(/.$/, "X")])(
    "refuses a bad or missing ADMIN_SECRET (%s)",
    async (secret) => {
      const { POST } = await import("@/app/api/admin/fees/route");
      const res = await POST(adminReq("POST", { scope: "PLATFORM", bps: 0, flatPaise: 0 }, "", secret));
      expect(res.status).toBe(401);
      expect(h.settingUpsert).not.toHaveBeenCalled();
    }
  );

  it("fails closed when ADMIN_SECRET is unset", async () => {
    delete process.env.ADMIN_SECRET;
    const { GET } = await import("@/app/api/admin/fees/route");
    expect((await GET(adminReq("GET"))).status).toBe(401);
  });

  it("sets the platform rate", async () => {
    h.settingUpsert.mockResolvedValue({ gatewayFeeBps: 200, gatewayFeeFlatPaise: 0, updatedAt: new Date() });
    h.orgFindMany.mockResolvedValue([]);
    const { POST } = await import("@/app/api/admin/fees/route");
    const res = await POST(adminReq("POST", { scope: "PLATFORM", bps: 200, flatPaise: 0 }));
    expect(res.status).toBe(200);
    expect(h.settingUpsert.mock.calls[0][0].update).toEqual({ gatewayFeeBps: 200, gatewayFeeFlatPaise: 0 });
    expect(h.actionCreate.mock.calls[0][0].data).toMatchObject({
      kind: "PLATFORM_FEE_SET",
      actorKind: "ADMIN_SECRET",
      actorId: null,
      orgId: null,
      before: { bps: 300, flatPaise: 300 },
      after: { bps: 200, flatPaise: 0 },
    });
  });

  it("restating the platform rate writes and logs nothing", async () => {
    h.orgFindMany.mockResolvedValue([]);
    const { POST } = await import("@/app/api/admin/fees/route");
    const res = await POST(adminReq("POST", { scope: "PLATFORM", bps: 300, flatPaise: 300 }));
    expect(res.status).toBe(200);
    expect(h.settingUpsert).not.toHaveBeenCalled();
    expect(h.actionCreate).not.toHaveBeenCalled();
  });

  it.each([
    [{ scope: "PLATFORM", bps: 30_000, flatPaise: 0 }],
    [{ scope: "PLATFORM", bps: -1, flatPaise: 0 }],
    [{ scope: "PLATFORM", bps: 300, flatPaise: 10_001 }],
    [{ scope: "PLATFORM", bps: 2.5, flatPaise: 0 }],
    [{ scope: "PLATFORM", bps: 300 }],
    [{ scope: "ORG", orgSlug: "a", bps: 300 }],
    [{ scope: "ORG", bps: 300, flatPaise: 0 }],
    [{ scope: "ORG", orgSlug: "a", orgId: "b", inherit: true }],
    [{ scope: "ORG", orgSlug: "a", inherit: false }],
    [{ scope: "ORG", orgSlug: "a", bps: 300, flatPaise: 0, inherit: true }],
    [{ scope: "EVERYONE", bps: 0, flatPaise: 0 }],
  ])("refuses %j with 400 and writes nothing", async (body) => {
    const { POST } = await import("@/app/api/admin/fees/route");
    expect((await POST(adminReq("POST", body))).status).toBe(400);
    expect(h.settingUpsert).not.toHaveBeenCalled();
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("sets an org override as a pair", async () => {
    h.orgFindUnique
      .mockResolvedValueOnce({ id: "org_A" })
      .mockResolvedValueOnce({ id: "org_A", slug: "a", ...INHERIT })
      .mockResolvedValueOnce({ id: "org_A", slug: "a", platformFeeBps: 100, platformFeeFlatPaise: 0 });
    const { POST } = await import("@/app/api/admin/fees/route");
    const res = await POST(adminReq("POST", { scope: "ORG", orgSlug: "a", bps: 100, flatPaise: 0 }));
    expect(res.status).toBe(200);
    expect(h.orgUpdate.mock.calls[0][0]).toEqual({
      where: { id: "org_A" },
      data: { platformFeeBps: 100, platformFeeFlatPaise: 0 },
    });
    expect((await res.json()).data.org).toMatchObject({ bps: 100, flatPaise: 0, source: "ORG" });
    expect(h.actionCreate.mock.calls[0][0].data).toMatchObject({
      kind: "ORG_FEE_SET",
      orgId: "org_A",
      orgSlug: "a",
      before: { inherit: true },
      after: { bps: 100, flatPaise: 0 },
    });
  });

  it("clears an override with inherit: true, and reports the platform rate", async () => {
    h.orgFindUnique
      .mockResolvedValueOnce({ id: "org_A" })
      .mockResolvedValueOnce({ id: "org_A", slug: "a", platformFeeBps: 200, platformFeeFlatPaise: 0 })
      .mockResolvedValueOnce({ id: "org_A", slug: "a", ...INHERIT });
    const { POST } = await import("@/app/api/admin/fees/route");
    const res = await POST(adminReq("POST", { scope: "ORG", orgId: "org_A", inherit: true }));
    expect(res.status).toBe(200);
    expect(h.orgUpdate.mock.calls[0][0].data).toEqual({ platformFeeBps: null, platformFeeFlatPaise: null });
    expect((await res.json()).data.org).toMatchObject({ bps: 300, flatPaise: 300, source: "PLATFORM" });
  });

  it("404s an unknown org and writes nothing", async () => {
    h.orgFindUnique.mockResolvedValue(null);
    const { POST } = await import("@/app/api/admin/fees/route");
    const res = await POST(adminReq("POST", { scope: "ORG", orgSlug: "nope", inherit: true }));
    expect(res.status).toBe(404);
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("GET lists the platform rate and every override", async () => {
    h.orgFindMany.mockResolvedValue([
      { id: "o1", slug: "a", name: "A", platformFeeBps: 0, platformFeeFlatPaise: 0 },
    ]);
    const { GET } = await import("@/app/api/admin/fees/route");
    const body = await (await GET(adminReq("GET"))).json();
    expect(body.data.platform).toMatchObject({ bps: 300, flatPaise: 300 });
    expect(body.data.overrides).toEqual([{ orgId: "o1", slug: "a", name: "A", bps: 0, flatPaise: 0 }]);
    expect(h.orgFindMany.mock.calls[0][0].where).toEqual({ platformFeeBps: { not: null } });
  });

  it("GET ?orgSlug= reports one org's effective rate", async () => {
    h.orgFindUnique.mockResolvedValue({ id: "o1", slug: "a", ...INHERIT });
    const { GET } = await import("@/app/api/admin/fees/route");
    const body = await (await GET(adminReq("GET", undefined, "?orgSlug=a"))).json();
    expect(body.data.org).toMatchObject({ slug: "a", bps: 300, flatPaise: 300, source: "PLATFORM" });
    expect(body.data.overrides).toBeNull();
  });
});
