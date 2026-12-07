import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Session } from "@/lib/auth";

/**
 * `loadOrderRegistrationAnswers()` on an order that has not been paid, against a real Postgres.
 *
 * The bug this pins: `RegistrationAnswer` rows are written only inside `markOrderPaid()`, so a
 * direct-UPI order waiting on its host to verify a UTR showed "-" for every question — exactly
 * when the host needed the answers to decide. Before payment the validated answers live only in
 * `Order.formSnapshot.checkout`, and the loader now renders from there.
 *
 * What the DB buys here is the org scope and the tier-name lookup; the encoding itself is
 * `buildAnswerRows()`, shared with the mint.
 *
 * No `DATABASE_URL` -> skipped. Never run against `.env.local`, which is production.
 */

const hasDatabase = Boolean(process.env.DATABASE_URL);
const DAY = 24 * 60 * 60 * 1000;

function field(
  id: string,
  label: string,
  type: string,
  scope: "PER_ORDER" | "PER_TICKET",
  sortOrder: number,
  options: string[] = []
) {
  return {
    id,
    label,
    helpText: null,
    type,
    scope,
    required: false,
    sortOrder,
    options,
    maxLength: null,
    ticketTypeIds: [],
    archivedAt: null,
  };
}

describe.skipIf(!hasDatabase)("order answers before payment (real Postgres)", () => {
  let prisma: import("@prisma/client").PrismaClient;
  let load: typeof import("@/components/dashboard/data").loadOrderRegistrationAnswers;
  let session: Session;
  let otherSession: Session;
  let orgId: string;
  let otherOrgId: string;
  let eventId: string;
  let tierId: string;

  const TAG = `ordans-${Date.now()}`;
  const F_SOURCE = `${TAG}-f-source`;
  const F_SIZE = `${TAG}-f-size`;
  const F_FILE = `${TAG}-f-file`;
  const FILE_URL = "https://abc.private.blob.vercel-storage.com/registration/x/photo.jpg";

  const snapshot = {
    version: 1,
    capturedAt: new Date().toISOString(),
    ticketTypeIds: [],
    fields: [
      field(F_SOURCE, "How did you hear about this event?", "TEXT", "PER_ORDER", 0),
      field(F_SIZE, "T-shirt size", "SELECT", "PER_TICKET", 1, ["S", "M", "L"]),
      field(F_FILE, "Photo ID", "FILE", "PER_TICKET", 2),
    ],
  };

  const envelope = {
    version: 1,
    attendees: [
      { name: "Asha Rao", email: "asha@example.com", phone: null },
      { name: "Vikram Sen", email: "vik@example.com", phone: null },
    ],
    submission: {
      order: { [F_SOURCE]: "Instagram" },
      tickets: [
        { answers: { [F_SIZE]: "L" } },
        {
          answers: {
            [F_SIZE]: "M",
            [F_FILE]: { url: FILE_URL, name: "photo.jpg", sizeBytes: 2048, contentType: "image/jpeg" },
          },
        },
      ],
    },
  };

  async function makeOrder(opts: {
    org: string;
    suffix: string;
    status: "PENDING" | "PAID";
    withEnvelope: boolean;
  }) {
    const formSnapshot = opts.withEnvelope
      ? {
          ...snapshot,
          checkout: { ...envelope, plan: [{ ticketTypeId: tierId }, { ticketTypeId: tierId }] },
        }
      : snapshot;
    const order = await prisma.order.create({
      data: {
        orgId: opts.org,
        eventId,
        reference: `${TAG}-${opts.suffix}`.toUpperCase(),
        status: opts.status,
        buyerName: "Asha Rao",
        buyerEmail: "asha@example.com",
        subtotalPaise: 40000,
        totalPaise: 40000,
        paymentModeSnapshot: "UPI_VPA",
        paymentClaimedAt: opts.status === "PENDING" ? new Date() : null,
        formSnapshot,
      },
      select: { id: true },
    });
    return order.id;
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    ({ loadOrderRegistrationAnswers: load } = await import("@/components/dashboard/data"));

    const org = await prisma.organization.create({ data: { name: TAG, slug: TAG }, select: { id: true } });
    const other = await prisma.organization.create({
      data: { name: `${TAG}-o`, slug: `${TAG}-o` },
      select: { id: true },
    });
    orgId = org.id;
    otherOrgId = other.id;

    const event = await prisma.event.create({
      data: {
        orgId,
        title: `${TAG} event`,
        slug: `${TAG}-event`,
        status: "PUBLISHED",
        startsAt: new Date(Date.now() + 30 * DAY),
        endsAt: new Date(Date.now() + 30 * DAY + 3 * 3_600_000),
        timezone: "Asia/Kolkata",
        city: "bengaluru",
        category: "TECH",
        paymentMode: "UPI_VPA",
      },
      select: { id: true },
    });
    eventId = event.id;
    const tier = await prisma.ticketType.create({
      data: { eventId, name: "Early bird", pricePaise: 20000, quantityTotal: 10 },
      select: { id: true },
    });
    tierId = tier.id;

    // `RegistrationAnswer.fieldId` is a real FK, so the PAID twin needs live field rows.
    await prisma.registrationField.createMany({
      data: [
        { id: F_SOURCE, eventId, label: "How did you hear about this event?", type: "TEXT", scope: "PER_ORDER" },
        { id: F_SIZE, eventId, label: "T-shirt size", type: "SELECT", scope: "PER_TICKET", options: ["S", "M", "L"], sortOrder: 1 },
        { id: F_FILE, eventId, label: "Photo ID", type: "FILE", scope: "PER_TICKET", sortOrder: 2 },
      ],
    });

    const mk = (o: string): Session => ({
      adminId: "admin-test",
      orgId: o,
      role: "OWNER",
      email: "owner@example.com",
      clerkUserId: "user_test",
    });
    session = mk(orgId);
    otherSession = mk(otherOrgId);
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { slug: { startsWith: TAG } } });
    await prisma.$disconnect();
  });

  it("shows order-level and per-attendee answers on a pending order with a claim", async () => {
    const id = await makeOrder({ org: orgId, suffix: "p1", status: "PENDING", withEnvelope: true });
    const state = await load(session, id);
    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;

    expect(state.source).toBe("submitted");
    expect(state.perOrder.map((a) => [a.label, a.display])).toEqual([
      ["How did you hear about this event?", "Instagram"],
    ]);
    expect(state.attendees).toHaveLength(2);
    expect(state.attendees[0]).toMatchObject({ seat: 1, name: "Asha Rao", tierName: "Early bird" });
    expect(state.attendees[1]).toMatchObject({ seat: 2, name: "Vikram Sen", tierName: "Early bird" });
    expect(state.attendees[0]!.answers.find((a) => a.fieldId === F_SIZE)?.display).toBe("L");
    expect(state.attendees[1]!.answers.find((a) => a.fieldId === F_SIZE)?.display).toBe("M");
  });

  it("keeps a FILE answer's metadata so the card can link it by seat", async () => {
    const id = await makeOrder({ org: orgId, suffix: "p2", status: "PENDING", withEnvelope: true });
    const state = await load(session, id);
    if (state.kind !== "ready") throw new Error("expected ready");
    const file = state.attendees[1]!.answers.find((a) => a.fieldId === F_FILE);
    expect(file?.value).toMatchObject({ url: FILE_URL, name: "photo.jpg", sizeBytes: 2048 });
    // Seat 1 attached nothing: the row is present and blank, never a link.
    expect(state.attendees[0]!.answers.find((a) => a.fieldId === F_FILE)?.display).toBe("");
  });

  it("renders a PAID order from its stored rows exactly as before", async () => {
    const id = await makeOrder({ org: orgId, suffix: "d1", status: "PAID", withEnvelope: true });
    const ticket = await prisma.ticket.create({
      data: {
        orgId,
        eventId,
        orderId: id,
        ticketTypeId: tierId,
        token: `${TAG}-tok`,
        code: `${TAG}-D1-01`.toUpperCase(),
        attendeeName: "Asha Rao",
        attendeeEmail: "asha@example.com",
        status: "ISSUED",
      },
      select: { id: true },
    });
    await prisma.registrationAnswer.createMany({
      data: [
        { fieldId: F_SOURCE, orderId: id, value: "Friend" },
        { fieldId: F_SIZE, ticketId: ticket.id, value: "S" },
      ],
    });
    const state = await load(session, id);
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.source).toBe("stored");
    expect(state.attendees).toEqual([]);
    expect(state.perOrder[0]?.display).toBe("Friend");
    expect(state.perTicket[ticket.id]?.find((a) => a.fieldId === F_SIZE)?.display).toBe("S");
  });

  it("returns none for an order with neither a snapshot nor answers", async () => {
    const order = await prisma.order.create({
      data: {
        orgId,
        eventId,
        reference: `${TAG}-N1`.toUpperCase(),
        status: "PENDING",
        buyerName: "x",
        buyerEmail: "x@example.com",
        subtotalPaise: 0,
        totalPaise: 0,
      },
      select: { id: true },
    });
    expect(await load(session, order.id)).toEqual({ kind: "none" });
  });

  it("a snapshot without an envelope on a pending order renders blank stored rows", async () => {
    const id = await makeOrder({ org: orgId, suffix: "n2", status: "PENDING", withEnvelope: false });
    const state = await load(session, id);
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.source).toBe("stored");
    expect(state.perOrder.every((a) => a.display === "")).toBe(true);
  });

  it("is org-scoped: another org's order is none", async () => {
    const id = await makeOrder({ org: orgId, suffix: "s1", status: "PENDING", withEnvelope: true });
    expect(await load(otherSession, id)).toEqual({ kind: "none" });
  });

  it("does not resolve a tier name from another org's event", async () => {
    // A plan id pointing at a tier the caller's org does not own renders without a tier name.
    const id = await makeOrder({ org: otherOrgId, suffix: "s2", status: "PENDING", withEnvelope: true });
    const state = await load(otherSession, id);
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.attendees[0]!.tierName).toBeNull();
  });
});
