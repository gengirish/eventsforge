import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { transferExpiry, TRANSFER_TTL_DAYS } from "@/lib/transfers";

/**
 * Ticket hand-over.
 *
 * The pure section (the expiry clamp) always runs. The state machine needs a real Postgres,
 * because what is actually under test is Postgres deciding a race — a partial unique index
 * refusing a second live offer, and two conditional UPDATEs deciding which of two concurrent
 * claims wins. A mocked version of either proves only that the mock behaves.
 *
 * No `DATABASE_URL` -> that section skips, per the house convention. Run it against a throwaway
 * cluster, never `.env.local`, which points at production.
 */

const DAY = 24 * 60 * 60 * 1000;
const hasDatabase = Boolean(process.env.DATABASE_URL);

describe("transferExpiry", () => {
  const now = new Date("2026-08-08T04:00:00.000Z");

  it("gives the full window when the event is far away", () => {
    const far = new Date(now.getTime() + 60 * DAY);
    expect(transferExpiry(now, far).getTime()).toBe(now.getTime() + TRANSFER_TTL_DAYS * DAY);
  });

  it("clamps to the end of the event when that comes first", () => {
    // The point of the clamp: a claim link that outlives the event lets somebody claim a ticket
    // for a thing that already happened, then ask why it does not work.
    const soon = new Date(now.getTime() + 2 * DAY);
    expect(transferExpiry(now, soon).getTime()).toBe(soon.getTime());
  });

  it("clamps to an event ending within the hour", () => {
    const today = new Date(now.getTime() + 45 * 60 * 1000);
    expect(transferExpiry(now, today).getTime()).toBe(today.getTime());
  });

  it("never returns a window past the event, even for an event already over", () => {
    const past = new Date(now.getTime() - DAY);
    expect(transferExpiry(now, past).getTime()).toBe(past.getTime());
  });
});

