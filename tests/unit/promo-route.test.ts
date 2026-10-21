import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * `PATCH /api/events/[id]/promos` — the merged-state check.
 *
 * The schema only sees the body. A PATCH that names neither `type` nor a value, or names one of
 * them, is judged against the row as it will be *after* the merge, and only the route can do that.
 * The case that matters: a stored code ends up FLAT_PER_TICKET with `valuePaise` 0, which
 * `PromoCode_flat_per_ticket_value` refuses — so without the route check it surfaces as a 500
 * from Postgres rather than a 400 the organizer can read.
 *
 * Only `requireRole` is replaced (Playwright's bypass needs a running server); `withApiErrors`,
 * the schemas and Prisma are the real ones, against a real Postgres. No `DATABASE_URL` → skipped.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `promo-route-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const session = vi.hoisted(() => ({ orgId: "" }));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async () => ({
      adminId: "admin_fixture",
      orgId: session.orgId,
      role: "OWNER",
      email: "owner@example.com",
      clerkUserId: "user_fixture",
    }),
  };
});

let prisma: PrismaClient;
let route: typeof import("@/app/api/events/[id]/promos/route");
let orgId: string;
let eventId: string;

async function patch(body: unknown) {
  const req = new Request(`http://localhost/api/events/${eventId}/promos`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  // The handler reads only `req.json()`; a plain Request is enough.
  const res = await route.PATCH(req as never, { params: Promise.resolve({ id: eventId }) });
  return { status: res.status, body: (await res.json()) as { success: boolean; error?: string } };
}

describe.skipIf(!RAW_DATABASE_URL)("PATCH /api/events/[id]/promos (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    ({ prisma } = await import("@/lib/prisma"));
    route = await import("@/app/api/events/[id]/promos/route");

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
    session.orgId = orgId;
    const event = await prisma.event.create({
      data: {
        orgId,
        slug: `${TAG}-event`,
        title: "Promo route fixture",
        paymentMode: "GATEWAY",
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
      },
      select: { id: true },
    });
    eventId = event.id;
  }, 120_000);

  afterAll(async () => {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  async function stored(code: string, type: "FLAT" | "FLAT_PER_TICKET", valuePaise: number) {
    return prisma.promoCode.create({
      data: { orgId, eventId, code, type, valuePaise },
      select: { id: true },
    });
  }

  it("switching a stored FLAT 0 code to FLAT_PER_TICKET is a 400, not a 500, and changes nothing", async () => {
    const promo = await stored("ZEROFLAT", "FLAT", 0);
    const res = await patch({ id: promo.id, type: "FLAT_PER_TICKET" });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBeTruthy();

    const row = await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } });
    expect(row.type).toBe("FLAT");
    expect(row.valuePaise).toBe(0);
  });

  it("zeroing a stored per-ticket amount (no type in the body) is a 400 naming the rule", async () => {
    const promo = await stored("PERHEAD", "FLAT_PER_TICKET", 10_000);
    const res = await patch({ id: promo.id, valuePaise: 0 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("A per-ticket discount must be at least 1 paise");

    const row = await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } });
    expect(row.valuePaise).toBe(10_000);
  });

  it("switching a FLAT 0 code to FLAT_PER_TICKET with a real amount succeeds", async () => {
    const promo = await stored("ZEROFIX", "FLAT", 0);
    const res = await patch({ id: promo.id, type: "FLAT_PER_TICKET", valuePaise: 5_000 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const row = await prisma.promoCode.findUniqueOrThrow({ where: { id: promo.id } });
    expect(row.type).toBe("FLAT_PER_TICKET");
    expect(row.valuePaise).toBe(5_000);
    expect(row.valueBps).toBeNull();
  });
});
