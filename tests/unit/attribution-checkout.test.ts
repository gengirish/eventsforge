import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Order attribution against a real Postgres — what `createPendingOrder()` writes, what comp
 * invites do not, and what `loadSourceBreakdown()` makes of it (PLAN-ORDER-ATTRIBUTION.md).
 *
 * No `DATABASE_URL` → the whole suite skips, per the house convention. Run it against a
 * throwaway cluster, never `.env.local`:
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/attribution-checkout.test.ts
 *
 * Why this cannot be a mock: the claims are about *rows* — six columns written by one INSERT, a
 * group-by that must merge `Instagram` with `instagram`, and a PENDING order that must stay out
 * of the totals. A mocked client asserts the mock. Orders are made PAID through the real spine
 * (`markOrderPaid`) and never by inserting `Ticket` rows, which would produce admissions the
 * inventory ledger has never heard of.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `attr-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const DAY = 24 * 60 * 60_000;

let prisma: PrismaClient;
let checkout: typeof import("@/lib/checkout");
let invites: typeof import("@/lib/invites");
let report: typeof import("@/lib/attribution-report");
let orgId: string;

let seq = 0;
function uniq(): string {
  seq += 1;
  return `${TAG}-${seq}`;
}

const ALL_NULL = {
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  utmContent: null,
  utmTerm: null,
  referrerHost: null,
};

describe.skipIf(!RAW_DATABASE_URL)("order attribution (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    invites = await import("@/lib/invites");
    report = await import("@/lib/attribution-report");

    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;

    // `plan: "PRO"` stated, though nothing here goes through a plan check — the fixture rule is
    // that a default which later moves must not silently reroute a test.
    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG, plan: "PRO" },
      select: { id: true },
    });
    orgId = org.id;

    // Pay the cold-import cost of the delivery stack here, not inside whichever `it` runs first.
    const eventId = await makeEvent();
    const tierId = await makeTier(eventId, 0);
    await placePaid(eventId, tierId, 1, null);
  }, 120_000);

  afterAll(async () => {
    // The organization, never just the orders: `Hold.orderId` is ON DELETE SET NULL.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // Fixtures — the rail is stated, never inherited from the column default.
  // ───────────────────────────────────────────────────────────────────────────

  async function makeEvent(): Promise<string> {
    const now = Date.now();
    const event = await prisma.event.create({
      data: {
        orgId,
        slug: uniq(),
        title: `Attribution fixture ${uniq()}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(now + 7 * DAY),
        endsAt: new Date(now + 8 * DAY),
        paymentMode: "GATEWAY",
      },
      select: { id: true },
    });
    return event.id;
  }

  async function makeTier(eventId: string, pricePaise: number): Promise<string> {
    const tier = await prisma.ticketType.create({
      data: {
        eventId,
        name: pricePaise === 0 ? "Free" : "Paid",
        pricePaise,
        quantityTotal: 200,
        maxPerOrder: 10,
      },
      select: { id: true },
    });
    return tier.id;
  }

  async function place(
    eventId: string,
    tierId: string,
    quantity: number,
    attribution: unknown
  ) {
    const result = await checkout.createPendingOrder({
      eventId,
      buyer: { name: "Asha Rao", email: `${uniq()}@example.test` },
      items: [{ ticketTypeId: tierId, quantity }],
      // Cast through unknown on purpose: the malformed cases below are exactly what a
      // hand-rolled request could carry past the type system.
      attribution: attribution as never,
    });
    if (!result.ok) throw new Error(`createPendingOrder refused: ${result.reason} ${result.message}`);
    return result;
  }

  /** A PAID order through the real spine: ₹0 → `FREE`, otherwise the organizer-marked path. */
  async function placePaid(eventId: string, tierId: string, quantity: number, attribution: unknown) {
    const placed = await place(eventId, tierId, quantity, attribution);
    const paid =
      placed.order.money.totalPaise === 0
        ? await checkout.markOrderPaid({ orderId: placed.order.id, reason: "FREE" })
        : await checkout.markOrderPaidManually(placed.order.id, { note: "attribution test" });
    if (!paid.ok) throw new Error(`markOrderPaid refused: ${paid.reason}`);
    return placed;
  }

  async function columnsOf(orderId: string) {
    return prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        utmSource: true,
        utmMedium: true,
        utmCampaign: true,
        utmContent: true,
        utmTerm: true,
        referrerHost: true,
      },
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // What the hold writes
  // ───────────────────────────────────────────────────────────────────────────

  describe("createPendingOrder()", () => {
    it("writes all six columns exactly, keeping case", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);

      const placed = await place(eventId, tierId, 1, {
        utmSource: "Instagram",
        utmMedium: "social",
        utmCampaign: "Launch-2026",
        utmContent: "IMG-07",
        utmTerm: "chess club",
        referrerHost: "l.instagram.com",
      });

      expect(await columnsOf(placed.order.id)).toEqual({
        utmSource: "Instagram",
        utmMedium: "social",
        utmCampaign: "Launch-2026",
        utmContent: "IMG-07",
        utmTerm: "chess club",
        referrerHost: "l.instagram.com",
      });
    });

    it("keeps attribution on an order that is never paid (D9)", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      const placed = await place(eventId, tierId, 1, { utmSource: "whatsapp", utmContent: "group-3" });

      const row = await prisma.order.findUniqueOrThrow({
        where: { id: placed.order.id },
        select: { status: true, utmSource: true, utmContent: true },
      });
      expect(row.status).toBe("PENDING");
      expect(row.utmSource).toBe("whatsapp");
      expect(row.utmContent).toBe("group-3");
    });

    it("re-normalises at the write: padding and over-long values never reach the columns", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      const placed = await place(eventId, tierId, 1, {
        utmSource: "  instagram  ",
        utmContent: "z".repeat(150),
      });

      const row = await columnsOf(placed.order.id);
      expect(row.utmSource).toBe("instagram");
      expect(row.utmContent).toBe("z".repeat(100));
    });

    it("a malformed attribution STILL creates the order, with NULL columns (D2)", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);

      const placed = await place(eventId, tierId, 1, {
        utmSource: 42,
        utmContent: "x".repeat(5000),
      });

      // The order exists and holds its seat — a mangled link never costs anyone a ticket.
      const row = await prisma.order.findUniqueOrThrow({
        where: { id: placed.order.id },
        select: { status: true },
      });
      expect(row.status).toBe("PENDING");
      expect(await columnsOf(placed.order.id)).toEqual(ALL_NULL);
      const tier = await prisma.ticketType.findUniqueOrThrow({
        where: { id: tierId },
        select: { quantityHeld: true },
      });
      expect(tier.quantityHeld).toBe(1);
    });

    it("every non-object attribution still creates the order", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      for (const bad of [42, "x", "x".repeat(10_000), [], ["a"], true]) {
        const placed = await place(eventId, tierId, 1, bad);
        expect(await columnsOf(placed.order.id)).toEqual(ALL_NULL);
      }
    });

    it("no attribution leaves all six NULL", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);

      for (const none of [undefined, null]) {
        const placed = await place(eventId, tierId, 1, none);
        expect(await columnsOf(placed.order.id)).toEqual(ALL_NULL);
      }
    });

    it("attribution changes nothing about the money", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 50_000);
      const plain = await place(eventId, tierId, 2, null);
      const tagged = await place(eventId, tierId, 2, { utmSource: "instagram", utmContent: "IMG-07" });
      expect(tagged.order.money).toEqual(plain.order.money);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // D8 — only public checkout writes it
  // ───────────────────────────────────────────────────────────────────────────

  describe("comp invites", () => {
    it("leave all six NULL — never a made-up source (D8)", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);

      const res = await invites.inviteAttendee({
        eventId,
        orgId,
        ticketTypeId: tierId,
        name: "Crew Member",
        email: `${uniq()}@example.test`,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(await columnsOf(res.orderId)).toEqual(ALL_NULL);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The breakdown
  // ───────────────────────────────────────────────────────────────────────────

  describe("loadSourceBreakdown()", () => {
    it("groups case-insensitively, puts untagged last, excludes PENDING, and totals are the sum of rows", async () => {
      const eventId = await makeEvent();
      const freeTier = await makeTier(eventId, 0);
      const paidTier = await makeTier(eventId, 50_000);

      // One group: Instagram / instagram, same content code.
      await placePaid(eventId, freeTier, 2, { utmSource: "Instagram", utmContent: "IMG-07" });
      await placePaid(eventId, freeTier, 1, { utmSource: "instagram", utmContent: "img-07" });
      const paid = await placePaid(eventId, paidTier, 1, { utmSource: "instagram", utmContent: "IMG-07" });
      // Part of that money came back. The report must show what is still collected.
      const refunded = 10_000;
      await prisma.order.update({
        where: { id: paid.order.id },
        data: { status: "PARTIALLY_REFUNDED", refundedPaise: refunded },
      });

      // A second content code, the same source.
      await placePaid(eventId, freeTier, 1, { utmSource: "instagram", utmContent: "IMG-09" });
      // A source with no content code.
      await placePaid(eventId, freeTier, 1, { utmSource: "newsletter" });
      // Untagged: all NULL.
      await placePaid(eventId, freeTier, 1, null);
      // PENDING — held but never paid. Must not be counted.
      await place(eventId, freeTier, 3, { utmSource: "facebook", utmContent: "ghost" });

      const { rows, totals } = await report.loadSourceBreakdown(orgId, eventId);

      const key = (r: { source: string | null; content: string | null }) =>
        `${r.source?.toLowerCase() ?? "∅"}/${r.content?.toLowerCase() ?? "∅"}`;

      // Case-insensitive grouping: exactly one instagram/img-07 row.
      expect(rows.filter((r) => key(r) === "instagram/img-07")).toHaveLength(1);
      expect(rows.map(key).sort()).toEqual(
        ["instagram/img-07", "instagram/img-09", "newsletter/∅", "∅/∅"].sort()
      );

      const img07 = rows.find((r) => key(r) === "instagram/img-07")!;
      expect(img07.orders).toBe(3);
      expect(img07.tickets).toBe(4);
      expect(img07.collectedPaise).toBe(paid.order.money.totalPaise - refunded);

      const img09 = rows.find((r) => key(r) === "instagram/img-09")!;
      expect(img09).toMatchObject({ orders: 1, tickets: 1, collectedPaise: 0 });

      const newsletter = rows.find((r) => key(r) === "newsletter/∅")!;
      expect(newsletter).toMatchObject({ orders: 1, tickets: 1, collectedPaise: 0 });

      // Untagged is last, and is the row with neither source nor content.
      const last = rows[rows.length - 1];
      expect(last.source).toBeNull();
      expect(last.content).toBeNull();
      expect(last).toMatchObject({ orders: 1, tickets: 1, collectedPaise: 0 });
      expect(rows.filter((r) => r.source === null && r.content === null)).toHaveLength(1);

      // The PENDING facebook order is nowhere.
      expect(JSON.stringify(rows).toLowerCase()).not.toContain("facebook");
      expect(JSON.stringify(rows).toLowerCase()).not.toContain("ghost");

      // Totals are the sum of the rows, not a separate query that could disagree.
      const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((n, r) => n + f(r), 0);
      expect(totals).toEqual({
        orders: sum((r) => r.orders),
        tickets: sum((r) => r.tickets),
        collectedPaise: sum((r) => r.collectedPaise),
      });
      expect(totals.orders).toBe(6);
      expect(totals.tickets).toBe(7);
    });

    it("is scoped to the event and to the organization", async () => {
      const eventId = await makeEvent();
      const otherEventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      const otherTierId = await makeTier(otherEventId, 0);

      await placePaid(eventId, tierId, 1, { utmSource: "instagram", utmContent: "mine" });
      await placePaid(otherEventId, otherTierId, 1, { utmSource: "instagram", utmContent: "theirs" });

      const mine = await report.loadSourceBreakdown(orgId, eventId);
      expect(mine.totals.orders).toBe(1);
      expect(JSON.stringify(mine.rows)).not.toContain("theirs");

      // A different org id sees nothing of this event, even with the right event id.
      const foreign = await report.loadSourceBreakdown("not-this-org", eventId);
      expect(foreign.rows).toEqual([]);
      expect(foreign.totals).toEqual({ orders: 0, tickets: 0, collectedPaise: 0 });
    });

    it("a lone UTF-16 surrogate never fails the hold (D2)", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      const placed = await place(eventId, tierId, 1, {
        utmSource: "insta\ud800gram",
        utmContent: "\udfff",
      });
      const cols = await columnsOf(placed.order.id);
      expect(cols.utmSource).toBe("insta gram");
      expect(cols.utmContent).toBeNull();
    });

    it("an event with no paid orders has no rows and zero totals", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      await place(eventId, tierId, 1, { utmSource: "instagram" });

      const { rows, totals } = await report.loadSourceBreakdown(orgId, eventId);
      expect(rows).toEqual([]);
      expect(totals).toEqual({ orders: 0, tickets: 0, collectedPaise: 0 });
    });
  });

  describe("the card's drill-down filter (loadOrders ?source=&content=&paid=1)", () => {
    it("lists exactly the orders a card row counts", async () => {
      const { loadOrders } = await import("@/components/dashboard/data");
      const { ATTRIBUTION_FILTER_NONE } = await import("@/lib/attribution");
      const admin = await prisma.admin.create({
        data: { orgId, clerkUserId: `clerk-${uniq()}`, email: `${uniq()}@example.test`, role: "OWNER" },
        select: { id: true, clerkUserId: true, email: true },
      });
      const session = { adminId: admin.id, orgId, role: "OWNER" as const, email: admin.email, clerkUserId: admin.clerkUserId };

      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, 0);
      const withCode = await placePaid(eventId, tierId, 1, { utmSource: "Instagram", utmContent: "IMG_07" });
      const noCode = await placePaid(eventId, tierId, 1, { utmSource: "instagram" });
      const wildcardBait = await placePaid(eventId, tierId, 1, { utmSource: "instagram", utmContent: "IMGx07" });
      const pending = await place(eventId, tierId, 1, { utmSource: "instagram", utmContent: "IMG_07" });

      const ids = async (source: string, content: string, paidOnly: boolean) =>
        (await loadOrders(session, { eventId, source, content, paidOnly, pageSize: 50 })).items
          .map((o) => o.id)
          .sort();

      // `_` is literal, not an ILIKE wildcard: IMGx07 is not an IMG_07 order.
      expect(await ids("instagram", "img_07", true)).toEqual([withCode.order.id]);
      // The empty side is a real filter: "instagram, no image code" is one order, not three.
      expect(await ids("INSTAGRAM", ATTRIBUTION_FILTER_NONE, true)).toEqual([noCode.order.id]);
      // paid=1 drops the PENDING order the card never counted; without it, it is listed.
      expect(await ids("instagram", "IMG_07", false)).toEqual(
        [withCode.order.id, pending.order.id].sort()
      );
      // And the card's own count for each row agrees with its link.
      const { rows } = await report.loadSourceBreakdown(orgId, eventId);
      const count = (content: string | null) =>
        rows.find((r) => r.source?.toLowerCase() === "instagram" && (r.content?.toLowerCase() ?? null) === content)?.orders;
      expect(count("img_07")).toBe(1);
      expect(count(null)).toBe(1);
      expect(count("imgx07")).toBe(1);
      void wildcardBait;
    }, 60_000);
  });

});
