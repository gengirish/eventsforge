import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Ticket delivery, and specifically the property the dashboard's "Resend" button rests on.
 *
 * `deliverOrder()` keys the AgentMail `Idempotency-Key` on `order-{id}-{sha256(body)}`, and
 * AgentMail honours that key for 24 hours. That is exactly right for a retry-after-timeout and
 * exactly wrong for a deliberate resend: re-sending a byte-identical email inside the window is
 * accepted by the API, silently dropped, and still reported as delivered — so a Resend button
 * built on it would tell the organizer the mail went out while the attendee got nothing.
 *
 * `OrderDeliveryContext.resendAt` exists to break that tie by changing the body. These tests pin
 * the consequences, because the failure they prevent is invisible from both ends: the send
 * "succeeds", `deliveredAt` updates, and only the recipient knows.
 *
 * No database and no network — `notify` and `prisma` are both mocked, so this suite runs on a
 * bare clone.
 */

const state = vi.hoisted(() => ({
  captured: [] as { subject: string; text: string; html?: string; idempotencyKey?: string }[],
}));

vi.mock("@/lib/notifications", () => ({
  notify: vi.fn(
    async (
      _recipient: unknown,
      _type: unknown,
      message: { subject: string; text: string; html?: string; idempotencyKey?: string }
    ) => {
      state.captured.push(message);
      return { delivered: true, outcomes: [{ channel: "EMAIL", error: null }] };
    }
  ),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    ticket: {
      findMany: vi.fn(async () => [
        {
          token: "tok_abcdefghijklmnop",
          code: "EF-TEST01-01",
          attendeeName: "Asha Menon",
          ticketType: { name: "Registration Event" },
        },
      ]),
    },
    event: {
      findUnique: vi.fn(async () => ({
        title: "Alumni Meetup",
        slug: "alumni-meetup",
        startsAt: new Date("2026-08-08T08:30:00.000Z"),
        timezone: "Asia/Kolkata",
        venueName: "University of Hyderabad",
        isOnline: false,
      })),
    },
    organization: {
      findUnique: vi.fn(async () => ({ name: "Outskill", supportEmail: "help@example.com" })),
    },
  },
}));

const ORDER_ID = "ord_test_1";

function ctx(resendAt: Date | null) {
  return {
    orderId: ORDER_ID,
    orgId: "org_1",
    eventId: "evt_1",
    reference: "EF-TEST01",
    buyerName: "Asha Menon",
    buyerEmail: "asha@example.com",
    buyerPhone: null,
    totalPaise: 40000,
    ticketIds: ["tkt_1"],
    resendAt,
  };
}

async function deliver(resendAt: Date | null) {
  const { deliverOrder } = await import("@/lib/ticket-delivery");
  const outcome = await deliverOrder(ctx(resendAt));
  expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  return state.captured[state.captured.length - 1];
}

describe("deliverOrder — resend and the idempotency key", () => {
  beforeEach(() => {
    state.captured = [];
    // The localhost guard is unconditional and would refuse to compose anything otherwise.
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
  });

  it("keys every send on the order id", async () => {
    const first = await deliver(null);
    expect(first.idempotencyKey).toMatch(new RegExp(`^order-${ORDER_ID}-[0-9a-f]{16}$`));
  });

  it("a resend does not collide with the email already delivered", async () => {
    const original = await deliver(null);
    const resent = await deliver(new Date("2026-08-07T05:31:32.000Z"));

    // The whole feature. Equal keys here means AgentMail drops the resend and the button lies.
    expect(resent.idempotencyKey).not.toBe(original.idempotencyKey);
  });

  it("collapses a double-click into one email", async () => {
    // Same instant, two requests — one impatient organizer, not two intentions. Identical bodies
    // produce an identical key and AgentMail dedupes, which is the behaviour we want here.
    const a = await deliver(new Date("2026-08-07T05:31:32.000Z"));
    const b = await deliver(new Date("2026-08-07T05:31:32.000Z"));
    expect(b.idempotencyKey).toBe(a.idempotencyKey);
  });

  it("lets two deliberate resends a minute apart both through", async () => {
    const a = await deliver(new Date("2026-08-07T05:31:32.000Z"));
    const b = await deliver(new Date("2026-08-07T05:32:32.000Z"));
    expect(b.idempotencyKey).not.toBe(a.idempotencyKey);
  });

  it("distinguishes sends one second apart", async () => {
    // Second granularity is the contract `OrderDeliveryContext.resendAt` documents. If the stamp
    // were ever coarsened to minutes, this is what would catch it.
    const a = await deliver(new Date("2026-08-07T05:31:32.000Z"));
    const b = await deliver(new Date("2026-08-07T05:31:33.000Z"));
    expect(b.idempotencyKey).not.toBe(a.idempotencyKey);
  });

  it("tells the recipient why a second copy arrived, and only on a resend", async () => {
    const original = await deliver(null);
    expect(original.text).not.toContain("Resent on");
    expect(original.html).not.toContain("Resent on");

    const resent = await deliver(new Date("2026-08-07T05:31:32.000Z"));
    expect(resent.text).toContain("Resent on");
    expect(resent.text).toContain("it is the same ticket");
    expect(resent.html).toContain("Resent on");
  });

  it("keeps the ticket link identical across a resend", async () => {
    // A resend must not look like a new ticket. Same token, same URL — only the notice differs.
    const original = await deliver(null);
    const resent = await deliver(new Date("2026-08-07T05:31:32.000Z"));
    const url = "https://eventsforge.example.com/t/tok_abcdefghijklmnop";
    expect(original.text).toContain(url);
    expect(resent.text).toContain(url);
  });

  it("still refuses to mail a localhost link on a resend", async () => {
    // The guard is not bypassed by the resend path — the failure that produced it (a manual
    // retry run from a laptop) is exactly this shape.
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    const { deliverOrder } = await import("@/lib/ticket-delivery");
    const outcome = await deliverOrder(ctx(new Date("2026-08-07T05:31:32.000Z")));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("localhost");
  });
});
