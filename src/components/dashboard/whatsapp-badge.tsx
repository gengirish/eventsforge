import { Badge } from "@/components/ui/badge";
import {
  WHATSAPP_BADGE_HELP,
  WHATSAPP_BADGE_LABEL,
  type BookingWhatsApp,
  type WhatsAppBadgeState,
} from "@/lib/whatsapp-status";

/**
 * The WhatsApp status of a booking, or of one message. One component for the order list, the order
 * page and `/dashboard/notifications`, so a state never reads one way here and another there.
 *
 * Colour is never the only signal (DESIGN.md accessibility): the word is always printed, and the
 * full meaning is in `title` and in the screen-reader text. "No consent" and "switched off" are
 * neutral, not red — nothing went wrong, the buyer simply did not ask for WhatsApp.
 */

const VARIANT: Record<WhatsAppBadgeState, "positive" | "warning" | "destructive" | "secondary" | "default" | "outline"> = {
  QUEUED: "warning",
  SENT: "default",
  DELIVERED: "positive",
  READ: "positive",
  FAILED: "destructive",
  NO_CONSENT: "secondary",
  OFF: "secondary",
  CANCELLED: "outline",
};

export function WhatsAppStateBadge({ state, detail }: { state: WhatsAppBadgeState; detail?: string }) {
  const help = WHATSAPP_BADGE_HELP[state];
  return (
    <Badge variant={VARIANT[state]} title={detail ? `${help} ${detail}` : help}>
      <span aria-hidden="true">{WHATSAPP_BADGE_LABEL[state]}</span>
      <span className="sr-only">
        WhatsApp: {WHATSAPP_BADGE_LABEL[state]}. {help} {detail ?? ""}
      </span>
    </Badge>
  );
}

/** A booking's badge: the aggregate state, plus "2 of 3" when its tickets disagree. */
export function BookingWhatsAppBadge({ whatsapp }: { whatsapp: BookingWhatsApp | null }) {
  if (!whatsapp) return <span className="text-sm text-[var(--ink-muted)]">—</span>;
  const partial = whatsapp.total > 1 && whatsapp.inState < whatsapp.total;
  return (
    <span className="inline-flex items-center gap-1.5">
      <WhatsAppStateBadge
        state={whatsapp.state}
        detail={partial ? `${whatsapp.inState} of ${whatsapp.total} ticket messages.` : undefined}
      />
      {partial ? (
        <span className="numeric text-xs text-[var(--ink-muted)]" aria-hidden="true">
          {whatsapp.inState}/{whatsapp.total}
        </span>
      ) : null}
    </span>
  );
}
