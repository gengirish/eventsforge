import type { NotificationStatus, NotificationType } from "@prisma/client";

/**
 * How a WhatsApp notification's status reads to an organiser. Pure and client-safe: the badge on
 * `/dashboard/orders`, the order page and `/dashboard/notifications` all use these words, so one
 * row can never read "Sent" in one place and "Delivered" in another.
 */

export type WhatsAppBadgeState =
  | "QUEUED"
  | "SENT"
  | "DELIVERED"
  | "READ"
  | "FAILED"
  | "NO_CONSENT"
  | "OFF"
  | "CANCELLED";

export const WHATSAPP_BADGE_LABEL: Record<WhatsAppBadgeState, string> = {
  QUEUED: "Queued",
  SENT: "Sent",
  DELIVERED: "Delivered",
  READ: "Read",
  FAILED: "Failed",
  NO_CONSENT: "No consent",
  OFF: "Not sent (switched off)",
  CANCELLED: "Cancelled",
};

/** What each state means, for a tooltip or a screen reader — the label alone is terse. */
export const WHATSAPP_BADGE_HELP: Record<WhatsAppBadgeState, string> = {
  QUEUED: "Waiting to be sent.",
  SENT: "Accepted by WhatsApp; no delivery receipt yet.",
  DELIVERED: "Delivered to the phone.",
  READ: "Opened on the phone.",
  FAILED: "Could not be delivered. The notifications page has the reason.",
  NO_CONSENT: "The buyer did not ask for WhatsApp on this booking, or has replied STOP.",
  OFF: "WhatsApp sending was switched off when this was due.",
  CANCELLED: "Not sent: the ticket or event changed before it went out.",
};

export function badgeStateOf(status: NotificationStatus): WhatsAppBadgeState {
  switch (status) {
    case "QUEUED":
    case "PENDING": // claimed by the dispatcher, i.e. sending this second
      return "QUEUED";
    case "SENT":
      return "SENT";
    case "DELIVERED":
      return "DELIVERED";
    case "READ":
      return "READ";
    case "FAILED":
    case "BOUNCED":
      return "FAILED";
    case "SKIPPED_NO_CONSENT":
      return "NO_CONSENT";
    case "SKIPPED_DISABLED":
      return "OFF";
    case "CANCELLED":
      return "CANCELLED";
  }
}

/**
 * The one state a booking's badge shows when its tickets disagree — the one that most needs a
 * look first. A failure outranks everything; something still waiting outranks something done;
 * among done, the least far along wins, so "Read" means every ticket was read.
 */
const PRIORITY: readonly WhatsAppBadgeState[] = [
  "FAILED",
  "QUEUED",
  "SENT",
  "DELIVERED",
  "READ",
  "OFF",
  "NO_CONSENT",
  "CANCELLED",
];

export type BookingWhatsApp = {
  state: WhatsAppBadgeState;
  /** How many of the booking's ticket messages are in `state`, and how many there are. */
  inState: number;
  total: number;
};

/** Aggregate the latest booking-confirmed message per ticket into one badge. `null` = none at all. */
export function aggregateBookingWhatsApp(states: readonly WhatsAppBadgeState[]): BookingWhatsApp | null {
  if (states.length === 0) return null;
  const state = PRIORITY.find((s) => states.includes(s)) ?? states[0];
  return { state, inState: states.filter((s) => s === state).length, total: states.length };
}

export const WHATSAPP_TYPE_LABEL: Partial<Record<NotificationType, string>> = {
  TICKET_ISSUED: "Booking confirmed",
  EVENT_REMINDER_24H: "Reminder (24 h)",
  EVENT_REMINDER_2H: "Reminder (2 h)",
  EVENT_UPDATED: "Event updated",
  EVENT_CANCELLED: "Event cancelled",
  ORGANIZER_NEW_ORDER: "New booking (to you)",
};

/** The types this rail sends, in the order the filter lists them. */
export const WHATSAPP_TYPES = Object.keys(WHATSAPP_TYPE_LABEL) as NotificationType[];

/** The statuses the filter offers, mapped to the badge words above. */
export const WHATSAPP_FILTER_STATES: readonly WhatsAppBadgeState[] = [
  "QUEUED",
  "SENT",
  "DELIVERED",
  "READ",
  "FAILED",
  "NO_CONSENT",
  "OFF",
  "CANCELLED",
];

export function statusesForBadge(state: WhatsAppBadgeState): NotificationStatus[] {
  switch (state) {
    case "QUEUED":
      return ["QUEUED", "PENDING"];
    case "FAILED":
      return ["FAILED", "BOUNCED"];
    case "NO_CONSENT":
      return ["SKIPPED_NO_CONSENT"];
    case "OFF":
      return ["SKIPPED_DISABLED"];
    default:
      return [state];
  }
}

/** Resends may be asked for once per booking per this long. */
export const WHATSAPP_RESEND_COOLDOWN_MS = 10 * 60_000;
