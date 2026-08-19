/**
 * Who a ticket email goes to — the single definition of "current holder".
 *
 * Two callers need this answer and they must never disagree: `deliverOrder()` decides who
 * receives which links, and the dashboard's delivery panel tells the organizer who a resend will
 * reach. A panel that says "buyer@" while the mail goes to somebody else is worse than no panel,
 * because the organizer stops looking.
 *
 * **The rule, and why it is not simply `Ticket.attendeeEmail`.** A buyer can enter a different
 * address for each attendee at checkout — `markOrderPaid()` writes those straight onto the ticket
 * rows — and a family of four buying together wants *one* email with four links, not four emails
 * (see the note on `deliverOrder`). So an attendee address collected at checkout does **not** make
 * a separate recipient. Only a hand-over does:
 *
 *   - a ticket that has never been transferred belongs to the **buyer**, whatever address is on it;
 *   - a ticket with a CLAIMED `TicketTransfer` belongs to its **current holder**, read from the
 *     live `attendeeEmail` that `claimTransfer()` wrote.
 *
 * The current holder is taken from the ticket row rather than from the transfer row on purpose. A
 * ticket can be handed on twice (A → B → C), and "the CLAIMED transfer" is then ambiguous — the
 * first row found names B, who no longer holds anything. The ticket row only ever holds the
 * latest, so it cannot pick a stale one.
 *
 * **Two channels, one rule.** `groupByCurrentHolder()` answers it for email and
 * `groupByCurrentHolderPhone()` for WhatsApp, and both are thin wrappers over the same private
 * `groupHolders()` — because the *rule* is about who holds a ticket, which no channel changes.
 * The phone variant arrived third: `POST /api/orders/[id]/whatsapp` had already reimplemented it
 * inline, and a third copy for the manual forward link is precisely the drift CLAUDE.md's
 * one-definition list exists to stop. Two callers deciding "who holds this" differently is how a
 * dashboard names an address the send skipped.
 */

export type DeliveryTicket = {
  id: string;
  attendeeName: string;
  attendeeEmail: string | null;
  /** True once any `TicketTransfer` on this ticket has reached CLAIMED. */
  transferred: boolean;
};

/** One email: a recipient, and the tickets they currently hold from this order. */
export type DeliveryGroup = {
  email: string;
  name: string;
  ticketIds: string[];
  /** True for the buyer's own email. False for a group created by a hand-over. */
  isBuyer: boolean;
};

export type DeliveryGrouping = {
  groups: DeliveryGroup[];
  /**
   * Transferred tickets carrying no address.
   *
   * `claimTransfer()` writes `attendeeEmail` from a required, non-empty `toEmail` in the same
   * statement that moves the ticket, so this should be unreachable. It is collected rather than
   * assumed away because the alternative — falling back to the buyer — would mail the new
   * holder's rotated token to the person the transfer just took it from, which is the exact
   * failure this module exists to prevent. A ticket with nowhere to go is a visible delivery
   * failure instead.
   */
  orphans: DeliveryTicket[];
};

/**
 * One WhatsApp message: a recipient's number, and the tickets they currently hold.
 *
 * Deliberately the same shape as `DeliveryGroup` with `phone` in place of `email` rather than one
 * generic type with an `address` field. These are different exposure surfaces — a number goes in a
 * `wa.me` URL, an address goes in an SMTP envelope — and a shared field name is how a caller ends
 * up putting one where the other belongs.
 */
export type DeliveryPhoneGroup = {
  phone: string;
  name: string;
  ticketIds: string[];
  isBuyer: boolean;
};

export type DeliveryPhoneTicket = {
  id: string;
  attendeeName: string;
  attendeePhone: string | null;
  transferred: boolean;
};

/**
 * Generic in the ticket type so `orphans` comes back as whatever the caller passed in — the
 * WhatsApp forward builder needs the ticket's code and token to say anything useful about one, and
 * widening them to `DeliveryPhoneTicket` here would throw exactly those fields away.
 */
export type DeliveryPhoneGrouping<T extends DeliveryPhoneTicket = DeliveryPhoneTicket> = {
  groups: DeliveryPhoneGroup[];
  /**
   * Tickets whose current holder has no number on file.
   *
   * Unlike the email side this is an *ordinary* outcome, not a should-be-unreachable one: a phone
   * is optional at checkout and `claimTransfer()` does not require one, so both a buyer and a new
   * holder can legitimately have none. What must never happen is the fallback — sending a
   * transferred ticket's rotated token to the buyer it was just taken from — so they come back as
   * orphans for the caller to handle, exactly as on the email side.
   */
  orphans: T[];
};

