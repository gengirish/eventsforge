import { describe, expect, it } from "vitest";
import {
  SHARE_TICKET_LIMIT,
  whatsappClaimRejectedText,
  whatsappPaymentReceivedText,
  whatsappShareText,
  whatsappShareUrl,
  whatsappTicketShareUrl,
  type OrderStatusSubject,
  type TicketShareSubject,
} from "@/lib/whatsapp-share";

/**
 * Pure string builders, so these are cheap — but three of the properties below are the kind that
 * only ever fail in front of a real person:
 *
 *   - an event title containing `&`, which would close the `text` parameter early and drop the
 *     tail of the message (the ticket link) while still producing a link that opens WhatsApp;
 *   - a phone number that is not E.164, which must open the contact picker rather than a chat
 *     with whichever stranger a guessed country code lands on;
 *   - a large order, where the cap has to be *stated in the message* rather than silently eating
 *     the last few links.
 */

const ticket = (over: Partial<TicketShareSubject["tickets"][number]> = {}) => ({
  attendeeName: "Aditi Rao",
  tierName: "General",
  code: "HJS-2026-01",
  url: "https://events.example.com/t/tok_abc",
  ...over,
});

const subject = (over: Partial<TicketShareSubject> = {}): TicketShareSubject => ({
  eventTitle: "Hyderabad JS Meetup",
  when: "05/09/2026, 09:30 – 17:00 IST",
  place: "University of Hyderabad, Hyderabad",
  tickets: [ticket()],
  ...over,
});

describe("whatsappShareText", () => {
  it("leads with the event and carries the ticket link", () => {
    const text = whatsappShareText(subject())!;
    expect(text.split("\n")[0]).toBe("Ticket for Hyderabad JS Meetup");
    expect(text).toContain("05/09/2026, 09:30 – 17:00 IST");
    expect(text).toContain("University of Hyderabad, Hyderabad");
    expect(text).toContain("Aditi Rao · General · HJS-2026-01");
    expect(text).toContain("https://events.example.com/t/tok_abc");
  });

  it("omits the date and place lines rather than printing empty ones", () => {
    const text = whatsappShareText(subject({ when: null, place: "   " }))!;
    expect(text.split("\n").filter((l) => l === " " || l === "  ")).toHaveLength(0);
    expect(text.split("\n")[1]).toBe("");
    expect(text).toContain("Aditi Rao · General · HJS-2026-01");
  });

  it("counts the tickets in its own first line", () => {
    const text = whatsappShareText(
      subject({
        tickets: [ticket(), ticket({ code: "HJS-2026-02", url: "https://events.example.com/t/two" })],
      })
    )!;
    expect(text.split("\n")[0]).toBe("2 tickets for Hyderabad JS Meetup");
    expect(text).toContain("https://events.example.com/t/tok_abc");
    expect(text).toContain("https://events.example.com/t/two");
  });

  it("is null when there is nothing to send", () => {
    expect(whatsappShareText(subject({ tickets: [] }))).toBeNull();
  });

  it("caps the list and says so, instead of silently dropping the tail", () => {
    const many = Array.from({ length: SHARE_TICKET_LIMIT + 3 }, (_, i) =>
      ticket({ code: `HJS-2026-${i}`, url: `https://events.example.com/t/tok_${i}` })
    );
    const text = whatsappShareText(subject({ tickets: many }))!;

    expect(text).toContain(`${SHARE_TICKET_LIMIT + 3} tickets for`);
    expect(text).toContain("https://events.example.com/t/tok_0");
    expect(text).toContain(`https://events.example.com/t/tok_${SHARE_TICKET_LIMIT - 1}`);
    expect(text).not.toContain(`https://events.example.com/t/tok_${SHARE_TICKET_LIMIT}`);
    // The message names what it left out. A capped list that reads as complete is the failure.
    expect(text).toContain("3 more tickets on this order are not in this message.");
  });
});

