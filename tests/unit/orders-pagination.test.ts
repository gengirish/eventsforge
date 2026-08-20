import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/lib/auth";

/**
 * `loadOrders()` paging, against a real Postgres.
 *
 * What is under test is what Postgres does with `skip`/`take` over a non-unique sort key, which a
 * mock cannot reproduce: the failure this file exists to catch is the same row appearing on two
 * pages while another is skipped, and that is a property of the ordering the database chooses,
 * not of the arithmetic. `tests/unit/pagination.test.ts` covers the arithmetic without a DB.
 *
 * No `DATABASE_URL` -> skipped, per the house convention. Run it against a throwaway cluster,
 * never `.env.local`, which points at production.
 */

const DAY = 24 * 60 * 60 * 1000;
const hasDatabase = Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDatabase)("loadOrders paging (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let loadOrders: typeof import("@/components/dashboard/data").loadOrders;
  let orgId: string;
  let eventId: string;
  let session: Session;

  const TAG = `pagelist-${Date.now()}`;
  const TOTAL = 120;
  /**
   * PENDING orders carrying an unverified UPI claim — the awaiting-payment predicate.
   *
   * Every odd index is PENDING and carries a claim, so this is exactly half the table: the
   * queue must page over its own subset rather than over every order, and at a page size of 25
   * it spans three pages so the tie groups straddle two boundaries.
   */
  const AWAITING = 60;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    ({ loadOrders } = await import("@/components/dashboard/data"));

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;

    const event = await prisma.event.create({
      data: {
        orgId,
        title: `${TAG} event`,
        slug: `${TAG}-event`,
        status: "PUBLISHED",
        startsAt: new Date(Date.now() + 30 * DAY),
        endsAt: new Date(Date.now() + 30 * DAY + 3 * 60 * 60 * 1000),
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
      },
      select: { id: true },
    });
    eventId = event.id;

    const base = new Date("2026-07-01T00:00:00.000Z").getTime();
    await prisma.order.createMany({
      data: Array.from({ length: TOTAL }, (_, i) => ({
        orgId,
        eventId,
        reference: `${TAG}-${String(i).padStart(3, "0")}`,
        // Half the orders PAID, half PENDING, so a status filter has a subset to page over.
        status: (i % 2 === 0 ? "PAID" : "PENDING") as "PAID" | "PENDING",
        buyerName: `Buyer ${i}`,
        buyerEmail: `buyer${i}@example.com`,
        subtotalPaise: 40000,
        totalPaise: 40000,
        // **Deliberately coarse: 20 orders share each timestamp.** A distinct `createdAt` per
        // row would give the sort a unique key by accident and the tiebreaker below would never
        // be exercised — which is exactly how this class of bug ships.
        createdAt: new Date(base + Math.floor(i / 20) * 60_000),
        // A claim goes only on PENDING rows — a PAID order with a `paymentClaimedAt` is a
        // verified one and has already left the queue, so seeding that shape would make the
        // fixture disagree with what the predicate means.
        ...(i % 2 === 1
          ? {
              upiUtr: `${TAG.slice(0, 6)}${String(i).padStart(6, "0")}`,
              // Coarse on purpose, exactly like `createdAt` above: the claim timestamps tie in
              // groups so the queue's own sort needs its `id` tiebreaker to stay total.
              paymentClaimedAt: new Date(base + Math.floor(i / 20) * 60_000),
            }
          : {}),
      })),
    });

    session = {
      adminId: "admin-test",
      orgId,
      role: "OWNER",
      email: "owner@example.com",
      clerkUserId: "user_test",
    };
  });

  afterAll(async () => {
    // Delete the ORGANIZATION, never just the orders — CLAUDE.md. Everything cascades from here.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
  });

  /** Walk every page and return the ids in the order they were rendered. */
  async function walk(pageSize: number, opts: Parameters<typeof loadOrders>[1] = {}) {
    const seen: string[] = [];
    const first = await loadOrders(session, { ...opts, page: 1, pageSize });
    const pages = Math.max(1, Math.ceil(first.total / pageSize));
    seen.push(...first.items.map((o) => o.id));
    for (let p = 2; p <= pages; p++) {
      const res = await loadOrders(session, { ...opts, page: p, pageSize });
      expect(res.page).toBe(p);
      expect(res.total).toBe(first.total);
      seen.push(...res.items.map((o) => o.id));
    }
    return { seen, total: first.total, pages };
  }

  it("returns one page at a time with the total across all of them", async () => {
    const res = await loadOrders(session, { page: 1, pageSize: 50 });
    expect(res.items).toHaveLength(50);
    expect(res.total).toBe(TOTAL);
    expect(res.page).toBe(1);
    expect(res.pageSize).toBe(50);
  });

  it("gives the second page different rows, and the last page the remainder", async () => {
    const p1 = await loadOrders(session, { page: 1, pageSize: 50 });
    const p2 = await loadOrders(session, { page: 2, pageSize: 50 });
    const p3 = await loadOrders(session, { page: 3, pageSize: 50 });

    expect(p2.items).toHaveLength(50);
    expect(p3.items).toHaveLength(TOTAL - 100);

    const ids1 = new Set(p1.items.map((o) => o.id));
    expect(p2.items.some((o) => ids1.has(o.id))).toBe(false);
  });

  it("covers every order exactly once across the pages", async () => {
    // **The tiebreaker assertion.** With 20 orders sharing each `createdAt`, an ordering that is
    // not total lets a row land on two pages while another is skipped — and the per-page row
    // counts stay right the whole time, which is why counting rows cannot catch it.
    const { seen, total } = await walk(50);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it("covers every order exactly once at a page size that does not divide the total", async () => {
    // 120 / 35 straddles the tie groups differently, so a partially-stable ordering that
    // happens to survive a 50-row page has another chance to break here.
    const { seen, total } = await walk(35);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  it("returns the same page twice in the same order", async () => {
    const a = await loadOrders(session, { page: 2, pageSize: 50 });
    const b = await loadOrders(session, { page: 2, pageSize: 50 });
    expect(b.items.map((o) => o.id)).toEqual(a.items.map((o) => o.id));
  });

  it("orders newest first across a page boundary", async () => {
    const { seen } = await walk(50);
    const rows = await prisma.order.findMany({
      where: { id: { in: seen } },
      select: { id: true, createdAt: true },
    });
    const at = new Map(rows.map((r) => [r.id, r.createdAt.getTime()]));
    const times = seen.map((id) => at.get(id)!);
    expect([...times]).toEqual([...times].sort((a, b) => b - a));
  });

  it("clamps a page past the end to the last page instead of returning nothing", async () => {
    const res = await loadOrders(session, { page: 999, pageSize: 50 });
    expect(res.page).toBe(3);
    expect(res.items).toHaveLength(TOTAL - 100);
    expect(res.total).toBe(TOTAL);
  });

  it("clamps a page below 1", async () => {
    const res = await loadOrders(session, { page: 0, pageSize: 50 });
    expect(res.page).toBe(1);
    expect(res.items).toHaveLength(50);
  });

  it("reports page 1 of an empty result set rather than page 0", async () => {
    const res = await loadOrders(session, { q: "no-such-buyer-anywhere", page: 4, pageSize: 50 });
    expect(res.total).toBe(0);
    expect(res.items).toHaveLength(0);
    expect(res.page).toBe(1);
  });

  it("pages within a filtered subset, not over the whole table", async () => {
    const paid = await loadOrders(session, { status: "PAID", page: 1, pageSize: 50 });
    expect(paid.total).toBe(TOTAL / 2);
    expect(paid.items.every((o) => o.status === "PAID")).toBe(true);

    const { seen, total } = await walk(50, { status: "PAID" });
    expect(total).toBe(TOTAL / 2);
    expect(new Set(seen).size).toBe(total);
  });

  it("pages the awaiting-payment queue oldest-claim-first across the boundary", async () => {
    const { seen, total } = await walk(25, { awaitingPayment: true });
    expect(total).toBe(AWAITING);
    expect(new Set(seen).size).toBe(total);

    const rows = await prisma.order.findMany({
      where: { id: { in: seen } },
      select: { id: true, paymentClaimedAt: true },
    });
    const at = new Map(rows.map((r) => [r.id, r.paymentClaimedAt!.getTime()]));
    const times = seen.map((id) => at.get(id)!);
    // Oldest claim first — the organizer works the backlog in the order buyers have waited.
    expect([...times]).toEqual([...times].sort((a, b) => a - b));
  });

  it("never leaks another org's orders into a page", async () => {
    const other = await prisma.organization.create({
      data: { name: `${TAG}-other`, slug: `${TAG}-other` },
      select: { id: true },
    });
    try {
      const res = await loadOrders(
        { ...session, orgId: other.id },
        { page: 1, pageSize: 50 }
      );
      expect(res.total).toBe(0);
      expect(res.items).toHaveLength(0);
    } finally {
      await prisma.organization.deleteMany({ where: { id: other.id } });
    }
  });
});