/** Normalised so "Asha@Example.com" and "asha@example.com" are one recipient, not two emails. */
function emailKey(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Digits only, so "+91 98765 43210" and "+919876543210" are one recipient.
 *
 * **It does not infer a country code.** A bare `9876543210` and `+919876543210` therefore stay
 * two groups, which costs one duplicate message — the alternative, assuming `+91`, is the same
 * guess `waRecipient()` refuses in `src/lib/whatsapp-share.ts`, and it merges two people whenever
 * the assumption is wrong.
 */
function phoneKey(phone: string): string {
  return phone.replace(/\D/g, "");
}

type HeldTicket = { id: string; attendeeName: string; transferred: boolean };

/**
 * The rule itself, once. `read` pulls the channel's address off a ticket; `keyOf` normalises it
 * for grouping.
 *
 * `buyer.address` is nullable only because a phone is: an order always has a `buyerEmail`, so the
 * email wrapper can never take the null branch. When it *is* null every untransferred ticket
 * becomes an orphan rather than joining an addressless group.
 */
function groupHolders<T extends HeldTicket>(
  tickets: readonly T[],
  buyer: { name: string; address: string | null },
  read: (ticket: T) => string | null | undefined,
  keyOf: (address: string) => string
): { groups: { address: string; name: string; ticketIds: string[]; isBuyer: boolean }[]; orphans: T[] } {
  const groups = new Map<string, { address: string; name: string; ticketIds: string[]; isBuyer: boolean }>();
  const orphans: T[] = [];

  /*
   * The buyer's group is seeded first, before any ticket is placed, so it always exists with the
   * buyer's *own* name when they hold anything. Creating it lazily would let a ticket transferred
   * back to the buyer's own address arrive first and label the group with the attendee name from
   * the transfer.
   */
  const buyerAddress = buyer.address?.trim() || null;
  const buyerKey = buyerAddress ? keyOf(buyerAddress) : null;
  if (buyerAddress && buyerKey && tickets.some((t) => !t.transferred)) {
    groups.set(buyerKey, { address: buyerAddress, name: buyer.name, ticketIds: [], isBuyer: true });
  }

  for (const ticket of tickets) {
    if (!ticket.transferred) {
      // No buyer address: the ticket has nowhere to go on this channel. Never silently dropped.
      if (!buyerKey) {
        orphans.push(ticket);
        continue;
      }
      groups.get(buyerKey)!.ticketIds.push(ticket.id);
      continue;
    }

    const address = read(ticket)?.trim();
    if (!address) {
      orphans.push(ticket);
      continue;
    }

    // A ticket handed to the buyer's own address merges into their message rather than producing a
    // second one to the same inbox or number.
    const holderKey = keyOf(address);
    let group = groups.get(holderKey);
    if (!group) {
      group = { address, name: ticket.attendeeName, ticketIds: [], isBuyer: holderKey === buyerKey };
      groups.set(holderKey, group);
    }
    group.ticketIds.push(ticket.id);
  }

  return { groups: [...groups.values()], orphans };
}

export function groupByCurrentHolder(
  tickets: readonly DeliveryTicket[],
  buyer: { name: string; email: string }
): DeliveryGrouping {
  const { groups, orphans } = groupHolders(
    tickets,
    { name: buyer.name, address: buyer.email },
    (t) => t.attendeeEmail,
    emailKey
  );
  return {
    groups: groups.map((g) => ({
      email: g.address,
      name: g.name,
      ticketIds: g.ticketIds,
      isBuyer: g.isBuyer,
    })),
    orphans,
  };
}

/**
 * The same answer for WhatsApp. `buyer.phone` is nullable because `Order.buyerPhone` is.
 *
 * Used by both WhatsApp paths, which is the point: `POST /api/orders/[id]/whatsapp` (we send,
 * through the hub) and `GET /api/orders/[id]/whatsapp-forward` (the organizer sends, from their
 * own app) must agree on who gets which links, or the panel describes a message that never
 * happened.
 */
export function groupByCurrentHolderPhone<T extends DeliveryPhoneTicket>(
  tickets: readonly T[],
  buyer: { name: string; phone: string | null }
): DeliveryPhoneGrouping<T> {
  const { groups, orphans } = groupHolders(
    tickets,
    { name: buyer.name, address: buyer.phone },
    (t) => t.attendeePhone,
    phoneKey
  );
  return {
    groups: groups.map((g) => ({
      phone: g.address,
      name: g.name,
      ticketIds: g.ticketIds,
      isBuyer: g.isBuyer,
    })),
    orphans,
  };
}
