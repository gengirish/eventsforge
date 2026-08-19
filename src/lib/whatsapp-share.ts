/**
 * WhatsApp **click-to-chat** link building — the manual rail, and deliberately not the hub.
 *
 * There are now two ways a ticket reaches WhatsApp and they have nothing in common but the app
 * it lands in:
 *
 *   - `src/lib/whatsapp-hub.ts` → `notify()` — *we* send, from the platform's Business number,
 *     through the central IntelliForge hub. It needs `WHATSAPP_HUB_URL` / `WHATSAPP_HUB_API_KEY`,
 *     a per-contact opt-in row, and an approved Meta template, and it writes a
 *     `NotificationLog`.
 *   - this module — **the person clicking sends it, from their own WhatsApp account.** It is a
 *     URL. No key, no opt-in, no template, no send, nothing logged, and nothing to configure:
 *     `https://wa.me/?text=…` is Meta's documented click-to-chat scheme and it works on a fresh
 *     clone with every integration unset.
 *
 * That difference is the whole point. Meta's 24-hour customer-initiated window and the template
 * approval it implies are why `whatsapp-hub.ts` exposes no `sendWhatsAppText()`; none of it
 * applies to a message a human composes and presses send on in their own app. So this is the one
 * WhatsApp path that is available today, and the reason it is a separate module rather than a
 * function on the hub client is that it must be importable from a **client component** — the hub
 * client is server-only and may only be imported by `notifications.ts`.
 *
 * Pure, keyless and env-free, the same posture as `mapsDirectionsUrl()` in `src/lib/maps.ts`:
 * the thing an attendee actually wants on the day must not depend on configuration. Resolving a
 * ticket path to an absolute URL is the caller's job (`whatsapp-share-link.tsx`), so nothing
 * here reads `process.env` and every function is a pure string transform.
 *
 * **`https://wa.me/…`, never `whatsapp://send`.** The custom scheme dead-ends with a browser
 * error on any desktop with no client installed; `wa.me` falls through to `web.whatsapp.com`,
 * which is where half of these clicks happen.
 */

import { getCity } from "@/lib/constants";

export type ShareTicket = {
  attendeeName: string;
  tierName: string;
  code: string;
  /** Absolute `/t/<token>` URL. The link *is* the ticket — see the note on `whatsappShareText`. */
  url: string;
};

/**
 * The one "where" line a forwarded message carries, and the only definition of it.
 *
 * Venue name and city, not the full postal address: the message is read on a phone, and a wrapped
 * three-line address buries the ticket link under it. `"Online"` for an online event — the joining
 * URL stays on `/t/[token]`, which is the only place in the product it is ever rendered.
 *
 * Lives here rather than beside each caller because both the wallet page and
 * `GET /api/orders/[id]/whatsapp-forward` build a message about the same event, and two
 * descriptions of one venue is how an attendee and an organizer end up comparing notes about
 * different messages. Resolving the city slug is part of the job, not the caller's homework.
 */
export function shareVenueLine(place: {
  isOnline: boolean;
  venueName: string | null;
  /** The city *slug* as stored on `Event.city`, resolved through `getCity()` below. */
  city: string | null;
}): string | null {
  if (place.isOnline) return "Online";
  const city = place.city ? getCity(place.city) : undefined;
  return (
    [place.venueName, city?.label]
      .filter((part): part is string => Boolean(part?.trim()))
      .join(", ") || null
  );
}

export type TicketShareSubject = {
  eventTitle: string;
  /** Already formatted in the event's timezone (`formatEventWindow`), or null when the caller
   *  genuinely has no date to hand — a missing line beats a wrong one. */
  when?: string | null;
  /** Venue name, or "Online". Already resolved; this module does no lookups. */
  place?: string | null;
  tickets: ShareTicket[];
};

/**
 * How many ticket lines a single message carries.
 *
 * A message is a URL, and a URL has a length nobody agrees on — so the cap is on the *content*,
 * where it can be stated, rather than on the encoded byte count, where truncation would silently
 * eat the last link and the sender would never know. Same posture as the order list's "showing
 * the newest 100 of N": the message names what it left out instead of implying completeness.
 */
