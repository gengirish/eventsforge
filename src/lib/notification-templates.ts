import { formatDate, formatPaise, zoneLabel } from "@/components/format";
import { getCity } from "@/lib/constants";

/**
 * Domain data → Omnly template variables, one function per WhatsApp notification type.
 *
 * Pure: no database, no env, no clock. The outbox (`src/lib/whatsapp-outbox.ts`) loads the rows
 * and calls these; the tests call them directly.
 *
 * **The variable order is the contract.** Each function's `bodyValues` keys match the `{{n}}`
 * placeholders of the template text submitted to Meta through Omnly (the Appendix of the WhatsApp
 * brief, reproduced above each builder). A template approved with a different order would print
 * the venue where the date belongs, and nothing at send time can detect that — so the order is
 * pinned by `tests/unit/notification-templates.test.ts`, not by convention.
 *
 * **Every value passes `templateValue()`**, because Meta refuses a parameter that is empty,
 * contains a newline or tab, or has more than four consecutive spaces — after the call, with an
 * error that names neither which variable nor why. Event titles, venue names and buyer names are
 * organizer- or buyer-typed, so any of them can carry a newline. `templateVariableSchema` in the
 * client refuses such a value; this module makes sure one is never produced.
 *
 * Dates and times render in the **event's** zone, labelled ("07:00 PM IST"), the same rule
 * `src/components/format.ts` follows everywhere else: a Kolkata event reads IST to everybody, and
 * an event created in another zone is not silently shifted to IST.
 */

/** Meta's per-parameter limit is 1024; titles and venues are cut well short of it on purpose. */
const MAX_FREE_TEXT = 200;

