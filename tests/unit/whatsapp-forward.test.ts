import { describe, expect, it } from "vitest";
import { groupByCurrentHolderPhone } from "@/lib/delivery-recipients";
import {
  buildOrderForwards,
  buildOrderStatusForward,
  type ForwardTicket,
  type StatusForwardInput,
} from "@/lib/whatsapp-forward";

/**
 * The organizer's manual forward, and the one thing it must never do.
 *
 * `claimTransfer()` rotates `Ticket.token` to kill the previous holder's link, so a message that
 * carries a transferred ticket's link to the buyer hands the new holder's live credential straight
 * back to the person the transfer took it from. Email learned that on a real order (CLAUDE.md,
 * "Ticket transfer"); a manual forward has no `NotificationLog` to notice it afterwards, so the
 * tests below assert the *absence* of a token as often as the presence of one.
 */

const BASE = "https://events.example.com";

const ticket = (over: Partial<ForwardTicket> = {}): ForwardTicket => ({
  id: "t1",
  code: "HJS-01",
  tierName: "General",
  token: "tok_one",
  attendeeName: "Ravi Kumar",
  attendeePhone: null,
  transferred: false,
  ...over,
});

const build = (
  tickets: ForwardTicket[],
  buyerPhone: string | null = "+919876543210",
  groupUrl: string | null = null
) =>
  buildOrderForwards({
    base: BASE,
    eventTitle: "Hyderabad JS Meetup",
    when: "05/09/2026, 09:30 – 17:00 IST",
    place: "University of Hyderabad, Hyderabad",
    groupUrl,
    buyer: { name: "Ravi Kumar", phone: buyerPhone },
    tickets,
  });

/** The decoded message body of a target, which is where the links actually live. */
const body = (href: string) => decodeURIComponent(href.split("text=")[1]);

describe("buildOrderForwards", () => {
  it("puts an untransferred order in one message addressed to the buyer", () => {
    const targets = build([ticket(), ticket({ id: "t2", code: "HJS-02", token: "tok_two" })]);

    expect(targets).toHaveLength(1);
    expect(targets[0].phone).toBe("+919876543210");
    expect(targets[0].isBuyer).toBe(true);
    expect(targets[0].kind).toBe("ticket");
    expect(targets[0].ticketCodes).toEqual(["HJS-01", "HJS-02"]);
    // The number reaches `wa.me` without its plus, and the links are both in the one body.
    expect(targets[0].href.startsWith("https://wa.me/919876543210?text=")).toBe(true);
    expect(body(targets[0].href)).toContain(`${BASE}/t/tok_one`);
    expect(body(targets[0].href)).toContain(`${BASE}/t/tok_two`);
  });

  it("never puts a transferred ticket's link in the buyer's message", () => {
    const targets = build([
      ticket(),
      ticket({
        id: "t2",
        code: "HJS-02",
        token: "tok_rotated",
        attendeeName: "Aditi Rao",
        attendeePhone: "+919000000002",
        transferred: true,
      }),
    ]);

    expect(targets).toHaveLength(2);

    const buyer = targets.find((t) => t.isBuyer)!;
    expect(buyer.ticketCodes).toEqual(["HJS-01"]);
    // The whole point. A rotated token in this body is the failure the email side already had.
    expect(body(buyer.href)).not.toContain("tok_rotated");

    const holder = targets.find((t) => !t.isBuyer)!;
    expect(holder.name).toBe("Aditi Rao");
    expect(holder.phone).toBe("+919000000002");
    expect(body(holder.href)).toContain(`${BASE}/t/tok_rotated`);
    expect(body(holder.href)).not.toContain("tok_one");
  });

  it("gives a holder with no number a picker link of their own, never a shared one", () => {
    const targets = build([
      ticket(),
      ticket({
        id: "t2",
        code: "HJS-02",
        token: "tok_a",
        attendeeName: "Aditi Rao",
        attendeePhone: null,
        transferred: true,
      }),
      ticket({
        id: "t3",
        code: "HJS-03",
        token: "tok_b",
        attendeeName: "Meera Iyer",
        attendeePhone: null,
        transferred: true,
      }),
    ]);

    // Buyer, plus one target per addressless holder — never one "unknown numbers" message, which
    // would put both rotated tokens in whichever chat the organizer picked.
    expect(targets).toHaveLength(3);
    const pickers = targets.filter((t) => t.phone === null);
    expect(pickers.map((t) => t.ticketCodes)).toEqual([["HJS-02"], ["HJS-03"]]);
    for (const picker of pickers) {
      expect(picker.href.startsWith("https://wa.me/?text=")).toBe(true);
    }
    expect(body(targets.find((t) => t.isBuyer)!.href)).not.toContain("tok_a");
  });

  it("falls back to a picker link when the buyer has no number on file", () => {
    const targets = build([ticket(), ticket({ id: "t2", code: "HJS-02", token: "tok_two" })], null);

    expect(targets).toHaveLength(1);
    expect(targets[0].isBuyer).toBe(true);
    expect(targets[0].phone).toBeNull();
    expect(targets[0].ticketCodes).toEqual(["HJS-01", "HJS-02"]);
    expect(targets[0].href.startsWith("https://wa.me/?text=")).toBe(true);
  });

  it("merges a ticket transferred back to the buyer's own number into one message", () => {
    const targets = build([
      ticket(),
      ticket({
        id: "t2",
        code: "HJS-02",
        token: "tok_back",
        attendeeName: "Ravi Kumar",
        // Same number, formatted the way a human types it.
        attendeePhone: "+91 98765 43210",
        transferred: true,
      }),
    ]);

    expect(targets).toHaveLength(1);
    expect(targets[0].ticketCodes).toEqual(["HJS-01", "HJS-02"]);
  });

  it("carries the event, date and place into every message", () => {
    const [target] = build([ticket()]);
    const text = body(target.href);
    expect(text).toContain("Hyderabad JS Meetup");
    expect(text).toContain("05/09/2026, 09:30 – 17:00 IST");
    expect(text).toContain("University of Hyderabad, Hyderabad");
    expect(text).toContain("Ravi Kumar · General · HJS-01");
  });

  it("is empty for an order with no tickets", () => {
    expect(build([])).toEqual([]);
  });
});

