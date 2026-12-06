import { NextRequest } from "next/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { isEventListed } from "@/components/public/ticket-data";

/** D6: unpublishing an event with ISSUED tickets needs an acknowledgement. */
const h = vi.hoisted(() => ({ org: { orgId: "" } }));

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return {
    ...actual,
    requireRole: async () => ({
      adminId: "a1",
      orgId: h.org.orgId,
      role: "OWNER",
      email: "o@x.test",
      clerkUserId: "u1",
    }),
  };
});

describe("isEventListed", () => {
  it.each([
    ["PUBLISHED", true],
    ["COMPLETED", true],
    ["DRAFT", false],
    ["CANCELLED", false],
  ])("%s -> %s", (s, v) => expect(isEventListed(s)).toBe(v));
});

const req = (body: unknown) =>
  new NextRequest("http://localhost/api/x", {
    method: "PATCH",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

describe.skipIf(!process.env.DATABASE_URL)("PATCH /api/events/[id] unpublish guard", () => {
  const db = new PrismaClient();
  const stamp = `d6${Date.now()}`;
  const orgIds: string[] = [];
  let n = 0;

  async function seedOrg() {
    const org = await db.organization.create({
      data: { name: stamp, slug: `${stamp}-${++n}`, plan: "PRO", collectionVpa: "org@okhdfcbank" },
    });
    orgIds.push(org.id);
    return org.id;
  }
  async function seedEvent(orgId: string, status: "PUBLISHED" | "DRAFT" | "COMPLETED") {
    const ev = await db.event.create({
      data: {
        orgId,
        title: "E",
        slug: `${stamp}-e${++n}`,
        status,
        paymentMode: "UPI_VPA",
        startsAt: new Date("2030-01-01T04:30:00Z"),
        endsAt: new Date("2030-01-01T12:30:00Z"),
        timezone: "Asia/Kolkata",
        publishedAt: status === "DRAFT" ? null : new Date(),
      },
    });
    const tier = await db.ticketType.create({
      data: { eventId: ev.id, name: "T", pricePaise: 0, quantityTotal: 10 },
    });
    return { ev, tier };
  }
  async function seedTicket(
    orgId: string,
    eventId: string,
    ticketTypeId: string,
    status: "ISSUED" | "VOIDED" | "REFUNDED"
  ) {
    const i = ++n;
    const order = await db.order.create({
      data: {
        orgId,
        eventId,
        reference: `${stamp}-O${i}`,
        status: "PAID",
        buyerName: "B",
        buyerEmail: `b${i}@x.test`,
        subtotalPaise: 0,
        totalPaise: 0,
        paymentModeSnapshot: "UPI_VPA",
      },
    });
    await db.ticket.create({
      data: {
        orgId,
        eventId,
        orderId: order.id,
        ticketTypeId,
        code: `${stamp}-T${i}`,
        token: `${stamp}${i}`.padEnd(40, "x"),
        attendeeName: "A",
        attendeeEmail: `a${i}@x.test`,
        status,
      },
    });
  }

  afterAll(async () => {
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await db.$disconnect();
  });

  async function patch(orgId: string, id: string, body: unknown) {
    h.org.orgId = orgId;
    const { PATCH } = await import("@/app/api/events/[id]/route");
    return PATCH(req(body), ctx(id));
  }
  const statusOf = async (id: string) =>
    (await db.event.findUniqueOrThrow({ where: { id } })).status;

  it("refuses PUBLISHED -> DRAFT with an ISSUED ticket", async () => {
    const org = await seedOrg();
    const { ev, tier } = await seedEvent(org, "PUBLISHED");
    await seedTicket(org, ev.id, tier.id, "ISSUED");
    const res = await patch(org, ev.id, { status: "DRAFT" });
    expect(res.status).toBe(409);
    const j = await res.json();
    expect(j.code).toBe("UNPUBLISH_HAS_TICKETS");
    expect(j.error).toMatch(/1 person holds a ticket/);
    expect(j.error).not.toContain(ev.id);
    expect(await statusOf(ev.id)).toBe("PUBLISHED");
  });

  it("accepts it with acknowledgeIssuedTickets, and does not persist the key", async () => {
    const org = await seedOrg();
    const { ev, tier } = await seedEvent(org, "PUBLISHED");
    await seedTicket(org, ev.id, tier.id, "ISSUED");
    const res = await patch(org, ev.id, { status: "DRAFT", acknowledgeIssuedTickets: true });
    expect(res.status).toBe(200);
    expect(await statusOf(ev.id)).toBe("DRAFT");
    const row = await db.event.findUniqueOrThrow({ where: { id: ev.id } });
    expect(row).not.toHaveProperty("acknowledgeIssuedTickets");
  });

  it("an acknowledgement alone is 'Nothing to update'", async () => {
    const org = await seedOrg();
    const { ev } = await seedEvent(org, "PUBLISHED");
    const res = await patch(org, ev.id, { acknowledgeIssuedTickets: true });
    expect(res.status).toBe(400);
  });

  it("accepts with no tickets, without an acknowledgement", async () => {
    const org = await seedOrg();
    const { ev } = await seedEvent(org, "PUBLISHED");
    expect((await patch(org, ev.id, { status: "DRAFT" })).status).toBe(200);
    expect(await statusOf(ev.id)).toBe("DRAFT");
  });

  it("accepts when only non-ISSUED tickets exist", async () => {
    const org = await seedOrg();
    const { ev, tier } = await seedEvent(org, "PUBLISHED");
    await seedTicket(org, ev.id, tier.id, "VOIDED");
    await seedTicket(org, ev.id, tier.id, "REFUNDED");
    expect((await patch(org, ev.id, { status: "DRAFT" })).status).toBe(200);
  });

  it("does not count another organization's tickets", async () => {
    const a = await seedOrg();
    const b = await seedOrg();
    const { ev } = await seedEvent(a, "PUBLISHED");
    const other = await seedEvent(b, "PUBLISHED");
    await seedTicket(b, other.ev.id, other.tier.id, "ISSUED");
    expect((await patch(a, ev.id, { status: "DRAFT" })).status).toBe(200);
  });

  /*
   * COMPLETED is also publicly listed, so COMPLETED -> DRAFT removes /e/[slug] just the same.
   * Without this, PUBLISHED -> COMPLETED (unguarded, page stays) then -> DRAFT walked past it.
   */
  it("refuses COMPLETED -> DRAFT with an ISSUED ticket, and closes the two-step bypass", async () => {
    const org = await seedOrg();
    const c = await seedEvent(org, "COMPLETED");
    await seedTicket(org, c.ev.id, c.tier.id, "ISSUED");
    const res = await patch(org, c.ev.id, { status: "DRAFT" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("UNPUBLISH_HAS_TICKETS");
    expect(await statusOf(c.ev.id)).toBe("COMPLETED");

    const p = await seedEvent(org, "PUBLISHED");
    await seedTicket(org, p.ev.id, p.tier.id, "ISSUED");
    expect((await patch(org, p.ev.id, { status: "COMPLETED" })).status).toBe(200);
    expect((await patch(org, p.ev.id, { status: "DRAFT" })).status).toBe(409);
    expect(await statusOf(p.ev.id)).toBe("COMPLETED");
  });

  it("leaves PUBLISHED -> CANCELLED and DRAFT -> PUBLISHED alone", async () => {
    const org = await seedOrg();
    const { ev, tier } = await seedEvent(org, "PUBLISHED");
    await seedTicket(org, ev.id, tier.id, "ISSUED");
    expect((await patch(org, ev.id, { status: "CANCELLED" })).status).toBe(200);
    expect(await statusOf(ev.id)).toBe("CANCELLED");

    const d = await seedEvent(org, "DRAFT");
    await seedTicket(org, d.ev.id, d.tier.id, "ISSUED");
    expect((await patch(org, d.ev.id, { status: "PUBLISHED" })).status).toBe(200);
    expect(await statusOf(d.ev.id)).toBe("PUBLISHED");
  });
});
