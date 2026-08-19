import {
  groupByCurrentHolderPhone,
  type DeliveryPhoneTicket,
} from "@/lib/delivery-recipients";
import { whatsappTicketShareUrl } from "@/lib/whatsapp-share";

/**
 * One `wa.me` link per current holder, for an organizer to send from their own WhatsApp.
 *
 * The organizer half of the manual rail. `src/lib/whatsapp-share.ts` builds *a* message; this
 * decides **how many messages an order needs and which links go in each**, which is the part that
 * can leak a credential if it is wrong. Pure and prisma-free so it is unit-testable: the route
 * (`GET /api/orders/[id]/whatsapp-forward`) does the query and hands the rows over.
 *
 * ── The rule it must not break ───────────────────────────────────────────────
 *
 * `claimTransfer()` rotates `Ticket.token` precisely to kill the previous holder's link, so a
 * message that carries a transferred ticket's link to the buyer hands the new holder's live
 * credential back to the person the transfer just took it from. Email learned this the hard way
 * (CLAUDE.md, "Ticket transfer"), and a *manual* forward is if anything more exposed: nothing here
 * sends, so nothing later notices — the organizer pastes it into a chat and it is simply gone.
 *
 * So grouping is `groupByCurrentHolderPhone()`, the same definition the hub send uses, and the
 * buyer's message contains only the tickets the buyer still holds.
 *
 * ── Why a holder with no number still gets a link ────────────────────────────
 *
 * A phone is optional at checkout and `claimTransfer()` does not collect one, so "no number on
 * file" is ordinary rather than exceptional. Such a holder gets a target with `phone: null`, which
 * produces the no-recipient form of the link: WhatsApp opens its contact picker and the organizer
 * chooses. That is useful — they often have the contact even when the row does not — and it is not
 * the forbidden fallback, because each addressless holder gets **its own** target. Merging them
 * into one "unknown numbers" message is exactly how a transferred ticket's link ends up in the
 * buyer's chat, so it is never done.
 */

export type ForwardTicket = DeliveryPhoneTicket & {
  code: string;
  tierName: string;
  /** `Ticket.token`. The bearer credential the whole message exists to carry. */
  token: string;
};

export type ForwardTarget = {
  /** The current holder, as the order or the claim named them. */
  name: string;
  /** E.164 when known. **Null means the link addresses no chat** and WhatsApp asks. */
  phone: string | null;
  /** True for the buyer's own message. False for one created by a hand-over. */
  isBuyer: boolean;
  /** Which tickets this message carries, so the dashboard can say so before it is sent. */
  ticketCodes: string[];
  /** The finished `wa.me` URL, message and all. */
  href: string;
};

export type ForwardInput = {
  /** Origin with no trailing slash — `siteUrl()`, already checked with `unusableBaseUrl()`. */
  base: string;
  eventTitle: string;
  /** Formatted in the event's timezone by the caller, or null. */
  when: string | null;
  /** `shareVenueLine()`'s output, or null. */
  place: string | null;
  buyer: { name: string; phone: string | null };
  tickets: readonly ForwardTicket[];
};

export function buildOrderForwards({
  base,
  eventTitle,
  when,
  place,
  buyer,
  tickets,
}: ForwardInput): ForwardTarget[] {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const { groups, orphans } = groupByCurrentHolderPhone(tickets, buyer);

  const targets: ForwardTarget[] = [];

  const add = (name: string, phone: string | null, isBuyer: boolean, held: ForwardTicket[]) => {
    if (held.length === 0) return;
    const href = whatsappTicketShareUrl(
      {
        eventTitle,
        when,
        place,
        tickets: held.map((t) => ({
          attendeeName: t.attendeeName,
          tierName: t.tierName,
          code: t.code,
          url: `${base}/t/${t.token}`,
        })),
      },
      phone
    );
    // Unreachable with a non-empty `held` — `whatsappShareText()` only answers null on an empty
    // ticket list. Skipped rather than asserted: a target with no href is a dead button.
    if (!href) return;
    targets.push({ name, phone, isBuyer, ticketCodes: held.map((t) => t.code), href });
  };

  for (const group of groups) {
    add(group.name, group.phone, group.isBuyer, group.ticketIds.map((id) => byId.get(id)!));
  }

  /*
   * The addressless holders, each on their own.
   *
   * An untransferred orphan means the *buyer* has no number — `groupByCurrentHolderPhone()` seeds
   * no buyer group at all in that case, so these cannot double up with one above. Every
   * transferred orphan is a separate holder and therefore a separate target: one shared message
   * would put somebody else's rotated token in whichever chat the organizer picked.
   */
  add(
    buyer.name,
    null,
    true,
    orphans.filter((t) => !t.transferred)
  );
  for (const orphan of orphans.filter((t) => t.transferred)) {
    add(orphan.attendeeName, null, false, [orphan]);
  }

  return targets;
}
