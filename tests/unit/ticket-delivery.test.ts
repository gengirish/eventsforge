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
  /** Meal coupons the fake Prisma should return. Empty unless a case opts in. */
  mealCoupons: [] as { id: string; code: string; ticketId: string }[],
  captured: [] as {
    /** Who `notify()` was asked to send to — the assertion the transfer tests turn on. */
    to: string;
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
      attendeeEmail: "asha@example.com",
      ticketType: { name: "Registration Event" },
      transfers: [],
    },
  ] as {
    id: string;
    token: string;
    code: string;
    attendeeName: string;
    attendeeEmail: string | null;
    ticketType: { name: string };
    transfers: { id: string }[];
  }[],
  /** The event `deliverOrder()` reads. Overridable per test; reset in each suite's `beforeEach`. */
  event: {
    title: "Alumni Meetup",
    slug: "alumni-meetup",
    startsAt: new Date("2026-08-08T08:30:00.000Z"),
    timezone: "Asia/Kolkata",
    venueName: "University of Hyderabad" as string | null,
    venueAddress: null as string | null,
    city: null as string | null,
    state: null as string | null,
    pincode: null as string | null,
    latitude: null as number | null,
    longitude: null as number | null,
    attendeeGroupUrl: null as string | null,
    isOnline: false,
  },
}));

/** A fresh copy of the default event fixture, for a test that wants to override a few fields. */
function defaultEvent() {
  return {
    title: "Alumni Meetup",
    slug: "alumni-meetup",
    startsAt: new Date("2026-08-08T08:30:00.000Z"),
    timezone: "Asia/Kolkata",
    venueName: "University of Hyderabad" as string | null,
    venueAddress: null as string | null,
    city: null as string | null,
    state: null as string | null,
    pincode: null as string | null,
    latitude: null as number | null,
    longitude: null as number | null,
    attendeeGroupUrl: null as string | null,
    isOnline: false,
  };
}

/*
 * The WhatsApp outbox is its own module with its own tests (whatsapp-outbox.test.ts, real Postgres).
 * Here it is only the one call `deliverOrder()` makes — mocked, so this file stays a pure unit test
 * and asserts that the call happens once, on the order, and never for a link that cannot be served.
 */
const whatsapp = vi.hoisted(() => ({ scheduleOrderWhatsApp: vi.fn() }));
vi.mock("@/lib/whatsapp-outbox", () => whatsapp);

/* Minting is receipts.test.ts's subject. Here: which email carries the link, and which never does. */
const receipts = vi.hoisted(() => ({
  ensureReceiptToken: vi.fn(async (): Promise<string | null> => "rcpt_token_abcdef"),
}));
vi.mock("@/lib/receipts", () => receipts);