describe("groupByCurrentHolderPhone", () => {
  const held = (over: Partial<{ id: string; attendeeName: string; attendeePhone: string | null; transferred: boolean }> = {}) => ({
    id: "t1",
    attendeeName: "Ravi Kumar",
    attendeePhone: null,
    transferred: false,
    ...over,
  });

  it("names the buyer's group after the buyer, not after an attendee on the ticket", () => {
    const { groups } = groupByCurrentHolderPhone(
      [held({ attendeeName: "Someone Else", attendeePhone: "+919000000009" })],
      { name: "Ravi Kumar", phone: "+919876543210" }
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ name: "Ravi Kumar", phone: "+919876543210", isBuyer: true });
  });

  it("does not infer a country code, so a bare number stays its own group", () => {
    const { groups } = groupByCurrentHolderPhone(
      [
        held(),
        held({ id: "t2", attendeeName: "Aditi Rao", attendeePhone: "9876543210", transferred: true }),
      ],
      { name: "Ravi Kumar", phone: "+919876543210" }
    );
    // Two groups: assuming +91 would merge two people whenever the assumption is wrong.
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.isBuyer)).toEqual([true, false]);
  });

  it("orphans untransferred tickets when the buyer has no number, rather than dropping them", () => {
    const { groups, orphans } = groupByCurrentHolderPhone([held(), held({ id: "t2" })], {
      name: "Ravi Kumar",
      phone: null,
    });
    expect(groups).toEqual([]);
    expect(orphans.map((t) => t.id)).toEqual(["t1", "t2"]);
  });
});

describe("buildOrderStatusForward", () => {
  const statusInput = (over: Partial<StatusForwardInput> = {}): StatusForwardInput => ({
    eventTitle: "Hyderabad JS Meetup",
    reference: "HJS-2026-0042",
    amount: "₹499.00",
    buyer: { name: "Ravi Kumar", phone: "+919876543210" },
    ...over,
  });

  it("addresses exactly one target, the buyer, for a payment-received message", () => {
    const targets = buildOrderStatusForward("payment-received", statusInput());

    expect(targets).toHaveLength(1);
    expect(targets[0].isBuyer).toBe(true);
    expect(targets[0].name).toBe("Ravi Kumar");
    expect(targets[0].phone).toBe("+919876543210");
    expect(targets[0].kind).toBe("payment-received");
    // No ticket exists yet on this rail, so nothing to enumerate.
    expect(targets[0].ticketCodes).toEqual([]);
    expect(body(targets[0].href)).toContain("Payment received");
    expect(body(targets[0].href)).toContain("HJS-2026-0042");
  });

  it("addresses exactly one target, the buyer, for a claim-rejected message", () => {
    const targets = buildOrderStatusForward("claim-rejected", statusInput());

    expect(targets).toHaveLength(1);
    expect(targets[0].isBuyer).toBe(true);
    expect(targets[0].kind).toBe("claim-rejected");
    expect(targets[0].ticketCodes).toEqual([]);
    expect(body(targets[0].href)).toContain("couldn't match");
  });

  it("never puts a token or a /t/ link in either status message", () => {
    for (const kind of ["payment-received", "claim-rejected"] as const) {
      const [target] = buildOrderStatusForward(kind, statusInput());
      expect(body(target.href)).not.toContain("/t/");
      expect(body(target.href)).not.toContain("http");
    }
  });

  it("falls back to a picker link when the buyer has no number, same as the ticket rail", () => {
    const [target] = buildOrderStatusForward(
      "payment-received",
      statusInput({ buyer: { name: "Ravi Kumar", phone: null } })
    );
    expect(target.phone).toBeNull();
    expect(target.href.startsWith("https://wa.me/?text=")).toBe(true);
  });

  it("percent-encodes the whole body, so an ampersand in the event title cannot truncate it", () => {
    const [target] = buildOrderStatusForward(
      "payment-received",
      statusInput({ eventTitle: "Rock & Roll Night" })
    );
    expect(target.href.split("?")[1].split("&")).toHaveLength(1);
    expect(body(target.href)).toContain("Rock & Roll Night");
  });
});

describe("buildOrderForwards — attendees' group link", () => {
  const GROUP = "https://chat.whatsapp.com/AbCdEfGh123";

  it("carries the group link to every current holder, the new one included", () => {
    const targets = build(
      [
        ticket(),
        ticket({
          id: "t2",
          code: "HJS-02",
          token: "tok_two",
          attendeeName: "Meera Iyer",
          attendeePhone: "+919800000002",
          transferred: true,
        }),
      ],
      "+919876543210",
      GROUP
    );
    expect(targets).toHaveLength(2);
    for (const t of targets) expect(body(t.href)).toContain(GROUP);
  });

  it("leaves the message unchanged when the event has no link", () => {
    const [target] = build([ticket()]);
    expect(body(target.href)).not.toContain("group");
  });
});
