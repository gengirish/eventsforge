import type { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, expect, it } from "vitest";

/**
 * Comp invites — `src/lib/invites.ts` and the `inviteOnly` conjunct in `takeHold()`.
 *
 * No `DATABASE_URL` → the whole suite skips, per the house convention. Run it against a throwaway
 * cluster — never `.env.local`, which points at production:
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/invites.test.ts
 *
 * ------------------------------------------------------------------------------------------
 * Why none of this can be a mocked test
 * ------------------------------------------------------------------------------------------
 *
 * Every property here is about **which rows a conditional UPDATE claims**, and about counters
 * only Postgres moves. Three specifically:
 *
 *   - `inviteOnly` is a conjunct inside the hold statement, not a filter in the read above it.
 *     A mocked client asserts the mock; the thing worth knowing is whether the seat was taken.
 *   - An invite mints through `consumeHold()`, so "did `quantitySold` actually move by one"
 *     is the only proof it went down the real spine rather than inserting a `Ticket` row —
 *     which is the single most damaging shortcut this feature could have taken.
 *   - The refusals have to leave the counters *unmoved*. A test that only checks the return
 *     value passes just as happily over a refusal that leaked a held seat.
 *
 * This is the same argument `settlements.test.ts` and `upi-hold-ttl.test.ts` make: the
 * arithmetic was never the bug, the selection was.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `inv-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let invites: typeof import("@/lib/invites");
let inventory: typeof import("@/lib/inventory");
let orgId: string;
let otherOrgId: string;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let seq = 0;
function uniq(): string {
  seq += 1;
  return `${TAG}-${seq}`;
}

describe.skipIf(!RAW_DATABASE_URL)("comp invites (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    ({ prisma } = await import("@/lib/prisma"));
    invites = await import("@/lib/invites");
    inventory = await import("@/lib/inventory");

    // Neon suspends idle compute; the first statement of a run can take ~25s or fail outright.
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

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;

    const other = await prisma.organization.create({
      data: { name: `${TAG}-other`, slug: `${TAG}-other` },
      select: { id: true },
    });
    otherOrgId = other.id;

    /*
     * One throwaway invite, purely to pay the cold-import cost here rather than inside whichever
     * `it` happens to run first.
     *
     * `markOrderPaid()` reaches delivery through a lazy `await import("ticket-delivery")`, which
     * pulls in the whole email stack — AgentMail, the QR label renderer, `sharp`. That transform
     * takes several seconds on a cold run and blows vitest's 5s default, so the first real mint
     * fails with a timeout that looks like a broken assertion and is really a cold import. The
     * same trick `settlements.test.ts` uses for its module import, applied to a call chain.
     *
     * It runs against its own event so nothing below can see it, and this hook already has a
     * 60s budget.
     */
    const warmEvent = await makeEvent();
    const warmTier = await makeTier(warmEvent, { inviteOnly: true });
    await invites.inviteAttendee({
      eventId: warmEvent,
      orgId,
      ticketTypeId: warmTier,
      name: "Warm Up",
      email: `${uniq()}@example.test`,
    });
  }, 120_000);

  afterAll(async () => {
    // Delete the *organizations*, never just the orders. `Hold.orderId` is ON DELETE SET NULL,
    // so an order-only cleanup leaves a CONSUMED orphan hold propping up `quantitySold` on a
    // tier whose event is gone — CLAUDE.md's standing warning about `purge-e2e-records.mjs`.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    if (otherOrgId) await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    await prisma?.$disconnect();
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // Fixtures. Every one states its payment rail and its tier flags explicitly.
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * `paymentMode` is stated on purpose. The column default is `UPI_VPA`, and CLAUDE.md records
   * two specs that quietly stopped testing what they claimed because a fixture let a schema
   * default choose the rail for them. Nothing here should depend on the rail — a ₹0 cart skips
   * payment entirely — and stating it is how that stays true rather than being assumed.
   */
  async function makeEvent(
    opts: {
      org?: string;
      status?: "DRAFT" | "PUBLISHED" | "CANCELLED" | "COMPLETED";
      startsInDays?: number;
      endsInDays?: number;
      registrationClosesAt?: Date | null;
    } = {}
  ): Promise<string> {
    const now = Date.now();
    const event = await prisma.event.create({
      data: {
        orgId: opts.org ?? orgId,
        slug: uniq(),
        title: `Invite fixture ${uniq()}`,
        status: opts.status ?? "PUBLISHED",
        publishedAt: opts.status === "DRAFT" ? null : new Date(),
        cancelledAt: opts.status === "CANCELLED" ? new Date() : null,
        startsAt: new Date(now + (opts.startsInDays ?? 7) * DAY),
        endsAt: new Date(now + (opts.endsInDays ?? 8) * DAY),
        registrationClosesAt: opts.registrationClosesAt ?? null,
        paymentMode: "GATEWAY",
      },
      select: { id: true },
    });
    return event.id;
  }

  async function makeTier(
    eventId: string,
    opts: { pricePaise?: number; inviteOnly?: boolean; quantityTotal?: number } = {}
  ): Promise<string> {
    const tier = await prisma.ticketType.create({
      data: {
        eventId,
        name: opts.inviteOnly ? "Crew" : "General",
        pricePaise: opts.pricePaise ?? 0,
        inviteOnly: opts.inviteOnly ?? false,
        quantityTotal: opts.quantityTotal ?? 10,
      },
      select: { id: true },
    });
    return tier.id;
  }

  async function counters(ticketTypeId: string) {
    const tier = await prisma.ticketType.findUniqueOrThrow({
      where: { id: ticketTypeId },
      select: { quantityHeld: true, quantitySold: true },
    });
    return tier;
  }

  function invite(
    eventId: string,
    ticketTypeId: string,
    over: Partial<Parameters<typeof invites.inviteAttendee>[0]> = {}
  ) {
    return invites.inviteAttendee({
      eventId,
      orgId,
      ticketTypeId,
      name: "Priya Raman",
      email: `${uniq()}@example.test`,
      ...over,
    });
  }

  // ───────────────────────────────────────────────────────────────────────────
  // The flag exists to stop the public, and it does it in the write
  // ───────────────────────────────────────────────────────────────────────────

  describe("inviteOnly", () => {
    it("refuses a public hold, and takes no seat doing it", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const held = await inventory.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });

      expect(held.ok).toBe(false);
      if (held.ok) throw new Error("unreachable");
      expect(held.reason).toBe("TIER_INVITE_ONLY");
      // The refusal must not be an expensive no-op. A held seat left behind by a refusal is
      // returned only by the reaper, and until then the tier under-reports availability.
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    });

    it("is not relaxed by the other two override flags", async () => {
      // Three separate decisions, three separate flags. A caller that wanted a draft event must
      // not silently also get every crew tier on it.
      const eventId = await makeEvent({ status: "DRAFT" });
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const held = await inventory.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
        salesGateOverride: { allowUnpublished: true, allowClosedRegistration: true },
      });

      expect(held.ok).toBe(false);
      if (held.ok) throw new Error("unreachable");
      expect(held.reason).toBe("TIER_INVITE_ONLY");
    });

    it("admits a hold that names it, and the seat is really taken", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const held = await inventory.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
        salesGateOverride: { allowInviteOnly: true },
      });

      expect(held.ok).toBe(true);
      expect((await counters(tierId)).quantityHeld).toBe(1);
    });

    it("reports onSale false, so no surface renders a buy button for it", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const availability = await inventory.getAvailability({ eventId });
      const tier = availability?.tiers.find((t) => t.ticketTypeId === tierId);

      expect(tier).toBeDefined();
      // Seats exist and the event is open — `onSale` is false only because of the flag.
      expect(tier!.quantityAvailable).toBeGreaterThan(0);
      expect(tier!.onSale).toBe(false);
    });

    it("leaves an ordinary tier's hold exactly as it was", async () => {
      // The default statement gained one conjunct. This is the assertion that it changed nothing
      // for every tier in the product that is not a crew tier.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: false });

      const held = await inventory.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
      });

      expect(held.ok).toBe(true);
      expect((await counters(tierId)).quantityHeld).toBe(2);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // What an invite actually produces
  // ───────────────────────────────────────────────────────────────────────────

  describe("inviteAttendee", () => {
    it("mints a real ticket through the inventory ledger", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const result = await invite(eventId, tierId, { note: "Volunteer, gate 2" });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.ticketIds).toHaveLength(1);

      // The whole point of routing through `createPendingOrder()` → `markOrderPaid()`. A direct
      // `Ticket` insert would satisfy every assertion above this line and none of the next three.
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 1 });

      const order = await prisma.order.findUniqueOrThrow({
        where: { id: result.orderId },
        select: {
          status: true,
          totalPaise: true,
          platformFeePaise: true,
          razorpayPaymentId: true,
          verificationNote: true,
          reference: true,
          tickets: { select: { status: true, code: true, attendeeEmail: true } },
        },
      });

      expect(order.status).toBe("PAID");
      expect(order.totalPaise).toBe(0);
      expect(order.platformFeePaise).toBe(0);
      expect(order.tickets).toHaveLength(1);
      expect(order.tickets[0].status).toBe("ISSUED");
      // `Ticket.code` is derived from `Order.reference` under a unique index. That relationship
      // is what makes a hand-inserted ticket impossible to hide.
      expect(order.tickets[0].code.startsWith(order.reference)).toBe(true);
      // The audit trail — the only record a comp has of who issued it and why.
      expect(order.verificationNote).toBe("Volunteer, gate 2");
    });

    it("records no payment reference at all, gateway or manual", async () => {
      // `reason: 'FREE'`, never `'MANUAL'`. A synthesized `manual_…` id would claim money was
      // collected somewhere, which would be a lie, and would route a later refund down the
      // offline-liability path for a payment that never existed.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const result = await invite(eventId, tierId);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);

      const order = await prisma.order.findUniqueOrThrow({
        where: { id: result.orderId },
        select: { razorpayPaymentId: true },
      });
      expect(order.razorpayPaymentId).toBeNull();
    });

    it("refuses a CANCELLED event — 'not published' is not one status", async () => {
      // `EventStatus` has four members, so relaxing "not PUBLISHED" wholesale would hand a
      // ticket out for an event that was called off — by the organizer who called it off.
      const eventId = await makeEvent({ status: "CANCELLED" });
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const result = await invite(eventId, tierId);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("EVENT_NOT_PUBLISHED");
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    });

    it("refuses a COMPLETED event for the same reason", async () => {
      const eventId = await makeEvent({ status: "COMPLETED" });
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const result = await invite(eventId, tierId);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("EVENT_NOT_PUBLISHED");
    });

    it("issues against a DRAFT event", async () => {
      // Crew are invited before the page goes live. This is the gate the override exists for.
      const eventId = await makeEvent({ status: "DRAFT" });
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const result = await invite(eventId, tierId);

      expect(result.ok).toBe(true);
      expect((await counters(tierId)).quantitySold).toBe(1);
    });

    it("issues after registration has closed", async () => {
      const eventId = await makeEvent({
        registrationClosesAt: new Date(Date.now() - HOUR),
      });
      const tierId = await makeTier(eventId, { inviteOnly: true });

      // The public is refused on the same event, in the same state, for the same tier flagless.
      const publicTier = await makeTier(eventId, { inviteOnly: false });
      const publicHold = await inventory.takeHold({
        eventId,
        items: [{ ticketTypeId: publicTier, quantity: 1 }],
      });
      expect(publicHold.ok).toBe(false);
      if (!publicHold.ok) expect(publicHold.reason).toBe("REGISTRATION_CLOSED");

      const result = await invite(eventId, tierId);
      expect(result.ok).toBe(true);
    });

    it("refuses an event that has already ended", async () => {
      // The one event-wide gate the override deliberately cannot relax: admission to something
      // that has finished is not a thing anybody is trying to issue.
      const eventId = await makeEvent({ startsInDays: -3, endsInDays: -2 });
      const tierId = await makeTier(eventId, { inviteOnly: true });

      const result = await invite(eventId, tierId);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("EVENT_ENDED");
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    });

    it("refuses a paid tier and writes nothing", async () => {
      // Comping a ₹699 tier books ₹0 against it and understates its takings for ever.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { pricePaise: 69_900, inviteOnly: true });

      const before = await prisma.order.count({ where: { eventId } });
      const result = await invite(eventId, tierId);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("TIER_NOT_FREE");
      // Refused before any seat is reserved and before any order row exists.
      expect(await prisma.order.count({ where: { eventId } })).toBe(before);
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    });

    it("refuses a second invite to somebody who already holds a ticket", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });
      const email = `${uniq()}@example.test`;

      const first = await invite(eventId, tierId, { email });
      expect(first.ok).toBe(true);

      const second = await invite(eventId, tierId, { email });
      expect(second.ok).toBe(false);
      if (second.ok) throw new Error("unreachable");
      expect(second.reason).toBe("ALREADY_INVITED");
      // One seat, not two.
      expect((await counters(tierId)).quantitySold).toBe(1);
    });

    it("matches the duplicate check case-insensitively", async () => {
      // An organizer typing a name from a spreadsheet gets the capitalisation the spreadsheet
      // had. `Priya@` and `priya@` are one mailbox and must be one person here.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });
      const email = `${uniq()}@example.test`;

      expect((await invite(eventId, tierId, { email })).ok).toBe(true);

      const second = await invite(eventId, tierId, { email: email.toUpperCase() });
      expect(second.ok).toBe(false);
      if (second.ok) throw new Error("unreachable");
      expect(second.reason).toBe("ALREADY_INVITED");
    });

    it("allows a re-invite once the previous ticket is no longer ISSUED", async () => {
      // The test is "holds a LIVE ticket". Re-issuing after a mistake is the case this serves,
      // and blocking on any historical ticket would make it impossible.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true, quantityTotal: 5 });
      const email = `${uniq()}@example.test`;

      const first = await invite(eventId, tierId, { email });
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error(first.message);

      await prisma.ticket.updateMany({
        where: { id: { in: first.ticketIds } },
        data: { status: "VOIDED" },
      });

      const second = await invite(eventId, tierId, { email });
      expect(second.ok).toBe(true);
    });

    it("refuses an event belonging to another organization", async () => {
      // Tenancy. `TicketType` has no `orgId` of its own, so scoping the event is the whole
      // isolation boundary — and the refusal must be "not found", not "not yours".
      const foreignEvent = await makeEvent({ org: otherOrgId });
      const foreignTier = await makeTier(foreignEvent, { inviteOnly: true });

      const result = await invite(foreignEvent, foreignTier);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("EVENT_NOT_FOUND");
      expect(await counters(foreignTier)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    });

    it("still obeys the counter predicate — an invite cannot oversell", async () => {
      // The one gate that is never overridable. An oversold comp is an attendee turned away at
      // a door, which is precisely what a comp exists to avoid.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true, quantityTotal: 1 });

      expect((await invite(eventId, tierId)).ok).toBe(true);

      const second = await invite(eventId, tierId);
      expect(second.ok).toBe(false);
      if (second.ok) throw new Error("unreachable");
      expect(second.reason).toBe("SOLD_OUT");
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 1 });
    });

    it("refuses a missing required answer and takes no seat", async () => {
      // The sales gates are relaxed; the form is not. A required question with no answer is a
      // `FORM_INVALID`, and it is refused *before* `takeHold()` — so a mistyped invite never
      // briefly consumes a crew seat.
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });
      await prisma.registrationField.create({
        data: {
          eventId,
          label: "Emergency contact",
          type: "TEXT",
          scope: "PER_TICKET",
          required: true,
          sortOrder: 0,
        },
      });

      const result = await invite(eventId, tierId);

      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("unreachable");
      expect(result.reason).toBe("FORM_INVALID");
      expect(result.issues?.length).toBeGreaterThan(0);
      expect(await counters(tierId)).toEqual({ quantityHeld: 0, quantitySold: 0 });
    });

    it("accepts the answer and stores it against the ticket", async () => {
      const eventId = await makeEvent();
      const tierId = await makeTier(eventId, { inviteOnly: true });
      const field = await prisma.registrationField.create({
        data: {
          eventId,
          label: "Emergency contact",
          type: "TEXT",
          scope: "PER_TICKET",
          required: true,
          sortOrder: 0,
        },
        select: { id: true },
      });

      const result = await invite(eventId, tierId, {
        answers: { ticket: { [field.id]: "Anil — 98765 43210" } },
      });

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);

      const answers = await prisma.registrationAnswer.findMany({
        where: { fieldId: field.id, ticketId: { in: result.ticketIds } },
        select: { value: true },
      });
      expect(answers).toHaveLength(1);
      expect(answers[0].value).toBe("Anil — 98765 43210");
    });
  });
});