vi.mock("@/lib/notifications", () => ({
  notify: vi.fn(
    async (
      recipient: { email: string },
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
      state.captured.push({ ...message, to: recipient.email });
      return { delivered: true, outcomes: [{ channel: "EMAIL", error: null }] };
    }
  ),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    ticket: {
      findMany: vi.fn(async () => state.tickets),
    },
    // `deliverOrder()` looks up meal coupons to decide whether a second QR belongs in the email.
    // Empty by default so every pre-existing case in this file describes an order with no meal —
    // which is what they were written against. A case that wants one pushes onto
    // `state.mealCoupons` first.
    mealCoupon: {
      findMany: vi.fn(async () =>
        state.mealCoupons.filter((c) => state.tickets.some((t) => t.id === c.ticketId))
      ),
    },
    event: {
      findUnique: vi.fn(async () => state.event),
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

/** Every email one call produced, for the cases where the answer is "how many, and to whom". */
async function deliverAll(resendAt: Date | null) {
  const { deliverOrder } = await import("@/lib/ticket-delivery");
  const before = state.captured.length;
  const outcome = await deliverOrder(ctx(resendAt));
  return { outcome, sent: state.captured.slice(before) };
}

describe("deliverOrder — resend and the idempotency key", () => {
  beforeEach(() => {
    state.captured = [];
    state.event = defaultEvent();
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        attendeeEmail: "asha@example.com",
        ticketType: { name: "Registration Event" },
        transfers: [],
      },
    ];
    // The localhost guard is unconditional and would refuse to compose anything otherwise.
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
  });

  it(
    "keys every send on the order id",
    async () => {
      const first = await deliver(null);
      expect(first.idempotencyKey).toMatch(new RegExp(`^order-${ORDER_ID}-[0-9a-f]{16}$`));
    },
    // Generous, because this is the first test in the file and pays for the module graph plus
    // the first QR render. Measured between 0.5s and 2.2s on an idle machine; it has already
    // tripped the 5s default once under concurrent build load. The test is not slow, its
    // start-up cost is variable, and a flaky red here would train people to re-run CI.
    30_000
  );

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
    state.event = defaultEvent();
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        attendeeEmail: "asha@example.com",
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
      { id: "tkt_1", token: "tok_a", code: "EF-1-01", attendeeName: "A", attendeeEmail: "a@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_b", code: "EF-1-02", attendeeName: "B", attendeeEmail: "b@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_3", token: "tok_c", code: "EF-1-03", attendeeName: "C", attendeeEmail: "c@example.com", ticketType: { name: "GA" }, transfers: [] },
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
    // "Entry", not a bare "QR code": an order can now carry a second QR for a meal coupon, and
    // with images off the alt text is the only thing telling the attendee which one they are
    // being asked for. `meal-coupons` added the distinction; this assertion pins it.
    expect(sent.html).toContain("alt=\"Entry QR code for Asha Menon");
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
        attendeeEmail: "rahul@example.com",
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
      { id: "tkt_1", token: "tok_a", code: "EF-1-01", attendeeName: "A", attendeeEmail: "a@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_b", code: "EF-1-02", attendeeName: "B", attendeeEmail: "newholder@example.com", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
      { id: "tkt_3", token: "tok_c", code: "EF-1-03", attendeeName: "C", attendeeEmail: "c@example.com", ticketType: { name: "GA" }, transfers: [] },
    ];
    const { sent } = await deliverAll(null);

    // The buyer keeps the two they still hold, with a QR each.
    const toBuyer = sent.find((m) => m.to === "asha@example.com")!;
    const ids = (toBuyer.attachments ?? []).map((a) => a.filename);
    expect(ids).toHaveLength(2);
    expect(ids.some((f) => f.includes("tkt_2"))).toBe(false);

    // The transferred one goes to its new holder, link only.
    const toHolder = sent.find((m) => m.to === "newholder@example.com")!;
    expect(toHolder.attachments ?? []).toHaveLength(0);
    expect(toHolder.text).toContain("https://eventsforge.example.com/t/tok_b");
  });
});

/**
 * Where a ticket email goes after the ticket changes hands.
 *
 * `claimTransfer()` rotates `Ticket.token` for one reason: to kill the previous holder's link. The
 * ticket email is built out of `/t/{token}` — so a send that still treats the order as one message
 * to `Order.buyerEmail` mails the new holder's fresh bearer credential back to the person the
 * transfer just took it from, and does it again on every press of "Resend".
 *
 * These tests are the whole reason `groupByCurrentHolder` exists. The failure they prevent is
 * silent from the dashboard: the send succeeds, `deliveredAt` updates, and the only sign is that
 * the wrong person can still walk in.
 */
