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

/** Normalised so "Asha@Example.com" and "asha@example.com" are one recipient, not two emails. */
function key(email: string): string {
  return email.trim().toLowerCase();
}

export function groupByCurrentHolder(
  tickets: readonly DeliveryTicket[],
  buyer: { name: string; email: string }
): DeliveryGrouping {
  const groups = new Map<string, DeliveryGroup>();
  const orphans: DeliveryTicket[] = [];

  /*
   * The buyer's group is seeded first, before any ticket is placed, so it always exists with the
   * buyer's *own* name when they hold anything. Creating it lazily would let a ticket transferred
   * back to the buyer's own address arrive first and label the group with the attendee name from
   * the transfer.
   */
  const buyerKey = key(buyer.email);
  if (tickets.some((t) => !t.transferred)) {
    groups.set(buyerKey, {
      email: buyer.email,
      name: buyer.name,
      ticketIds: [],
      isBuyer: true,
    });
  }

  for (const ticket of tickets) {
    if (!ticket.transferred) {
      groups.get(buyerKey)!.ticketIds.push(ticket.id);
      continue;
    }

    const email = ticket.attendeeEmail?.trim();
    if (!email) {
      orphans.push(ticket);
      continue;
    }

    // A ticket handed to the buyer's own address merges into their email rather than producing a
    // second message to the same inbox.
    const holderKey = key(email);
    let group = groups.get(holderKey);
    if (!group) {
      group = {
        email,
        name: ticket.attendeeName,
        ticketIds: [],
        isBuyer: holderKey === buyerKey,
      };
      groups.set(holderKey, group);
    }
    group.ticketIds.push(ticket.id);
  }

  return { groups: [...groups.values()], orphans };
}
