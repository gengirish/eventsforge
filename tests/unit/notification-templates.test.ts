import { describe, expect, it } from "vitest";
import { templateVariableSchema } from "@/lib/omnly/client";
import {
  bookingConfirmedTemplate,
  describeScheduleChange,
  describeScheduleEdit,
  eventCancelledTemplate,
  eventReminderTemplate,
  eventUpdatedTemplate,
  formatTemplateAmount,
  formatTemplateDateTime,
  formatTemplateTime,
  organiserNewBookingTemplate,
  REFUND_LINE_FREE,
  REFUND_LINE_PAID,
  templateValue,
  type TemplateEvent,
  type TemplateMessage,
} from "@/lib/notification-templates";

/**
 * `src/lib/notification-templates.ts` — the variable order of each WhatsApp template.
 *
 * The order is the contract with the template text approved in Omnly. A builder that swapped two
 * positions would still produce eight valid strings, Omnly would accept them, and the buyer would
 * read their venue under "Date:". So each test asserts every position by value, not by count.
 */

/** 20:00 UTC on 10 March is 01:30 IST on 11 March — the date itself crosses the boundary. */
const LATE_UTC = new Date("2027-03-10T20:00:00.000Z");

const EVENT: TemplateEvent = {
  title: "Sunburn Hyderabad",
  startsAt: LATE_UTC,
  timezone: "Asia/Kolkata",
  isOnline: false,
  venueName: "HITEX Grounds",
  city: "hyderabad",
};

function expectSendable(message: TemplateMessage, count: number) {
  const keys = Object.keys(message.bodyValues);
  expect(keys).toEqual(Array.from({ length: count }, (_, i) => String(i + 1)));
  for (const value of Object.values(message.bodyValues)) {
    expect(templateVariableSchema.safeParse(value).success, `not sendable: ${JSON.stringify(value)}`).toBe(true);
  }
}

describe("formatting", () => {
  it("renders the event's own zone across the UTC/IST date boundary", () => {
    expect(formatTemplateDateTime(LATE_UTC, "Asia/Kolkata")).toBe("11/03/2027, 01:30 AM IST");
  });

  it("is twelve-hour and zero-padded", () => {
    expect(formatTemplateTime(new Date("2027-03-10T13:35:00.000Z"), "Asia/Kolkata")).toBe("07:05 PM IST");
    expect(formatTemplateTime(new Date("2027-03-10T06:30:00.000Z"), "Asia/Kolkata")).toBe("12:00 PM IST");
    expect(formatTemplateTime(new Date("2027-03-09T18:30:00.000Z"), "Asia/Kolkata")).toBe("12:00 AM IST");
  });

  it("uses Indian grouping for money, and says Free for nothing", () => {
    expect(formatTemplateAmount(12_500_000)).toBe("₹1,25,000.00");
    expect(formatTemplateAmount(69_900)).toBe("₹699.00");
    expect(formatTemplateAmount(0)).toBe("Free");
  });

  it("templateValue flattens newlines, tabs and long space runs, and never returns empty", () => {
    expect(templateValue("Line one\nLine two\tand\r\nthree", "x")).toBe("Line one Line two and three");
    expect(templateValue("a      b", "x")).toBe("a b");
    expect(templateValue("   ", "fallback")).toBe("fallback");
    expect(templateValue(null, "fallback")).toBe("fallback");
    expect(templateValue("x".repeat(500), "f", 50)).toHaveLength(50);
  });
});

describe("ef_booking_confirmed — 8 variables + URL button", () => {
  it("puts every value in its template position", () => {
    const message = bookingConfirmedTemplate({
      buyerName: "Asha",
      event: EVENT,
      ticket: { token: "tok_abc", code: "EF-8KQ2M4-01", tierName: "General" },
      position: 2,
      ticketCount: 3,
      reference: "EF-8KQ2M4",
      totalPaise: 12_500_000,
    });
    expect(message.bodyValues).toEqual({
      "1": "Asha",
      "2": "Sunburn Hyderabad",
      "3": "11/03/2027",
      "4": "01:30 AM IST",
      "5": "HITEX Grounds, Hyderabad",
      "6": "General (EF-8KQ2M4-01), 2 of 3",
      "7": "EF-8KQ2M4",
      "8": "₹1,25,000.00",
    });
    expect(message.buttonParamValue).toBe("tok_abc");
    expectSendable(message, 8);
  });

  it("a single ticket drops the 'of n', and a hostile title still produces a sendable message", () => {
    const message = bookingConfirmedTemplate({
      buyerName: "  ",
      event: { ...EVENT, title: "Fest\n\n2026     LIVE\t!", isOnline: true },
      ticket: { token: "t", code: "EF-1-01", tierName: "VIP" },
      position: 1,
      ticketCount: 1,
      reference: "EF-1",
      totalPaise: 0,
    });
    expect(message.bodyValues["1"]).toBe("there");
    expect(message.bodyValues["2"]).toBe("Fest 2026 LIVE !");
    expect(message.bodyValues["5"]).toBe("Online");
    expect(message.bodyValues["6"]).toBe("VIP (EF-1-01)");
    expect(message.bodyValues["8"]).toBe("Free");
    expectSendable(message, 8);
  });

  it("an unknown venue reads 'To be announced', not an empty parameter", () => {
    const message = bookingConfirmedTemplate({
      buyerName: "A",
      event: { ...EVENT, venueName: null, city: null },
      ticket: { token: "t", code: "C", tierName: "T" },
      position: 1,
      ticketCount: 1,
      reference: "R",
      totalPaise: 100,
    });
    expect(message.bodyValues["5"]).toBe("To be announced");
  });
});