describe("deliverOrder — a transferred ticket follows its holder", () => {
  beforeEach(() => {
    state.captured = [];
    state.event = defaultEvent();
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
  });

  it("sends a fully transferred order to the new holder and not to the buyer", async () => {
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_rotated",
        code: "EF-TEST01-01",
        attendeeName: "Rahul Iyer",
        attendeeEmail: "rahul@example.com",
        ticketType: { name: "Registration Event" },
        transfers: [{ id: "xfer_1" }],
      },
    ];

    const { outcome, sent } = await deliverAll(null);

    expect(outcome.ok).toBe(true);
    expect(sent.map((m) => m.to)).toEqual(["rahul@example.com"]);
    // The buyer is the previous holder here. Nothing at all should reach them.
    expect(sent.some((m) => m.to === "asha@example.com")).toBe(false);
    if (outcome.ok) expect(outcome.recipients).toEqual(["rahul@example.com"]);
  });

  it("never puts the rotated token in the previous holder's copy", async () => {
    // The specific leak. The buyer's email must not contain the link the transfer revoked from
    // them — asserting on the *absence* of the token, because that is what an attacker would use.
    state.tickets = [
      { id: "tkt_1", token: "tok_mine", code: "EF-1-01", attendeeName: "Asha Menon", attendeeEmail: "asha@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_rotated", code: "EF-1-02", attendeeName: "Rahul Iyer", attendeeEmail: "rahul@example.com", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
    ];

    const { sent } = await deliverAll(null);
    const toBuyer = sent.find((m) => m.to === "asha@example.com")!;

    expect(toBuyer.text).not.toContain("tok_rotated");
    expect(toBuyer.html).not.toContain("tok_rotated");
    // And they keep what is still theirs.
    expect(toBuyer.text).toContain("https://eventsforge.example.com/t/tok_mine");
  });

  it("greets each holder by their own name", async () => {
    state.tickets = [
      { id: "tkt_1", token: "tok_mine", code: "EF-1-01", attendeeName: "Asha Menon", attendeeEmail: "asha@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_rotated", code: "EF-1-02", attendeeName: "Rahul Iyer", attendeeEmail: "rahul@example.com", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
    ];

    const { sent } = await deliverAll(null);

    expect(sent.find((m) => m.to === "asha@example.com")!.text).toContain("Hi Asha Menon,");
    expect(sent.find((m) => m.to === "rahul@example.com")!.text).toContain("Hi Rahul Iyer,");
  });

  it("keeps a family order as one email when nobody has transferred anything", async () => {
    /*
     * The property this must not break. A buyer can enter a different address per attendee at
     * checkout, and those land on the ticket rows — but they are not separate recipients, or a
     * family of four gets four emails and the sender earns a spam complaint. Only a hand-over
     * splits the send.
     */
    state.tickets = [
      { id: "tkt_1", token: "tok_a", code: "EF-1-01", attendeeName: "A", attendeeEmail: "a@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_b", code: "EF-1-02", attendeeName: "B", attendeeEmail: "b@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_3", token: "tok_c", code: "EF-1-03", attendeeName: "C", attendeeEmail: null, ticketType: { name: "GA" }, transfers: [] },
    ];

    const { sent } = await deliverAll(null);

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("asha@example.com");
    for (const token of ["tok_a", "tok_b", "tok_c"]) {
      expect(sent[0].text).toContain(`https://eventsforge.example.com/t/${token}`);
    }
  });

  it("does not quote the order total to somebody who was handed a ticket", async () => {
    state.tickets = [
      { id: "tkt_1", token: "tok_mine", code: "EF-1-01", attendeeName: "Asha Menon", attendeeEmail: "asha@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_rotated", code: "EF-1-02", attendeeName: "Rahul Iyer", attendeeEmail: "rahul@example.com", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
    ];

    const { sent } = await deliverAll(null);

    expect(sent.find((m) => m.to === "asha@example.com")!.text).toContain("Paid:");
    expect(sent.find((m) => m.to === "rahul@example.com")!.text).not.toContain("Paid:");
  });

  it("gives the two emails different idempotency keys", async () => {
    // Same order id on both. If the key did not vary by recipient and body, AgentMail would treat
    // the second as a duplicate of the first and one holder would silently get nothing.
    state.tickets = [
      { id: "tkt_1", token: "tok_mine", code: "EF-1-01", attendeeName: "Asha Menon", attendeeEmail: "asha@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_rotated", code: "EF-1-02", attendeeName: "Rahul Iyer", attendeeEmail: "rahul@example.com", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
    ];

    const { sent } = await deliverAll(null);
    const keys = sent.map((m) => m.idempotencyKey);

    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(new RegExp(`^order-${ORDER_ID}-[0-9a-f]{16}$`));
  });

  it("merges a ticket handed back to the buyer's own address into one email", async () => {
    state.tickets = [
      { id: "tkt_1", token: "tok_mine", code: "EF-1-01", attendeeName: "Asha Menon", attendeeEmail: "asha@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_back", code: "EF-1-02", attendeeName: "Asha Menon", attendeeEmail: "ASHA@example.com", ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
    ];

    const { sent } = await deliverAll(null);

    // One inbox, one email — the case differs, the person does not.
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("https://eventsforge.example.com/t/tok_back");
  });

  it("fails the delivery rather than mailing a holderless ticket to the buyer", async () => {
    /*
     * Unreachable through `claimTransfer()`, which writes `attendeeEmail` from a required address
     * in the same statement that moves the ticket. Pinned anyway, because the tempting fallback —
     * "no holder, send it to the buyer" — is precisely the leak this whole change removes.
     */
    state.tickets = [
      { id: "tkt_1", token: "tok_mine", code: "EF-1-01", attendeeName: "Asha Menon", attendeeEmail: "asha@example.com", ticketType: { name: "GA" }, transfers: [] },
      { id: "tkt_2", token: "tok_orphan", code: "EF-1-02", attendeeName: "Nobody", attendeeEmail: null, ticketType: { name: "GA" }, transfers: [{ id: "x" }] },
    ];

    const { outcome, sent } = await deliverAll(null);

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toContain("tkt_2");
    // The buyer still got their own ticket, and did not get the orphan.
    expect(sent.map((m) => m.to)).toEqual(["asha@example.com"]);
    expect(sent[0].text).not.toContain("tok_orphan");
  });
});

/**
 * "Get directions", the link an attendee actually taps at 6pm on the day. `deliverOrder()` calls
 * the same keyless `mapsDirectionsUrl()` that `/e/[slug]` and `/t/[token]` already render, so
 * there is nothing to unit-test about the URL's own construction here — only that this caller
 * passes it the right `MapPlace` and, critically, that it prints *nothing* rather than a link with
 * an empty `destination=` when there is nothing locatable.
 */
describe("deliverOrder — Get directions", () => {
  beforeEach(() => {
    state.captured = [];
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        attendeeEmail: "asha@example.com",
        ticketType: { name: "Registration Event" },
        transfers: [],
      },
    ];
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
    state.event = defaultEvent();
  });

  it("builds the directions link from coordinates when the event has a pin", async () => {
    state.event = {
      ...defaultEvent(),
      venueName: "University of Hyderabad",
      latitude: 17.385,
      longitude: 78.4867,
    };

    const sent = await deliver(null);

    const url = "https://www.google.com/maps/dir/?api=1&destination=17.385%2C78.4867";
    expect(sent.text).toContain(`Get directions: ${url}`);
    // The HTML body escapes `&` to `&amp;` in the attribute, same as every other `esc()`'d href.
    expect(sent.html).toContain(`href="${url.replace("&", "&amp;")}"`);
  });

  it("falls back to the address text when there is no pin", async () => {
    state.event = {
      ...defaultEvent(),
      venueName: "University of Hyderabad",
      venueAddress: "Gachibowli",
      city: "hyderabad",
      pincode: "500046",
    };

    const sent = await deliver(null);

    // Built from venueQuery() — coordinates absent, so it falls through to the joined text.
    // Not asserting the exact encoded string (that belongs to maps.ts's own tests); just that a
    // real, non-empty destination made it through built from the address fields.
    expect(sent.text).toMatch(/Get directions: https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=\S+/);
    const match = sent.text.match(/destination=(\S+)/)!;
    const destination = decodeURIComponent(match[1]);
    expect(destination).toContain("Gachibowli");
    // The city slug is resolved to its display label ("Hyderabad"), never leaked as the raw slug.
    expect(destination).toContain("Hyderabad");
    expect(destination).not.toContain(", hyderabad");
  });

  it("prints no directions line at all for an online event", async () => {
    state.event = {
      ...defaultEvent(),
      isOnline: true,
      venueName: null,
      latitude: 17.385,
      longitude: 78.4867,
    };

    const sent = await deliver(null);

    expect(sent.text).not.toContain("Get directions");
    expect(sent.html).not.toContain("Get directions");
    expect(sent.html).not.toContain("maps/dir");
  });

  it("prints no directions line, and no empty-destination URL, when nothing is locatable", async () => {
    state.event = {
      ...defaultEvent(),
      venueName: null,
      venueAddress: null,
      city: null,
      state: null,
      pincode: null,
      latitude: null,
      longitude: null,
    };

    const sent = await deliver(null);

    expect(sent.text).not.toContain("Get directions");
    expect(sent.html).not.toContain("Get directions");
    expect(sent.html).not.toContain("maps/dir");
    expect(sent.text).not.toContain("destination=");
    expect(sent.html).not.toContain("destination=");
    // The plain "Where: Venue to be announced" line still ships — only the link is missing.
    expect(sent.text).toContain("Where: Venue to be announced");
  });
});

describe("deliverOrder — the attendees' group link", () => {
  const GROUP = "https://chat.whatsapp.com/AbCdEfGh123?x=1&y=2";

  beforeEach(() => {
    state.captured = [];
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        attendeeEmail: "asha@example.com",
        ticketType: { name: "Registration Event" },
        transfers: [],
      },
    ];
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
    state.event = defaultEvent();
  });

  it("puts the link in both parts when the organizer set one", async () => {
    state.event = { ...defaultEvent(), attendeeGroupUrl: GROUP };

    const sent = await deliver(null);

    expect(sent.text).toContain(GROUP);
    // Escaped in the attribute like every other href in this email — an unescaped `&` is how an
    // organizer-typed URL would break out of it.
    expect(sent.html).toContain(`href="${GROUP.replace("&", "&amp;")}"`);
    expect(sent.html).toContain("Join the attendees");
  });

  it("prints nothing about a group when there is no link", async () => {
    const sent = await deliver(null);

    expect(sent.text).not.toContain("attendees' group");
    expect(sent.html).not.toContain("Join the attendees");
  });

  it("reaches a new holder too, since they are the one attending", async () => {
    state.event = { ...defaultEvent(), attendeeGroupUrl: GROUP };
    state.tickets = [
      {
        ...state.tickets[0],
        attendeeName: "Ravi Kumar",
        attendeeEmail: "ravi@example.com",
        transfers: [{ id: "tr_1" }],
      },
    ];

    const sent = await deliver(null);

    expect(sent.text).toContain(GROUP);
  });
});