describe.skipIf(!hasDatabase)("ticket transfer state machine (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let transfers: typeof import("@/lib/transfers");
  let orgId: string;
  let eventId: string;
  let tierId: string;
  const TAG = `xfer-${Date.now()}`;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    transfers = await import("@/lib/transfers");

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

    const tier = await prisma.ticketType.create({
      data: { eventId, name: "GA", pricePaise: 40000, quantityTotal: 100 },
      select: { id: true },
    });
    tierId = tier.id;
  });

  afterAll(async () => {
    // Delete the ORGANIZATION, never just the rows below it — CLAUDE.md. Every scoped table
    // cascades from here.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
  });

  let seq = 0;
  /**
   * A ticket, built directly rather than through the checkout spine.
   *
   * Legitimate here precisely because transfer does not touch inventory: no hold is consumed,
   * no counter moves, nothing is minted. (Do NOT copy this into a test that exercises the money
   * path — there, a hand-built ticket is the bug CLAUDE.md warns about.)
   */
  async function makeTicket(overrides: { status?: "ISSUED" | "REFUNDED"; checkedIn?: boolean } = {}) {
    seq += 1;
    const order = await prisma.order.create({
      data: {
        orgId, eventId, reference: `${TAG}-${seq}`, status: "PAID",
        buyerName: "Asha", buyerEmail: `asha${seq}@example.com`,
        subtotalPaise: 40000, totalPaise: 40000,
      },
      select: { id: true },
    });
    return prisma.ticket.create({
      data: {
        orgId, eventId, orderId: order.id, ticketTypeId: tierId,
        token: `tok-${TAG}-${seq}`, code: `${TAG}-${seq}-01`,
        attendeeName: "Asha Menon", attendeeEmail: `asha${seq}@example.com`,
        status: overrides.status ?? "ISSUED",
        checkedInAt: overrides.checkedIn ? new Date() : null,
      },
      select: { id: true, token: true },
    });
  }

  it("initiating changes nothing about the ticket", async () => {
    // The load-bearing property. If raising an offer voided the ticket, an ignored transfer
    // email would strand a paid seat that nobody can use and nobody notices.
    const ticket = await makeTicket();
    const res = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "Rahul@Example.com ",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.transfer.toEmail).toBe("rahul@example.com"); // trimmed and lowercased
    const after = await prisma.ticket.findUniqueOrThrow({
      where: { id: ticket.id },
      select: { token: true, status: true, attendeeName: true, attendeeEmail: true },
    });
    expect(after.token).toBe(ticket.token);
    expect(after.status).toBe("ISSUED");
    expect(after.attendeeName).toBe("Asha Menon");
  });

  it("allows only one live offer per ticket", async () => {
    const ticket = await makeTicket();
    const first = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "a@example.com" });
    expect(first.ok).toBe(true);

    const second = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "b@example.com" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("ALREADY_PENDING");
  });

  it("survives a burst of concurrent initiations with exactly one winner", async () => {
    const ticket = await makeTicket();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: `burst${i}@example.com` })
      )
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(
      await prisma.ticketTransfer.count({ where: { ticketId: ticket.id, status: "PENDING" } })
    ).toBe(1);
  });

  it("refuses a scanned ticket, and says so specifically", async () => {
    const ticket = await makeTicket({ checkedIn: true });
    const res = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "x@example.com" });
    expect(res.ok).toBe(false);
    // Not the generic NOT_TRANSFERABLE: a scanned ticket is still ISSUED, and "already scanned"
    // is the sentence that actually helps whoever is asking.
    if (!res.ok) expect(res.reason).toBe("ALREADY_CHECKED_IN");
  });

  it("refuses a refunded ticket", async () => {
    const ticket = await makeTicket({ status: "REFUNDED" });
    const res = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "x@example.com" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("NOT_TRANSFERABLE");
  });

  it("refuses a ticket belonging to another tenant", async () => {
    const ticket = await makeTicket();
    const other = await prisma.organization.create({
      data: { name: `${TAG}-o`, slug: `${TAG}-o` }, select: { id: true },
    });
    try {
      const res = await transfers.initiateTransfer({
        orgId: other.id, ticketId: ticket.id, toEmail: "x@example.com",
      });
      expect(res.ok).toBe(false);
      // 404-shaped, not 403-shaped: confirming the ticket exists would be an enumeration oracle.
      if (!res.ok) expect(res.reason).toBe("TICKET_NOT_FOUND");
    } finally {
      await prisma.organization.deleteMany({ where: { id: other.id } });
    }
  });

  it("moves the ticket and kills the old link on claim", async () => {
    const ticket = await makeTicket();
    const raised = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "rahul@example.com",
    });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;

    const claimed = await transfers.claimTransfer({
      claimToken: raised.claimToken,
      attendeeName: "Rahul Iyer",
    });
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const after = await prisma.ticket.findUniqueOrThrow({
      where: { id: ticket.id },
      select: { token: true, attendeeName: true, attendeeEmail: true, status: true, code: true },
    });
    expect(after.attendeeName).toBe("Rahul Iyer");
    expect(after.attendeeEmail).toBe("rahul@example.com");
    // The old bearer link must be dead; the new one is what was returned.
    expect(after.token).not.toBe(ticket.token);
    expect(after.token).toBe(claimed.token);
    // Same ticket, same code -> the QR payload and its HMAC are untouched, which is what lets an
    // already-downloaded offline manifest still recognise this ticket at the door.
    expect(claimed.ticketId).toBe(ticket.id);
    expect(after.status).toBe("ISSUED");
    expect(claimed.previousHolder.name).toBe("Asha Menon");
  });

  it("hands the ticket to exactly one of two simultaneous claims", async () => {
    const ticket = await makeTicket();
    const raised = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "rahul@example.com",
    });
    if (!raised.ok) throw new Error("setup failed");

    const [a, b] = await Promise.all([
      transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "First" }),
      transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "Second" }),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);

    const row = await prisma.ticketTransfer.findFirstOrThrow({
      where: { ticketId: ticket.id },
      select: { status: true, claimedAt: true },
    });
    expect(row.status).toBe("CLAIMED");
    expect(row.claimedAt).not.toBeNull();
  });

  it("is a no-op when the claim link is replayed", async () => {
    const ticket = await makeTicket();
    const raised = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "r@example.com" });
    if (!raised.ok) throw new Error("setup failed");

    const first = await transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "Rahul" });
    expect(first.ok).toBe(true);
    const replay = await transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "Someone Else" });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe("NOT_PENDING");

    const after = await prisma.ticket.findUniqueOrThrow({
      where: { id: ticket.id }, select: { attendeeName: true },
    });
    expect(after.attendeeName).toBe("Rahul");
  });

  it("refuses a claim on a ticket scanned after the offer was raised", async () => {
    // The window this closes: the original holder walks through the door between the claim page
    // opening and its submit. A scanned ticket must not then be handed to somebody else.
    const ticket = await makeTicket();
    const raised = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "r@example.com" });
    if (!raised.ok) throw new Error("setup failed");

    await prisma.ticket.update({ where: { id: ticket.id }, data: { checkedInAt: new Date() } });

    const res = await transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "Rahul" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("TICKET_UNAVAILABLE");

    // And the offer must still be PENDING — nothing was consumed by a claim that did not happen.
    const row = await prisma.ticketTransfer.findFirstOrThrow({
      where: { ticketId: ticket.id }, select: { status: true },
    });
    expect(row.status).toBe("PENDING");
  });

  it("refuses an expired claim, and expiry frees the ticket for a new offer", async () => {
    const ticket = await makeTicket();
    const raised = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "r@example.com" });
    if (!raised.ok) throw new Error("setup failed");

    await prisma.ticketTransfer.update({
      where: { id: raised.transfer.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });

    const res = await transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "Rahul" });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("EXPIRED");

    const swept = await transfers.expireLapsedTransfers();
    expect(swept).toBeGreaterThanOrEqual(1);

    // The partial unique index only covers PENDING, so a lapsed offer must not block a new one.
    const again = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "s@example.com" });
    expect(again.ok).toBe(true);
  });

  it("cancels a pending offer, and cancelling twice is refused", async () => {
    const ticket = await makeTicket();
    const raised = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "r@example.com" });
    if (!raised.ok) throw new Error("setup failed");

    const first = await transfers.cancelTransfer({ orgId, transferId: raised.transfer.id, note: "changed mind" });
    expect(first.ok).toBe(true);

    const second = await transfers.cancelTransfer({ orgId, transferId: raised.transfer.id });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("NOT_PENDING");

    // A cancelled offer cannot then be claimed.
    const claimed = await transfers.claimTransfer({ claimToken: raised.claimToken, attendeeName: "Rahul" });
    expect(claimed.ok).toBe(false);
  });

  it("replaces the outgoing holder's per-ticket answers rather than inheriting them", async () => {
    // An emergency contact belonging to somebody who is not at the event is worse than a blank.
    const field = await prisma.registrationField.create({
      data: {
        eventId, label: "Emergency contact", type: "TEXT", scope: "PER_TICKET",
        required: false, sortOrder: 0,
      },
      select: { id: true },
    });
    const ticket = await makeTicket();
    await prisma.registrationAnswer.create({
      data: { fieldId: field.id, ticketId: ticket.id, value: "Asha's mother" },
    });

    const raised = await transfers.initiateTransfer({ orgId, ticketId: ticket.id, toEmail: "r@example.com" });
    if (!raised.ok) throw new Error("setup failed");
    expect(raised.requiredFields.map((f) => f.id)).toContain(field.id);

    const claimed = await transfers.claimTransfer({
      claimToken: raised.claimToken,
      attendeeName: "Rahul Iyer",
      answers: { [field.id]: "Rahul's brother" },
    });
    expect(claimed.ok).toBe(true);

    const answers = await prisma.registrationAnswer.findMany({
      where: { ticketId: ticket.id }, select: { value: true },
    });
    expect(answers).toHaveLength(1);
    expect(answers[0].value).toBe("Rahul's brother");
  });
  // ── One transfer per ticket, for ever ──────────────────────────────────────────────────────

  it("lets a ticket be handed on once, and refuses a second hand-over", async () => {
    // The whole rule. A -> B is allowed; B -> C is not.
    const ticket = await makeTicket();

    const first = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "bhavna@example.com",
    });
    if (!first.ok) throw new Error("setup failed");
    const claimed = await transfers.claimTransfer({
      claimToken: first.claimToken,
      attendeeName: "Bhavna Rao",
    });
    expect(claimed.ok).toBe(true);

    // Bhavna now holds it and cannot pass it on.
    const second = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "chetan@example.com",
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("ALREADY_TRANSFERRED");

    // And the refusal changed nothing: Bhavna's ticket and her bearer link are untouched.
    const after = await prisma.ticket.findUniqueOrThrow({
      where: { id: ticket.id },
      select: { attendeeEmail: true, token: true, status: true },
    });
    expect(after.attendeeEmail).toBe("bhavna@example.com");
    expect(after.status).toBe("ISSUED");
    if (claimed.ok) expect(after.token).toBe(claimed.token);
  });

  it("refuses the organizer-initiated route too, not just the holder's own", async () => {
    // Both surfaces funnel through initiateTransfer(), so the guard cannot drift between them —
    // but the dashboard passes initiatedByAdminId and that must not buy an exemption.
    const ticket = await makeTicket();
    const first = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "bhavna@example.com",
    });
    if (!first.ok) throw new Error("setup failed");
    await transfers.claimTransfer({ claimToken: first.claimToken, attendeeName: "Bhavna Rao" });

    const admin = await prisma.admin.create({
      data: {
        orgId,
        clerkUserId: `clerk-${TAG}-mgr`,
        email: `mgr-${TAG}@example.com`,
        name: "Desk Manager",
        role: "MANAGER",
      },
      select: { id: true },
    });
    const second = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "chetan@example.com",
      initiatedByAdminId: admin.id,
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("ALREADY_TRANSFERRED");
  });

  it("does NOT let a cancelled offer burn the one transfer a holder gets", async () => {
    // Why the index is partial on CLAIMED rather than counting every row: one mistyped address
    // would otherwise strand the seat for good, with nothing the holder could do about it.
    const ticket = await makeTicket();

    const typo = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "bhavna@exmaple.com",
    });
    if (!typo.ok) throw new Error("setup failed");
    const cancelled = await transfers.cancelTransfer({
      orgId, transferId: typo.transfer.id, note: "wrong address",
    });
    expect(cancelled.ok).toBe(true);

    // The corrected offer must be raisable AND claimable.
    const corrected = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "bhavna@example.com",
    });
    expect(corrected.ok).toBe(true);
    if (!corrected.ok) return;
    const claimed = await transfers.claimTransfer({
      claimToken: corrected.claimToken,
      attendeeName: "Bhavna Rao",
    });
    expect(claimed.ok).toBe(true);
  });

  it("refuses an offer raised before the rule existed, at claim time", async () => {
    // A PENDING row can legitimately sit alongside an old CLAIMED one: the two partial indexes
    // are on different statuses, and no check at initiation can retroactively void an offer that
    // was already outstanding. Latch 1's NOT EXISTS conjunct is the only thing standing here, so
    // the row is inserted directly to reproduce exactly that state.
    const ticket = await makeTicket();
    const first = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "bhavna@example.com",
    });
    if (!first.ok) throw new Error("setup failed");
    await transfers.claimTransfer({ claimToken: first.claimToken, attendeeName: "Bhavna Rao" });

    const legacyToken = `legacy-${TAG}-${Date.now()}`;
    await prisma.ticketTransfer.create({
      data: {
        orgId, eventId, ticketId: ticket.id,
        claimToken: legacyToken,
        toEmail: "chetan@example.com",
        fromName: "Bhavna Rao", fromEmail: "bhavna@example.com",
        expiresAt: new Date(Date.now() + 2 * DAY),
      },
    });

    const res = await transfers.claimTransfer({
      claimToken: legacyToken,
      attendeeName: "Chetan Shah",
    });
    expect(res.ok).toBe(false);
    // Distinct from NOT_PENDING: the offer really is pending. It is the ticket that is spent.
    if (!res.ok) expect(res.reason).toBe("ALREADY_TRANSFERRED");

    // Chetan got nothing, and Bhavna still holds it.
    const after = await prisma.ticket.findUniqueOrThrow({
      where: { id: ticket.id }, select: { attendeeEmail: true },
    });
    expect(after.attendeeEmail).toBe("bhavna@example.com");
  });

  it("has the CLAIMED partial unique index in the database, not just the guard in code", async () => {
    // The application checks are reads and are documented as ergonomics; this index is the
    // guarantee. If a migration ever drops it, every check above still passes and the rule
    // quietly becomes advisory — so assert the constraint itself.
    const ticket = await makeTicket();
    const first = await transfers.initiateTransfer({
      orgId, ticketId: ticket.id, toEmail: "bhavna@example.com",
    });
    if (!first.ok) throw new Error("setup failed");
    await transfers.claimTransfer({ claimToken: first.claimToken, attendeeName: "Bhavna Rao" });

    // Forge a second CLAIMED row straight past every application guard.
    await expect(
      prisma.ticketTransfer.create({
        data: {
          orgId, eventId, ticketId: ticket.id,
          claimToken: `forged-${TAG}-${Date.now()}`,
          status: "CLAIMED", claimedAt: new Date(),
          toEmail: "chetan@example.com",
          fromName: "Bhavna Rao", fromEmail: "bhavna@example.com",
          expiresAt: new Date(Date.now() + 2 * DAY),
        },
      })
    ).rejects.toThrow();
  });
});
