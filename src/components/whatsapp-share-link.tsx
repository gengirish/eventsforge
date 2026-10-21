"use client";

import { useSyncExternalStore } from "react";
import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { siteUrl } from "@/lib/site-url";
import { whatsappTicketShareUrl, type TicketShareSubject } from "@/lib/whatsapp-share";

/**
 * "Send this to my WhatsApp" — one anchor, no request, no configuration.
 *
 * The only component that turns a ticket into a `wa.me` link, so the message body has exactly
 * one definition (`whatsappShareText()`) however many surfaces grow this button. It sends
 * nothing itself: the click hands a pre-composed message to the sender's own WhatsApp, and they
 * choose the chat and press send. That is what makes it work with the hub unconfigured and with
 * nobody opted in — see `src/lib/whatsapp-share.ts` for the two-rails note.
 *
 * **The origin is corrected on the client, on purpose.** Ticket paths come in relative and are
 * resolved against `window.location.origin` once mounted, falling back to `siteUrl()` for the
 * server render so the href is never absent or broken mid-hydration. The visitor is *on* the
 * page they are forwarding, so the origin they reached it on is by construction one that works
 * for them — which `NEXT_PUBLIC_APP_URL` is not on a preview deployment, on a second custom
 * domain, or in development. This is emphatically **not** a licence to relax
 * `unusableBaseUrl()`: that guard exists because a link *mailed* to a third party is dead on
 * arrival with no way for them to tell. Here the sender reads the message before it goes
 * anywhere, on the device that just loaded the very origin being pasted.
 */

type SharePathTicket = {
  attendeeName: string;
  tierName: string;
  code: string;
  /** Root-relative, e.g. `/t/<token>`. Resolved against the live origin below. */
  path: string;
};

export function WhatsappShareLink({
  eventTitle,
  when,
  place,
  tickets,
  groupUrl,
  phone,
  label = "Send to WhatsApp",
  ariaLabel,
  variant = "outline",
  size = "default",
  className,
}: Omit<TicketShareSubject, "tickets"> & {
  tickets: SharePathTicket[];
  /** E.164 only, and usually omitted. Absent means WhatsApp opens its contact picker, whose
   *  first entry is the sender's own chat. See `waRecipient()` on why a loose number is dropped
   *  rather than repaired. */
  phone?: string | null;
  label?: string;
  ariaLabel?: string;
  variant?: "outline" | "secondary" | "ghost" | "default";
  size?: "sm" | "default";
  className?: string;
}) {
  const origin = useSyncExternalStore(subscribeNever, readOrigin, siteUrl);

  const href = whatsappTicketShareUrl(
    {
      eventTitle,
      when,
      place,
      groupUrl,
      tickets: tickets.map((t) => ({
        attendeeName: t.attendeeName,
        tierName: t.tierName,
        code: t.code,
        url: `${origin}${t.path}`,
      })),
    },
    phone
  );

  // Nothing to share (no tickets) renders nothing at all rather than a dead control.
  if (!href) return null;

  // `target="_blank"`: on a phone `wa.me` hands off to the app, and on a desktop it loads
  // web.whatsapp.com — either way the ticket page must still be behind it when they come back,
  // because the QR on it is the thing they are at the door for.
  //
  // `asChild` renders the anchor *as* the button, so `Slot.Root` gets exactly one child — hence
  // no JSX comment inside these braces, which would be a second one to count.
  return (
    <Button asChild variant={variant} size={size} className={className}>
      <a href={href} target="_blank" rel="noopener noreferrer" aria-label={ariaLabel ?? label}>
        <MessageCircle aria-hidden="true" />
        {label}
      </a>
    </Button>
  );
}

/**
 * The live origin, read the way React wants a browser value read: `useSyncExternalStore` with a
 * server snapshot, rather than `useState` + an effect that immediately calls `setState` (which is
 * a cascading render, and an eslint error under `react-hooks/set-state-in-effect`).
 *
 * `location.origin` cannot change without a navigation, so the store has nothing to subscribe to
 * — the unsubscribe is a no-op and the snapshot is stable, which is all `useSyncExternalStore`
 * requires. Both functions are module-level constants so they are not new identities on every
 * render, which would make the hook resubscribe for nothing.
 */
const subscribeNever = () => () => {};
const readOrigin = () => window.location.origin;