export const SHARE_TICKET_LIMIT = 10;

/**
 * The message body. Null when there is nothing to send.
 *
 * Contains the `/t/<token>` links, which are bearer credentials — that is not a leak here, it is
 * the entire request: forwarding your own ticket to your own chat is how you find it again at a
 * door with no signal, and the page already tells people to screenshot the QR for the same
 * reason. What matters is that the *sender* chooses the recipient in their own app, which is why
 * nothing in this module ever addresses a chat the caller did not supply.
 */
export function whatsappShareText(subject: TicketShareSubject): string | null {
  const shown = subject.tickets.slice(0, SHARE_TICKET_LIMIT);
  if (shown.length === 0) return null;

  const head = shown.length === 1 ? "Ticket for" : `${subject.tickets.length} tickets for`;
  const lines: string[] = [`${head} ${subject.eventTitle}`];

  if (subject.when?.trim()) lines.push(subject.when.trim());
  if (subject.place?.trim()) lines.push(subject.place.trim());

  for (const t of shown) {
    // Blank line between the header block and each ticket, so a multi-ticket message reads as a
    // list in WhatsApp's own line wrapping rather than as one paragraph.
    lines.push("", `${t.attendeeName} · ${t.tierName} · ${t.code}`, t.url);
  }

  const hidden = subject.tickets.length - shown.length;
  if (hidden > 0) {
    lines.push(
      "",
      `${hidden} more ticket${hidden === 1 ? "" : "s"} on this order ${
        hidden === 1 ? "is" : "are"
      } not in this message.`
    );
  }

  lines.push("", "Open the link to show the entry code at the door.");
  return lines.join("\n");
}

/**
 * `wa.me`'s recipient segment: digits with a country code and no `+`.
 *
 * **Strips, never normalizes.** Phone columns are E.164 by house convention, and a number that
 * is not is a number we do not understand — prepending a country code to "guess it into shape"
 * would open a chat with a real stranger and put somebody's ticket in it. So anything that is
 * not E.164 yields `null`, which produces the no-recipient form of the link: WhatsApp opens its
 * own contact picker and the sender chooses. A picker is a mild inconvenience; the wrong chat is
 * unrecoverable.
 *
 * Note this is deliberately not `normalizePhoneE164()` from `whatsapp-hub.ts` — that module is
 * server-only and importable by `notifications.ts` alone, and its job (accept what a human typed)
 * is the opposite of this one's (refuse anything ambiguous).
 */
function waRecipient(phone: string | null | undefined): string | null {
  const trimmed = phone?.trim();
  if (!trimmed) return null;
  if (!/^\+[1-9]\d{7,14}$/.test(trimmed)) return null;
  return trimmed.slice(1);
}

/**
 * The click-to-chat URL, or null when there is no message to send.
 *
 * `phoneE164` is optional and usually absent: without it the link opens WhatsApp's contact
 * picker, whose first entry is the sender's own chat — which is exactly "forward this to my own
 * WhatsApp".
 *
 * The whole body is percent-encoded, for the same reason every component of
 * `buildUpiIntentUri()` is: an event title containing `&` would otherwise close the `text`
 * parameter early, and what gets cut off is the tail of the message — the ticket link, i.e. the
 * only part that matters. `encodeURIComponent` also carries the newlines, which are what make
 * the message readable.
 */
export function whatsappShareUrl(text: string, phoneE164?: string | null): string | null {
  const body = text.trim();
  if (!body) return null;
  const to = waRecipient(phoneE164) ?? "";
  return `https://wa.me/${to}?text=${encodeURIComponent(body)}`;
}

/** `whatsappShareText` + `whatsappShareUrl` in one call, since no caller wants one without the
 *  other. Null propagates: nothing to say, no button to render. */
export function whatsappTicketShareUrl(
  subject: TicketShareSubject,
  phoneE164?: string | null
): string | null {
  const text = whatsappShareText(subject);
  return text === null ? null : whatsappShareUrl(text, phoneE164);
}
