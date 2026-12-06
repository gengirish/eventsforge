import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, expect, it } from "vitest";

/**
 * `checkInTicket()` — the door latch (`src/lib/checkin.ts`). DB-gated: the property under test is
 * which row a conditional UPDATE claims, which a mocked client can only assert about itself.
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/checkin.test.ts
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `ci-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let lib: typeof import("@/lib/checkin");
let tickets: typeof import("@/lib/tickets");
let orgId: string;
let otherOrgId: string;
let adminId: string;
let eventId: string;
let otherEventId: string;
let orderId: string;
let tierId: string;

let seq = 0;
const uniq = () => `${TAG}-${++seq}`;

describe.skipIf(!RAW_DATABASE_URL)("checkInTicket (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    process.env.TICKET_SIGNING_SECRET = "checkin-test-secret-0123456789abcdef";
    ({ prisma } = await import("@/lib/prisma"));
    lib = await import("@/lib/checkin");
    tickets = await import("@/lib/tickets");

    const org = await prisma.organization.create({ data: { name: TAG, slug: TAG } });
    orgId = org.id;
    const other = await prisma.organization.create({
      data: { name: `${TAG}-o`, slug: `${TAG}-o` },
    });
    otherOrgId = other.id;
    const admin = await prisma.admin.create({
      data: { orgId, clerkUserId: uniq(), email: `${uniq()}@example.test`, name: "Asha Admin" },
    });
    adminId = admin.id;

    eventId = await makeEvent(orgId);
    otherEventId = await makeEvent(otherOrgId);
    tierId = (
      await prisma.ticketType.create({
        data: { eventId, name: "General", quantityTotal: 100 },
      })
    ).id;
    orderId = (
      await prisma.order.create({
        data: {
          orgId,
          eventId,
          reference: uniq(),
          buyerName: "Buyer",
          buyerEmail: "buyer@example.test",
          subtotalPaise: 0,
          totalPaise: 0,
        },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    // Delete the organizations, never just the rows under them (CLAUDE.md "Testing").
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    if (otherOrgId) await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    await prisma?.$disconnect();
  }, 60_000);

  async function makeEvent(org: string): Promise<string> {
    const e = await prisma.event.create({
      data: {
        orgId: org,
        slug: uniq(),
        title: "Checkin fixture",
        status: "PUBLISHED",
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: new Date(Date.now() + 2 * 86_400_000),
        paymentMode: "UPI_VPA",
      },
      select: { id: true },
    });
    return e.id;
  }

  async function makeTicket(status: "ISSUED" | "REFUNDED" | "VOIDED" = "ISSUED") {
    const n = uniq();
    return prisma.ticket.create({
      data: {
        orgId,
        eventId,
        orderId,
        ticketTypeId: tierId,
        token: `tok-${n}`,
        code: `CODE-${n}`,
        attendeeName: "Guest Name",
        status,
      },
    });
  }

  const pin = (label: string) => ({ kind: "pin" as const, label });
  const admin = () => ({ kind: "admin" as const, adminId, name: "Asha Admin" });

  it("checks in by code and records the admin", async () => {
    const t = await makeTicket();
    const r = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      code: t.code,
      identity: admin(),
    });
    expect(r).toMatchObject({ ok: true, ticketId: t.id, name: "Guest Name", tierName: "General" });
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkedInAt).not.toBeNull();
    expect(row.checkedInById).toBe(adminId);
    expect(row.checkInSource).toBe("admin");
  });

  it("checks in by a valid QR and records the pin label", async () => {
    const t = await makeTicket();
    const qr = tickets.signTicketQr(t.id)!;
    const r = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      qr,
      identity: pin("Gate 2"),
    });
    expect(r.ok).toBe(true);
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkInSource).toBe("pin:Gate 2");
    expect(row.checkedInById).toBeNull();
  });

  it("a duplicate returns the ORIGINAL timestamp and the admin's name", async () => {
    const t = await makeTicket();
    const first = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      code: t.code,
      identity: admin(),
    });
    const second = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      code: t.code,
      identity: pin("Gate 9"),
      now: new Date(Date.now() + 60_000),
    });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: "ALREADY_CHECKED_IN", by: "Asha Admin" });
    if (first.ok && !second.ok && second.reason === "ALREADY_CHECKED_IN") {
      expect(second.alreadyCheckedInAt?.getTime()).toBe(first.checkedInAt.getTime());
    }
  });

  it("a duplicate attributes a pin check-in to its label", async () => {
    const t = await makeTicket();
    await lib.checkInTicket({ eventId, urlTicketId: t.id, code: t.code, identity: pin("North") });
    const second = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      code: t.code,
      identity: admin(),
    });
    expect(second).toMatchObject({ ok: false, reason: "ALREADY_CHECKED_IN", by: "North" });
  });

  it("an unknown code is BAD_SIGNATURE", async () => {
    const r = await lib.checkInTicket({
      eventId,
      urlTicketId: "whatever",
      code: "NOPE-000",
      identity: pin("x"),
    });
    expect(r).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("a forged QR is BAD_SIGNATURE and checks nothing in", async () => {
    const t = await makeTicket();
    const qr = tickets.signTicketQr(t.id)!;
    const forged = qr.slice(0, -2) + (qr.endsWith("AA") ? "BB" : "AA");
    const r = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      qr: forged,
      identity: pin("x"),
    });
    expect(r).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkedInAt).toBeNull();
  });

  it("a genuine QR under a different URL id is BAD_SIGNATURE", async () => {
    const a = await makeTicket();
    const b = await makeTicket();
    const r = await lib.checkInTicket({
      eventId,
      urlTicketId: b.id,
      qr: tickets.signTicketQr(a.id)!,
      identity: pin("x"),
    });
    expect(r).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
    const rows = await prisma.ticket.findMany({ where: { id: { in: [a.id, b.id] } } });
    expect(rows.every((x) => x.checkedInAt === null)).toBe(true);
  });

  it("a ticket for another event is WRONG_EVENT (QR path)", async () => {
    const t = await makeTicket();
    const r = await lib.checkInTicket({
      eventId: otherEventId,
      urlTicketId: t.id,
      qr: tickets.signTicketQr(t.id)!,
      identity: pin("x"),
    });
    expect(r).toMatchObject({ ok: false, reason: "WRONG_EVENT" });
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkedInAt).toBeNull();
  });

  it("a code from another event is not found (code path is event-scoped)", async () => {
    const t = await makeTicket();
    const r = await lib.checkInTicket({
      eventId: otherEventId,
      urlTicketId: t.id,
      code: t.code,
      identity: pin("x"),
    });
    expect(r).toMatchObject({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it.each(["REFUNDED", "VOIDED"] as const)("a %s ticket is refused as REFUNDED", async (status) => {
    const t = await makeTicket(status);
    const r = await lib.checkInTicket({
      eventId,
      urlTicketId: t.id,
      code: t.code,
      identity: pin("x"),
    });
    expect(r).toMatchObject({ ok: false, reason: "REFUNDED" });
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkedInAt).toBeNull();
  });
});
