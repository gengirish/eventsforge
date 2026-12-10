import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SAME_VPA_CODE, orgUpdateSchema, sameVpa } from "@/lib/validations";

/**
 * QA D4 (05/12/2026): the payout UPI id and the collection UPI id held the same value, and the
 * settings page — which says the two "must never hold the same value by accident" — showed no
 * warning. Equal values stay legal; they now need an explicit "intentionally the same" on every
 * save while they are equal, enforced by the schema (both in one body) and by `PUT /api/org`
 * (one in the body, the other stored). Stored values are never rewritten.
 *
 * Auth and Prisma mocked; schema and route real — the pattern `gateway-retired.test.ts` uses.
 */

const h = vi.hoisted(() => ({
  orgFindUnique: vi.fn(),
  orgUpdate: vi.fn(),
}));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async () => ({ adminId: "a1", orgId: "org_A", role: "OWNER", email: "o@x.test", clerkUserId: "u1" }),
  };
});
vi.mock("@/lib/prisma", () => ({
  prisma: { organization: { findUnique: h.orgFindUnique, update: h.orgUpdate } },
}));
vi.mock("@/lib/razorpay-connect-dto", () => ({ loadRazorpayConnectDto: async () => null }));
// The effective gateway fee (src/lib/platform-fees.ts) rides on the OWNER response; not under test here.
vi.mock("@/lib/platform-fees", () => ({ loadGatewayFee: async () => null }));
vi.mock("@/lib/whatsapp-switch", () => ({ loadWhatsAppSwitchView: async () => null }));
vi.mock("@/app/api/_dto", () => ({ toOrgDto: (o: unknown) => o }));

const put = (body: unknown) =>
  new NextRequest("http://localhost/api/org", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.resetAllMocks();
  h.orgUpdate.mockResolvedValue({ id: "org_A" });
  h.orgFindUnique.mockResolvedValue({ payoutVpa: null, collectionVpa: null, plan: "PRO" });
});

describe("sameVpa", () => {
  it("compares trimmed and case-insensitively", () => {
    expect(sameVpa("girish@okhdfcbank", "girish@okhdfcbank")).toBe(true);
    expect(sameVpa(" Girish@OKHDFCBank ", "girish@okhdfcbank")).toBe(true);
    expect(sameVpa("a@okaxis", "b@okaxis")).toBe(false);
  });

  it("never calls empty or absent values the same", () => {
    expect(sameVpa("", "")).toBe(false);
    expect(sameVpa(null, null)).toBe(false);
    expect(sameVpa(undefined, "a@okaxis")).toBe(false);
    expect(sameVpa("  ", "  ")).toBe(false);
  });
});

describe("orgUpdateSchema — same payout and collection VPA", () => {
  it("refuses equal values without the acknowledgement, on the acknowledgement path", () => {
    const parsed = orgUpdateSchema.safeParse({ payoutVpa: "xy@okaxis", collectionVpa: "XY@okaxis" });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0].path).toEqual(["acknowledgeSameVpa"]);
  });

  it("accepts equal values with the acknowledgement", () => {
    const parsed = orgUpdateSchema.safeParse({
      payoutVpa: "xy@okaxis",
      collectionVpa: "xy@okaxis",
      acknowledgeSameVpa: true,
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts different values, and either one alone", () => {
    expect(orgUpdateSchema.safeParse({ payoutVpa: "xy@okaxis", collectionVpa: "yz@okaxis" }).success).toBe(true);
    expect(orgUpdateSchema.safeParse({ payoutVpa: "xy@okaxis" }).success).toBe(true);
    expect(orgUpdateSchema.safeParse({ collectionVpa: "xy@okaxis" }).success).toBe(true);
  });

  it("an acknowledgement alone is not an edit", () => {
    expect(orgUpdateSchema.safeParse({ acknowledgeSameVpa: true }).success).toBe(false);
  });
});

describe("PUT /api/org — same payout and collection VPA (QA D4)", () => {
  it("refuses a body carrying both, equal, with 409 SAME_VPA and writes nothing", async () => {
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(put({ payoutVpa: "xy@okaxis", collectionVpa: "xy@okaxis" }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(SAME_VPA_CODE);
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("refuses a body carrying one VPA that equals the stored other", async () => {
    h.orgFindUnique.mockResolvedValue({ payoutVpa: "xy@okaxis", collectionVpa: null });
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(put({ collectionVpa: "XY@OKAXIS" }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe(SAME_VPA_CODE);
    expect(h.orgUpdate).not.toHaveBeenCalled();
  });

  it("saves equal values once acknowledged, and never persists the acknowledgement", async () => {
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(put({ payoutVpa: "xy@okaxis", collectionVpa: "xy@okaxis", acknowledgeSameVpa: true }));
    expect(res.status).toBe(200);
    const data = h.orgUpdate.mock.calls[0][0].data;
    expect(data.payoutVpa).toBe("xy@okaxis");
    expect(data.collectionVpa).toBe("xy@okaxis");
    expect("acknowledgeSameVpa" in data).toBe(false);
  });

  it("an org already holding equal values must confirm on its next save of either VPA", async () => {
    h.orgFindUnique.mockResolvedValue({ payoutVpa: "xy@okaxis", collectionVpa: "xy@okaxis" });
    const { PUT } = await import("@/app/api/org/route");
    expect((await PUT(put({ payoutVpa: "xy@okaxis", collectionVpa: "xy@okaxis" }))).status).toBe(409);
    // Moving one of them away is accepted without any acknowledgement.
    expect((await PUT(put({ payoutVpa: "xy@okaxis", collectionVpa: "yz@okaxis" }))).status).toBe(200);
  });

  it("a save that touches neither VPA is not asked about them", async () => {
    h.orgFindUnique.mockResolvedValue({ payoutVpa: "xy@okaxis", collectionVpa: "xy@okaxis", plan: "PRO" });
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(put({ name: "Intelliforge Hyderabad" }));
    expect(res.status).toBe(200);
  });

  it("clearing one side is never refused", async () => {
    h.orgFindUnique.mockResolvedValue({ payoutVpa: "xy@okaxis", collectionVpa: "xy@okaxis" });
    const { PUT } = await import("@/app/api/org/route");
    expect((await PUT(put({ collectionVpa: "" }))).status).toBe(200);
  });
});

describe("PUT /api/org — a malformed acknowledgement is a 400, not SAME_VPA (review L2)", () => {
  it("a non-boolean acknowledgeSameVpa with no VPA in the body is a plain validation error", async () => {
    const { PUT } = await import("@/app/api/org/route");
    const res = await PUT(put({ name: "Acme", acknowledgeSameVpa: "true" }));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBeUndefined();
  });
});
