import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  captured: [] as {
    subject: string;
    text: string;
    html?: string;
    idempotencyKey?: string;
    attachments?: { filename: string; contentId?: string; disposition: string; content: string }[];
  }[],
  tickets: [
    {
      id: "tkt_1",
      token: "tok_abcdefghijklmnop",
      code: "EF-TEST01-01",
      attendeeName: "Asha Menon",
      ticketType: { name: "Registration Event" },
      transfers: [],
    },
  ] as {
    id: string;
    token: string;
    code: string;
    attendeeName: string;
    ticketType: { name: string };
    transfers: { id: string }[];
  }[],
}));

vi.mock("@/lib/notifications", () => ({
  notify: vi.fn(
    async (
      _recipient: unknown,
      _type: unknown,
      message: {
        subject: string;
        text: string;
        html?: string;
        idempotencyKey?: string;
        attachments?: {
          filename: string;
          contentId?: string;
          disposition: string;
          content: string;
        }[];
      }
    ) => {
      state.captured.push(message);
      return { delivered: true, outcomes: [{ channel: "EMAIL", error: null }] };
    }
  ),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    ticket: {
      findMany: vi.fn(async () => state.tickets),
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
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        ticketType: { name: "Registration Event" },
        transfers: [],
      },
    ];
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

describe("deliverOrder — the QR travels in the email", () => {
  const SECRET = "s".repeat(64);
  let originalSecret: string | undefined;

  beforeEach(() => {
    state.captured = [];
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        ticketType: { name: "Registration Event" },
        transfers: [],
      },
    ];
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
    originalSecret = process.env.TICKET_SIGNING_SECRET;
    process.env.TICKET_SIGNING_SECRET = SECRET;
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.TICKET_SIGNING_SECRET;
    else process.env.TICKET_SIGNING_SECRET = originalSecret;
  });

  it("attaches the QR inline and references it by cid", async () => {
    const sent = await deliver(null);
    const attachments = sent.attachments ?? [];

    expect(attachments).toHaveLength(1);
    const qr = attachments[0];
    expect(qr.disposition).toBe("inline");
    expect(qr.contentId).toBeTruthy();

    // `cid:` and nothing else. A data: URI is the obvious alternative and Gmail strips it out
    // of <img> entirely — the image would silently vanish, with no broken-image icon to notice.
    expect(sent.html).toContain(`src="cid:${qr.contentId}"`);
    expect(sent.html).not.toContain("src=\"data:image");
  });

  it("sends a real PNG, not a placeholder", async () => {
    const qr = (await deliver(null)).attachments![0];
    const bytes = Buffer.from(qr.content, "base64");
    // PNG magic number. Guards against an encoding mistake that would ship a valid-looking
    // attachment containing nothing scannable.
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(bytes.length).toBeGreaterThan(200);
  });

  it("gives every ticket in one order its own content id", async () => {
    // The family-of-four bug: share a cid between parts and every <img> resolves to whichever
    // the client saw last, so four people get four copies of one person's code.
    state.tickets = [
      { id: "tkt_1", token: "tok_a", code: "EF-1-01", attendeeName: "A", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_b", code: "EF-1-02", attendeeName: "B", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_3", token: "tok_c", code: "EF-1-03", attendeeName: "C", ticketType: { name: "GA" }, transfers: [] },
    ];
    const sent = await deliver(null);
    const ids = (sent.attachments ?? []).map((a) => a.contentId);

    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(sent.html).toContain(`src="cid:${id}"`);
  });

  it("keeps the link as the fallback, in both parts", async () => {
    // An inline image can still be stripped by a corporate gateway or an unusual client. The
    // link is the durable ticket and must never be dropped in favour of the picture.
    const sent = await deliver(null);
    const url = "https://eventsforge.example.com/t/tok_abcdefghijklmnop";
    expect(sent.text).toContain(url);
    expect(sent.html).toContain(url);
  });

  it("still sends, without a QR, when signing is unconfigured", async () => {
    // Degrades to exactly the email that shipped before this feature. A missing QR must never
    // cost a paying buyer their ticket email.
    delete process.env.TICKET_SIGNING_SECRET;
    const sent = await deliver(null);

    expect(sent.attachments ?? []).toHaveLength(0);
    expect(sent.html).not.toContain("cid:");
    expect(sent.text).toContain("https://eventsforge.example.com/t/tok_abcdefghijklmnop");
  });

  it("carries the ticket label in alt text for a blocked image", async () => {
    // When images are off, alt text is what the attendee reads out at the door.
    const sent = await deliver(null);
    expect(sent.html).toContain("alt=\"QR code for Asha Menon");
  });

  it("omits the QR for a ticket that has changed hands", async () => {
    // The QR survives a transfer by design (it is keyed on the ticket id), so a copy sitting in
    // the previous holder's inbox keeps scanning. Mailing another one to the new holder would
    // add a second permanently-valid image, and every later resend another. Link only.
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_new",
        code: "EF-TEST01-01",
        attendeeName: "Rahul Iyer",
        ticketType: { name: "Registration Event" },
        transfers: [{ id: "xfer_1" }],
      },
    ];
    const sent = await deliver(null);

    expect(sent.attachments ?? []).toHaveLength(0);
    expect(sent.html).not.toContain("cid:");
    // The link is still there — it is the ticket.
    expect(sent.text).toContain("https://eventsforge.example.com/t/tok_new");
    // And the inconsistency is explained rather than left as a silent difference.
    expect(sent.html).toContain("was transferred");
  });

  it("drops the QR only from the transferred ticket in a mixed order", async () => {
    state.tickets = [
      { id: "tkt_1", token: "tok_a", code: "EF-1-01", attendeeName: "A", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_b", code: "EF-1-02", attendeeName: "B", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
      { id: "tkt_3", token: "tok_c", code: "EF-1-03", attendeeName: "C", ticketType: { name: "GA" }, transfers: [] },
    ];
    const sent = await deliver(null);

    // Two QRs for three tickets, and the missing one is the transferred one.
    expect(sent.attachments ?? []).toHaveLength(2);
    const ids = (sent.attachments ?? []).map((a) => a.filename);
    expect(ids.some((f) => f.includes("tkt_2"))).toBe(false);
    expect(sent.text).toContain("https://eventsforge.example.com/t/tok_b");
  });
});