describe("whatsappShareUrl", () => {
  it("percent-encodes the whole body, so an ampersand cannot truncate the message", () => {
    const text = whatsappShareText(subject({ eventTitle: "Rock & Roll Night" }))!;
    const url = whatsappShareUrl(text)!;

    // Exactly one query parameter, whatever the title contains.
    expect(url.split("?")[1].split("&")).toHaveLength(1);
    expect(url).toContain("Rock%20%26%20Roll%20Night");
    // And the link survives to the end of the encoded body.
    expect(decodeURIComponent(url.split("text=")[1])).toContain(
      "https://events.example.com/t/tok_abc"
    );
  });

  it("keeps newlines, which are what make the message readable", () => {
    const url = whatsappShareUrl("one\ntwo")!;
    expect(url).toBe("https://wa.me/?text=one%0Atwo");
  });

  it("addresses no chat at all when no phone is given", () => {
    expect(whatsappShareUrl("hi")).toBe("https://wa.me/?text=hi");
  });

  it("strips the plus from an E.164 number", () => {
    expect(whatsappShareUrl("hi", "+919876543210")).toBe("https://wa.me/919876543210?text=hi");
  });

  it("falls back to the contact picker rather than guessing a country code", () => {
    // A bare 10-digit Indian number is what a human types and what half the rows in the wild
    // hold. Prepending 91 here would open a chat with a real stranger and paste a ticket into
    // it, so anything that is not E.164 gets no recipient segment at all.
    for (const loose of ["9876543210", "98765 43210", "091-9876543210", "+0 9876543210", "  "]) {
      expect(whatsappShareUrl("hi", loose)).toBe("https://wa.me/?text=hi");
    }
  });

  it("is null when the body is blank", () => {
    expect(whatsappShareUrl("   ")).toBeNull();
  });
});

describe("whatsappTicketShareUrl", () => {
  it("propagates null from an empty subject", () => {
    expect(whatsappTicketShareUrl(subject({ tickets: [] }))).toBeNull();
  });

  it("builds a wa.me link addressed to the number it was given", () => {
    const url = whatsappTicketShareUrl(subject(), "+919876543210")!;
    expect(url.startsWith("https://wa.me/919876543210?text=")).toBe(true);
    expect(decodeURIComponent(url)).toContain("Hyderabad JS Meetup");
  });
});

const statusSubject = (over: Partial<OrderStatusSubject> = {}): OrderStatusSubject => ({
  eventTitle: "Hyderabad JS Meetup",
  reference: "HJS-2026-0042",
  amount: "₹499.00",
  ...over,
});

describe("whatsappPaymentReceivedText", () => {
  it("names the order, the amount and what happens next — and carries no link", () => {
    const text = whatsappPaymentReceivedText(statusSubject());
    expect(text).toContain("Hyderabad JS Meetup");
    expect(text).toContain("HJS-2026-0042");
    expect(text).toContain("₹499.00");
    expect(text).toContain("No ticket has");
    expect(text).not.toContain("http");
  });

  it("percent-encodes cleanly through whatsappShareUrl, ampersand and all", () => {
    const text = whatsappPaymentReceivedText(statusSubject({ eventTitle: "Rock & Roll Night" }));
    const url = whatsappShareUrl(text)!;
    expect(url.split("?")[1].split("&")).toHaveLength(1);
    expect(decodeURIComponent(url.split("text=")[1])).toContain("Rock & Roll Night");
  });
});

describe("whatsappClaimRejectedText", () => {
  it("names the order and the amount, and points back at the checkout tab rather than a link", () => {
    const text = whatsappClaimRejectedText(statusSubject());
    expect(text).toContain("Hyderabad JS Meetup");
    expect(text).toContain("HJS-2026-0042");
    expect(text).toContain("₹499.00");
    expect(text).toContain("submit it again");
    expect(text).not.toContain("http");
  });
});

describe("whatsappShareText — attendees' group link", () => {
  const GROUP = "https://chat.whatsapp.com/AbCdEfGh123";

  it("appends the group link after the ticket instructions", () => {
    const text = whatsappShareText(subject({ groupUrl: GROUP }))!;
    expect(text).toContain(GROUP);
    expect(text.indexOf(GROUP)).toBeGreaterThan(text.indexOf("Open the link to show"));
  });

  it("says nothing about a group when there is none", () => {
    for (const groupUrl of [undefined, null, "", "   "]) {
      expect(whatsappShareText(subject({ groupUrl }))).not.toContain("group");
    }
  });

  it("survives the URL round trip intact, query string and all", () => {
    const withQuery = `${GROUP}?a=1&b=2`;
    const href = whatsappTicketShareUrl(subject({ groupUrl: withQuery }))!;
    expect(decodeURIComponent(href.split("text=")[1])).toContain(withQuery);
  });
});