/** What a blank value becomes, per position, so a template never carries an empty parameter. */
export function templateValue(raw: string | null | undefined, fallback: string, max = MAX_FREE_TEXT): string {
  const cleaned = (raw ?? "")
    .normalize("NFC")
    // Newlines, tabs and every other control character become a single space.
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    // Runs of whitespace collapse to one space — this is what satisfies the four-space rule.
    .replace(/\s+/g, " ")
    .trim();
  const value = cleaned.length > 0 ? cleaned : fallback;
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1).trimEnd()}…`;
}

// ── Formatting ───────────────────────────────────────────────────────────────────────────────────

/** "DD/MM/YYYY" in the event's zone. */
export function formatTemplateDate(at: Date, timeZone: string): string {
  return formatDate(at.toISOString(), timeZone);
}

/** "hh:mm AM IST" — twelve-hour, zero-padded, in the event's zone. */
export function formatTemplateTime(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = get("hour").padStart(2, "0");
  const minute = get("minute").padStart(2, "0");
  const period = get("dayPeriod").toUpperCase();
  return `${hour}:${minute} ${period} ${zoneLabel(at.toISOString(), timeZone)}`;
}

/** "DD/MM/YYYY, hh:mm AM IST". */
export function formatTemplateDateTime(at: Date, timeZone: string): string {
  return `${formatTemplateDate(at, timeZone)}, ${formatTemplateTime(at, timeZone)}`;
}

/** "₹1,25,000.00" — `formatPaise()`, the one money formatter — or "Free" for a ₹0 order. */
export function formatTemplateAmount(paise: number): string {
  return paise > 0 ? formatPaise(paise) : "Free";
}

export type TemplateVenue = {
  isOnline: boolean;
  venueName: string | null;
  /** `Event.city` is a slug ("bengaluru"); it is resolved to its label here. */
  city: string | null;
};

/** "Online", "Venue, City", or a holding line — never empty. */
export function formatTemplateVenue(venue: TemplateVenue): string {
  if (venue.isOnline) return "Online";
  const cityLabel = venue.city ? getCity(venue.city)?.label : undefined;
  const name = venue.venueName?.trim();
  const joined = [name, cityLabel].filter((s): s is string => Boolean(s && s.length > 0)).join(", ");
  return templateValue(joined, "To be announced");
}

// ── Shared inputs ────────────────────────────────────────────────────────────────────────────────

export type TemplateEvent = TemplateVenue & {
  title: string;
  startsAt: Date;
  timezone: string;
};

/** What the outbox stores in `NotificationLog.payload` and the dispatcher hands to `sendTemplate`. */
export type TemplateMessage = {
  bodyValues: Record<string, string>;
  /** The dynamic suffix of the template's URL button, when it has one. */
  buttonParamValue?: string;
};

const EVENT_FALLBACK = "your event";
const NAME_FALLBACK = "there";

// ── 1. ef_booking_confirmed ──────────────────────────────────────────────────────────────────────
//
//   Hi {{1}}, your booking for {{2}} is confirmed.
//
//   Date: {{3}}
//   Time: {{4}}
//   Venue: {{5}}
//   Tickets: {{6}}
//   Booking ID: {{7}}
//   Amount paid: {{8}}
//
//   Button (URL, dynamic): https://www.eventsforge.app/t/{{1}}  → button_param_value = ticket token
//
// One message per ticket, so each carries its own wallet link (a template has one button). The
// Appendix's `/bookings/{{1}}` route does not exist and a booking id cannot open a ticket — the
// bearer token at `/t/<token>` is the ticket, exactly as in the email.

export type BookingConfirmedInput = {
  buyerName: string;
  event: TemplateEvent;
  ticket: { token: string; code: string; tierName: string };
  /** This ticket's position in the order, 1-based, and how many the order holds. */
  position: number;
  ticketCount: number;
  reference: string;
  totalPaise: number;
};

export function bookingConfirmedTemplate(input: BookingConfirmedInput): TemplateMessage {
  const tier = templateValue(input.ticket.tierName, "Ticket", 80);
  const ticketLine =
    input.ticketCount > 1
      ? `${tier} (${input.ticket.code}), ${input.position} of ${input.ticketCount}`
      : `${tier} (${input.ticket.code})`;
  return {
    bodyValues: {
      "1": templateValue(input.buyerName, NAME_FALLBACK, 80),
      "2": templateValue(input.event.title, EVENT_FALLBACK),
      "3": formatTemplateDate(input.event.startsAt, input.event.timezone),
      "4": formatTemplateTime(input.event.startsAt, input.event.timezone),
      "5": formatTemplateVenue(input.event),
      "6": templateValue(ticketLine, "1"),
      "7": templateValue(input.reference, "—", 40),
      "8": formatTemplateAmount(input.totalPaise),
    },
    buttonParamValue: input.ticket.token,
  };
}

// ── 2. ef_event_reminder ─────────────────────────────────────────────────────────────────────────
//
//   Hi {{1}}, this is a reminder that {{2}} starts on {{3}} at {{4}}.
//
//   Venue: {{5}}
//   Booking ID: {{6}}
//
//   Please carry your ticket for entry.

export type EventReminderInput = {
  buyerName: string;
  event: TemplateEvent;
  reference: string;
};

export function eventReminderTemplate(input: EventReminderInput): TemplateMessage {
  return {
    bodyValues: {
      "1": templateValue(input.buyerName, NAME_FALLBACK, 80),
      "2": templateValue(input.event.title, EVENT_FALLBACK),
      "3": formatTemplateDate(input.event.startsAt, input.event.timezone),
      "4": formatTemplateTime(input.event.startsAt, input.event.timezone),
      "5": formatTemplateVenue(input.event),
      "6": templateValue(input.reference, "—", 40),
    },
  };
}

// ── 3. ef_event_updated ──────────────────────────────────────────────────────────────────────────
//
//   Hi {{1}}, there is an update to {{2}} (Booking ID {{3}}).
//
//   {{4}}
//
//   New date and time: {{5}}
//   Venue: {{6}}
//
//   Your existing ticket remains valid.

/** Which of the schedule fields an edit moved. Only these bump `Event.scheduleVersion`. */
export type ScheduleChange = { time: boolean; venue: boolean };

export type ScheduleFields = {
  startsAt: Date;
  endsAt: Date;
  venueName: string | null;
  venueAddress: string | null;
  isOnline: boolean;
};

/**
 * Which schedule fields an event edit actually moves, or `null` when it moves none. `undefined` in
 * `next` means "not in this PATCH" and is never a change; `null` clears a venue and is one.
 *
 * Only these five fields bump `Event.scheduleVersion` and message attendees. A new description,
 * banner or title is not something to WhatsApp several hundred people about.
 */
export function describeScheduleEdit(
  current: ScheduleFields,
  next: { [K in keyof ScheduleFields]?: ScheduleFields[K] | undefined }
): ScheduleChange | null {
  const moved = <T>(a: T, b: T | undefined) => b !== undefined && b !== a;
  const time =
    (next.startsAt !== undefined && next.startsAt.getTime() !== current.startsAt.getTime()) ||
    (next.endsAt !== undefined && next.endsAt.getTime() !== current.endsAt.getTime());
  const venue =
    moved(current.venueName ?? null, next.venueName === undefined ? undefined : (next.venueName ?? null)) ||
    moved(current.venueAddress ?? null, next.venueAddress === undefined ? undefined : (next.venueAddress ?? null)) ||
    moved(current.isOnline, next.isOnline);
  return time || venue ? { time, venue } : null;
}

/**
 * `{{4}}`. Fixed wording derived from what changed, rather than free text from the organizer: the
 * edit form has no box for it, and an organizer-typed sentence in a utility template is how a
 * template gets reclassified as marketing.
 */
export function describeScheduleChange(change: ScheduleChange): string {
  if (change.time && change.venue) return "The organiser has changed the date, time and venue.";
  if (change.venue) return "The organiser has changed the venue.";
  return "The organiser has changed the date and time.";
}

export type EventUpdatedInput = {
  buyerName: string;
  event: TemplateEvent;
  reference: string;
  change: ScheduleChange;
};

export function eventUpdatedTemplate(input: EventUpdatedInput): TemplateMessage {
  return {
    bodyValues: {
      "1": templateValue(input.buyerName, NAME_FALLBACK, 80),
      "2": templateValue(input.event.title, EVENT_FALLBACK),
      "3": templateValue(input.reference, "—", 40),
      "4": describeScheduleChange(input.change),
      "5": formatTemplateDateTime(input.event.startsAt, input.event.timezone),
      "6": formatTemplateVenue(input.event),
    },
  };
}

// ── 4. ef_event_cancelled ────────────────────────────────────────────────────────────────────────
//
//   Hi {{1}}, we are sorry to inform you that {{2}} scheduled for {{3}} has been cancelled by the
//   organiser.
//
//   Booking ID: {{4}}
//   {{5}}

export const REFUND_LINE_PAID = "The organiser will process your refund as per their policy.";
export const REFUND_LINE_FREE = "No payment was taken for this booking.";

export type EventCancelledInput = {
  buyerName: string;
  event: TemplateEvent;
  reference: string;
  totalPaise: number;
};

export function eventCancelledTemplate(input: EventCancelledInput): TemplateMessage {
  return {
    bodyValues: {
      "1": templateValue(input.buyerName, NAME_FALLBACK, 80),
      "2": templateValue(input.event.title, EVENT_FALLBACK),
      "3": formatTemplateDate(input.event.startsAt, input.event.timezone),
      "4": templateValue(input.reference, "—", 40),
      "5": input.totalPaise > 0 ? REFUND_LINE_PAID : REFUND_LINE_FREE,
    },
  };
}

// ── 5. ef_organiser_new_booking ──────────────────────────────────────────────────────────────────
//
//   New booking for {{1}}: {{2}} ticket(s), {{3}}.
//   Booking ID: {{4}}
//   Total bookings so far: {{5}}

export type OrganiserNewBookingInput = {
  eventTitle: string;
  ticketCount: number;
  totalPaise: number;
  reference: string;
  /** Paid orders for the event, this one included. */
  totalBookings: number;
};

export function organiserNewBookingTemplate(input: OrganiserNewBookingInput): TemplateMessage {
  return {
    bodyValues: {
      "1": templateValue(input.eventTitle, EVENT_FALLBACK),
      "2": String(Math.max(1, input.ticketCount)),
      "3": formatTemplateAmount(input.totalPaise),
      "4": templateValue(input.reference, "—", 40),
      "5": String(Math.max(1, input.totalBookings)),
    },
  };
}
