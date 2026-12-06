import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/lib/auth";

/** `loadOrders({ refundOutstanding })` against real Postgres. No `DATABASE_URL` -> skipped. */
const hasDatabase = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDatabase)("loadOrders refund=outstanding (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let loadOrders: typeof import("@/components/dashboard/data").loadOrders;
  const orgIds: string[] = [];
  let session: Session;
  const TAG = `refundfilter-${Date.now()}`;

  async function mkOrg(k: string) {
    const o = await prisma.organization.create({
      data: { name: `${TAG}-${k}`, slug: `${TAG}-${k}`, plan: "PRO" },
      select: { id: true },
    });
    orgIds.push(o.id);
    const e = await prisma.event.create({
      data: {
        orgId: o.id,
        title: k,
        slug: `${TAG}-${k}`,
        status: "CANCELLED",
        paymentMode: "UPI_VPA",
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: new Date(Date.now() + 90_000_000),
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
      },
      select: { id: true },
    });
    return { orgId: o.id, eventId: e.id };
  }

  async function mk(
    t: { orgId: string; eventId: string },
    n: string,
    status: "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | "PENDING",
    total: number,
    refunded: number
  ) {
    await prisma.order.create({
      data: {
        orgId: t.orgId,
        eventId: t.eventId,
        reference: `${TAG}-${n}`,
        status,
        buyerName: "B",
        buyerEmail: "b@example.com",
        subtotalPaise: total,
        totalPaise: total,
        refundedPaise: refunded,
      },
    });
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    ({ loadOrders } = await import("@/components/dashboard/data"));
    const a = await mkOrg("a");
    const b = await mkOrg("b");
    await mk(a, "paid", "PAID", 1000, 0);
    await mk(a, "part", "PARTIALLY_REFUNDED", 2000, 500);
    await mk(a, "full", "REFUNDED", 3000, 3000);
    await mk(a, "pend", "PENDING", 4000, 0);
    await mk(b, "other", "PAID", 5000, 0);
    session = {
      adminId: "admin-test",
      orgId: a.orgId,
      role: "OWNER",
      email: "owner@example.com",
      clerkUserId: "user_test",
    };
  });

  afterAll(async () => {
    if (orgIds.length) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
  });

  it("returns exactly the paid / partially refunded orders still owing money", async () => {
    const res = await loadOrders(session, { refundOutstanding: true });
    expect(res.items.map((o) => o.reference).sort()).toEqual([`${TAG}-paid`, `${TAG}-part`]);
    expect(res.total).toBe(2);
  });

  /*
   * The refund predicate carries its own status set, and it must INTERSECT a status filter the
   * organizer picked rather than replace it. A spread would let `status: { in: [...] }` overwrite
   * `status: "PENDING"`, and `?status=PENDING&refund=outstanding` would list paid orders under a
   * "Pending" chip.
   */
  it("intersects with a status filter instead of replacing it", async () => {
    const pending = await loadOrders(session, { status: "PENDING", refundOutstanding: true });
    expect(pending.total).toBe(0);
    const paid = await loadOrders(session, { status: "PAID", refundOutstanding: true });
    expect(paid.items.map((o) => o.reference)).toEqual([`${TAG}-paid`]);
  });

  it("without the flag nothing is narrowed", async () => {
    const res = await loadOrders(session, { refundOutstanding: false });
    expect(res.total).toBe(4);
  });
});
