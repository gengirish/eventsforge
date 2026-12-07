import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, expect, it } from "vitest";

/**
 * The door latch under real concurrency. Many scanners hit one ticket in the same instant; the
 * conditional UPDATE in `checkInTicket()` must let exactly one win, and every loser must report
 * the winner's exact timestamp and attribution. Only Postgres can prove this.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `cic-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let lib: typeof import("@/lib/checkin");
let tickets: typeof import("@/lib/tickets");
let orgId: string;
let eventId: string;
let orderId: string;
let tierId: string;
let seq = 0;
const uniq = () => `${TAG}-${++seq}`;

describe.skipIf(!RAW_DATABASE_URL)("check-in latch under concurrency (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    process.env.TICKET_SIGNING_SECRET = "checkin-test-secret-0123456789abcdef";
    ({ prisma } = await import("@/lib/prisma"));
    lib = await import("@/lib/checkin");
    tickets = await import("@/lib/tickets");

    orgId = (await prisma.organization.create({ data: { name: TAG, slug: TAG } })).id;
    eventId = (
      await prisma.event.create({
        data: {
          orgId,
          slug: uniq(),
          title: "Concurrency fixture",
          status: "PUBLISHED",
          startsAt: new Date(Date.now() + 86_400_000),
          endsAt: new Date(Date.now() + 2 * 86_400_000),
          paymentMode: "UPI_VPA",
        },
      })
    ).id;
    tierId = (
      await prisma.ticketType.create({ data: { eventId, name: "General", quantityTotal: 10 } })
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
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  async function makeTicket() {
    const n = uniq();
    return prisma.ticket.create({
      data: {
        orgId,
        eventId,
        orderId,
        ticketTypeId: tierId,
        token: `tok-${n}`,
        code: `CODE-${n}`,
        attendeeName: "Racer",
      },
    });
  }

  it("12 mixed code/QR scans: exactly one wins, losers carry the winner's data", async () => {
    const t = await makeTicket();
    const qr = tickets.signTicketQr(t.id)!;
    const N = 12;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        lib.checkInTicket({
          eventId,
          urlTicketId: t.id,
          ...(i % 2 === 0 ? { qr } : { code: t.code }),
          identity: { kind: "pin", label: "Gate" },
          // Distinct `now` per caller: if a loser's timestamp ever leaked, it would differ.
          now: new Date(Date.now() + i * 1000),
        })
      )
    );

    const winners = results.filter((r) => r.ok);
    const losers = results.filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(N - 1);

    const win = winners[0];
    if (!win.ok) throw new Error("unreachable");
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkedInAt?.getTime()).toBe(win.checkedInAt.getTime());

    for (const l of losers) {
      expect(l).toMatchObject({ ok: false, reason: "ALREADY_CHECKED_IN", by: "Gate" });
      if (!l.ok && l.reason === "ALREADY_CHECKED_IN") {
        expect(l.alreadyCheckedInAt?.getTime()).toBe(win.checkedInAt.getTime());
      }
    }
  }, 60_000);

  it("distinct pin labels: every loser's `by` names the single winner", async () => {
    const t = await makeTicket();
    const labels = Array.from({ length: 10 }, (_, i) => `Scanner-${i}`);
    const results = await Promise.all(
      labels.map((label, i) =>
        lib.checkInTicket({
          eventId,
          urlTicketId: t.id,
          code: t.code,
          identity: { kind: "pin", label },
          now: new Date(Date.now() + i * 1000),
        })
      )
    );

    const winnerIdx = results.findIndex((r) => r.ok);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const row = await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } });
    expect(row.checkInSource).toBe(`pin:${labels[winnerIdx]}`);

    results.forEach((r, i) => {
      if (i === winnerIdx) return;
      expect(r).toMatchObject({
        ok: false,
        reason: "ALREADY_CHECKED_IN",
        by: labels[winnerIdx],
      });
    });
  }, 60_000);
});