describe("deliverOrder — the WhatsApp hand-off", () => {
  beforeEach(() => {
    state.captured = [];
    state.event = defaultEvent();
    state.tickets = [
      {
        id: "tkt_1",
        token: "tok_abcdefghijklmnop",
        code: "EF-TEST01-01",
        attendeeName: "Asha Menon",
        attendeeEmail: "asha@example.com",
        ticketType: { name: "Registration Event" },
        transfers: [],
      },
    ];
    whatsapp.scheduleOrderWhatsApp.mockClear();
  });

  it("hands the order to the outbox exactly once, without waiting on it", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
    await deliver(null);
    expect(whatsapp.scheduleOrderWhatsApp).toHaveBeenCalledTimes(1);
    expect(whatsapp.scheduleOrderWhatsApp).toHaveBeenCalledWith(ORDER_ID);
    // A synchronous call that returns nothing to await: the payment path cannot be held up by it.
    expect(whatsapp.scheduleOrderWhatsApp.mock.results[0]?.value).toBeUndefined();
  });

  it("never hands over an order whose ticket links would point at localhost", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    const { deliverOrder } = await import("@/lib/ticket-delivery");
    const outcome = await deliverOrder(ctx(null));
    expect(outcome.ok).toBe(false);
    expect(whatsapp.scheduleOrderWhatsApp).not.toHaveBeenCalled();
  });
});