describe("ef_event_reminder — 6 variables", () => {
  it("puts every value in its template position", () => {
    const message = eventReminderTemplate({ buyerName: "Asha", event: EVENT, reference: "EF-8KQ2M4" });
    expect(message.bodyValues).toEqual({
      "1": "Asha",
      "2": "Sunburn Hyderabad",
      "3": "11/03/2027",
      "4": "01:30 AM IST",
      "5": "HITEX Grounds, Hyderabad",
      "6": "EF-8KQ2M4",
    });
    expect(message.buttonParamValue).toBeUndefined();
    expectSendable(message, 6);
  });
});

describe("ef_event_updated — 6 variables", () => {
  it("puts every value in its template position", () => {
    const message = eventUpdatedTemplate({
      buyerName: "Asha",
      event: EVENT,
      reference: "EF-8KQ2M4",
      change: { time: true, venue: true },
    });
    expect(message.bodyValues).toEqual({
      "1": "Asha",
      "2": "Sunburn Hyderabad",
      "3": "EF-8KQ2M4",
      "4": "The organiser has changed the date, time and venue.",
      "5": "11/03/2027, 01:30 AM IST",
      "6": "HITEX Grounds, Hyderabad",
    });
    expectSendable(message, 6);
  });

  it("says what changed", () => {
    expect(describeScheduleChange({ time: true, venue: false })).toBe("The organiser has changed the date and time.");
    expect(describeScheduleChange({ time: false, venue: true })).toBe("The organiser has changed the venue.");
  });
});

describe("ef_event_cancelled — 5 variables", () => {
  it("puts every value in its template position, with the refund line for a paid booking", () => {
    const message = eventCancelledTemplate({ buyerName: "Asha", event: EVENT, reference: "EF-8KQ2M4", totalPaise: 69_900 });
    expect(message.bodyValues).toEqual({
      "1": "Asha",
      "2": "Sunburn Hyderabad",
      "3": "11/03/2027",
      "4": "EF-8KQ2M4",
      "5": REFUND_LINE_PAID,
    });
    expectSendable(message, 5);
  });

  it("does not promise a refund on a free booking", () => {
    const message = eventCancelledTemplate({ buyerName: "Asha", event: EVENT, reference: "R", totalPaise: 0 });
    expect(message.bodyValues["5"]).toBe(REFUND_LINE_FREE);
  });
});

describe("ef_organiser_new_booking — 5 variables", () => {
  it("puts every value in its template position", () => {
    const message = organiserNewBookingTemplate({
      eventTitle: "Sunburn Hyderabad",
      ticketCount: 3,
      totalPaise: 209_700,
      reference: "EF-8KQ2M4",
      totalBookings: 41,
    });
    expect(message.bodyValues).toEqual({
      "1": "Sunburn Hyderabad",
      "2": "3",
      "3": "₹2,097.00",
      "4": "EF-8KQ2M4",
      "5": "41",
    });
    expectSendable(message, 5);
  });
});

describe("describeScheduleEdit — what bumps scheduleVersion", () => {
  const current = {
    startsAt: new Date("2027-03-10T13:30:00.000Z"),
    endsAt: new Date("2027-03-10T18:30:00.000Z"),
    venueName: "HITEX",
    venueAddress: "Madhapur",
    isOnline: false,
  };

  it("an edit that touches none of the five fields is not a change", () => {
    expect(describeScheduleEdit(current, {})).toBeNull();
  });

  it("re-sending the same values (the edit form posts its whole field set) is not a change", () => {
    expect(
      describeScheduleEdit(current, {
        startsAt: new Date(current.startsAt.getTime()),
        endsAt: new Date(current.endsAt.getTime()),
        venueName: "HITEX",
        venueAddress: "Madhapur",
        isOnline: false,
      })
    ).toBeNull();
  });

  it("a moved start is a time change", () => {
    expect(describeScheduleEdit(current, { startsAt: new Date("2027-03-11T13:30:00.000Z") })).toEqual({ time: true, venue: false });
  });

  it("a new venue, a cleared address, or going online is a venue change", () => {
    expect(describeScheduleEdit(current, { venueName: "Shilpakala Vedika" })).toEqual({ time: false, venue: true });
    expect(describeScheduleEdit(current, { venueAddress: null })).toEqual({ time: false, venue: true });
    expect(describeScheduleEdit(current, { isOnline: true })).toEqual({ time: false, venue: true });
  });
});