describe("deliverOrder — the payment receipt link", () => {
  const RECEIPT_URL = "https://eventsforge.example.com/receipt/rcpt_token_abcdef";
  const mine = {
    id: "tkt_1",
    token: "tok_mine",
    code: "EF-1-01",
    attendeeName: "Asha Menon",
    attendeeEmail: "asha@example.com",
    ticketType: { name: "GA" },
    transfers: [] as { id: string }[],
  };
  const handedOn = {
    ...mine,
    id: "tkt_2",
    token: "tok_rotated",
    code: "EF-1-02",
    attendeeName: "Rahul Iyer",
    attendeeEmail: "rahul@example.com",
    transfers: [{ id: "x" }],
  };

  beforeEach(() => {
    state.captured = [];
    state.event = defaultEvent();
    state.tickets = [mine];
    receipts.ensureReceiptToken.mockClear();
    process.env.NEXT_PUBLIC_APP_URL = "https://eventsforge.example.com";
  });

  it("puts the link in both halves of the buyer's email", async () => {
    const sent = await deliver(null);
    expect(sent.text).toContain(`Payment receipt: ${RECEIPT_URL}`);
    expect(sent.html).toContain(`href="${RECEIPT_URL}"`);
  });

  it("never sends it to somebody a ticket was handed on to", async () => {
    // The reason the receipt has its own token: a new holder must not learn what the buyer paid.
    state.tickets = [mine, handedOn];
    const { sent } = await deliverAll(null);
    const toNewHolder = sent.find((m) => m.to === "rahul@example.com")!;
    expect(toNewHolder.text).not.toContain("/receipt/");
    expect(toNewHolder.html).not.toContain("/receipt/");
    expect(sent.find((m) => m.to === "asha@example.com")!.text).toContain(RECEIPT_URL);
  });

  it("does not mint one when the buyer is not being emailed at all", async () => {
    state.tickets = [handedOn];
    await deliverAll(null);
    expect(receipts.ensureReceiptToken).not.toHaveBeenCalled();
  });

  it("leaves it out of a free order's email", async () => {
    const { deliverOrder } = await import("@/lib/ticket-delivery");
    await deliverOrder({ ...ctx(null), totalPaise: 0 });
    expect(receipts.ensureReceiptToken).not.toHaveBeenCalled();
    expect(state.captured[0].text).not.toContain("/receipt/");
  });

  it("still sends the tickets when no receipt link could be issued", async () => {
    receipts.ensureReceiptToken.mockResolvedValueOnce(null);
    const sent = await deliver(null);
    expect(sent.text).toContain("/t/tok_mine");
    expect(sent.text).not.toContain("/receipt/");
    expect(sent.html).not.toContain("/receipt/");
  });
});
