import {
  cancelPendingOrder,
  createPendingOrder,
  markOrderPaid,
  type CreateOrderFailureReason,
} from "@/lib/checkout";
import { prisma } from "@/lib/prisma";
import type { SubmissionIssue } from "@/lib/registration-forms";

/**
 * Comp invites — a ticket an organizer issues to somebody who is not buying one.
 *
 * Hosts, co-hosts, volunteers, speakers, the photographer, a sponsor's two guests. Before this
 * existed the only way to produce one was `scripts/import-registrations.ts`, run from a
 * developer's laptop against `.env.local` — not a thing an organizer can do.
 *
 * ── It mints nothing of its own ──────────────────────────────────────────────
 *
 * The whole function is `createPendingOrder()` → `markOrderPaid({ reason: 'FREE' })`, the same
 * spine a Razorpay purchase runs. That is not laziness, it is the requirement. A ticket is
 * downstream of an `Order` and a `Hold`: `quantitySold` moves only through `consumeHold()`, and
 * `Ticket.code` is derived from `Order.reference` under a unique index. A direct `Ticket` insert
 * produces admissions the inventory ledger has never heard of — the tier reads as holding seats
 * it has already given away, and `TicketType_quantity_check` eventually aborts an unrelated
 * write on behalf of this one. `scripts/import-registrations.ts` opens with the same paragraph,
 * and it is still the most important thing on this page.
 *
 * Because it is the same spine, a comp is indistinguishable from a bought ticket everywhere it
 * matters: the QR is signed, `/t/[token]` is live, the scanner manifest picks it up, the
 * attendee export includes it, and check-in is the same single-use conditional UPDATE. That is
 * `MarkPaidReason`'s standing rule — nothing downstream may branch on how an order was paid —
 * and a comp is exactly the case it was written for.
 *
 * ── `reason: 'FREE'`, never `'MANUAL'` ───────────────────────────────────────
 *
 * `markOrderPaidManually()` synthesizes a `manual_…` payment reference, which makes
 * `isGatewayRefundable()` refuse the order and routes any later refund down the offline
 * liability path. That is right for money collected outside EventsForge. A comp is not money
 * collected anywhere: no payment reference is the truth, and `markOrderPaid()` refuses `FREE`
 * on anything but a genuinely ₹0 cart, so the tier guard below and this reason check each other.
 *
 * The `manual` envelope still rides along, because `note` and `adminId` land on
 * `verifiedByAdminId` / `verifiedAt` / `verificationNote` in the same claim UPDATE. Who invited
 * whom, and as what, is the only audit trail a comp has.
 *
 * ── The tier must be free, and it must be an invite tier ─────────────────────
 *
 * The ₹0 check is what keeps the books honest. Comping a seat on a ₹699 tier would book ₹0
 * against that tier and permanently understate its takings — the same mistake the import script
 * refuses with "never import a paid cohort as free". An invite goes on a ₹0 tier with its own
 * capacity, so crew never eat public inventory and the ₹699 tier's numbers keep meaning what
 * they say.
 *
 * `TicketType.inviteOnly` is the other half, and it is enforced in Postgres rather than here: a
 * conjunct inside `takeHold()`'s conditional UPDATE. Without it a ₹0 crew tier is buyable by
 * anybody holding its cuid — `hidden` only unlists a tier, it has never refused a hold. This
 * function is the only caller that passes the override which relaxes it.
 */

/** What `inviteAttendee()` relaxes, and nothing else. See `TakeHoldInput.salesGateOverride`. */
const INVITE_GATE_OVERRIDE = {
  /*
   * Crew are invited *before* an event goes live — that is the whole shape of the job. Refusing
   * until PUBLISHED would mean exposing a half-finished page to the public in order to give
   * your own volunteers a ticket.
   */
  allowUnpublished: true,
  /*
   * And after sales close. A volunteer added the night before is the most common comp there is,
   * and `registrationClosesAt` is a statement about buyers.
   */
  allowClosedRegistration: true,
  /* The tier exists for this and refuses everybody else. */
  allowInviteOnly: true,
} as const;

export type InviteAttendeeInput = {
  eventId: string;
  /** The caller's session org. Tenancy is checked here, never assumed from `eventId`. */
  orgId: string;
  /** `Admin.id` of whoever pressed the button. Null for a script. */
  adminId?: string | null;
  ticketTypeId: string;
  name: string;
  email: string;
  phone?: string | null;
  /**
   * Free text recorded on the order — "Co-host", "Volunteer, gate 2", "Speaker's guest".
   *
   * A string rather than an enum on purpose. The role of an invited person is the organizer's
   * vocabulary, not ours, and a `HOST | CO_HOST | VOLUNTEER | GUEST` column would be a migration
   * plus a widening of every export and DTO to record something the tier name and this note
   * already say. If invites later need to be *filtered* by role, that is the moment to earn the
   * column.
   */
  note?: string | null;
  /**
   * Answers to the event's registration fields, split by scope exactly as checkout splits them.
   *
   * Two maps rather than one, because `FieldScope` is a real distinction and merging them would
   * mean guessing which scope an id belongs to — `validateSubmission()` already knows, and this
   * is its input shape minus the multi-ticket plan an invite cannot have.
   *
   * Validated inside `createPendingOrder()` exactly as a buyer's are: this path relaxes the
   * *sales* gates, never the form. A required field with no answer comes back as `FORM_INVALID`
   * with issues attached, which is why the dashboard renders the event's required questions on
   * the invite form rather than hoping there are none.
   */
  answers?: { order?: unknown; ticket?: unknown };
  now?: Date;
};

export type InviteFailureReason =
  | CreateOrderFailureReason
  /** No event with that id in the caller's org. */
  | "EVENT_NOT_FOUND"
  /** No such tier on that event, or it is archived. */
  | "TIER_NOT_FOUND"
  /** The tier costs money. See the header. */
  | "TIER_NOT_FREE"
  /**
   * This person already holds a live ticket for this event.
   *
   * The test is an `ISSUED` ticket on `attendeeEmail`, matching the import script's rule and for
   * its reason: identity is the *person*, not the request. Two consequences are deliberate. A
   * **refunded or voided** ticket does not block a re-invite, which is what you want when
   * somebody is being re-issued after a mistake. And a *pending* order does not block one
   * either — an invite has no pending window worth speaking of, since the mint follows the hold
   * within one function call.
   */
  | "ALREADY_INVITED"
  /**
   * The order was written and the seats held, but the mint refused.
   *
   * The order is cancelled and the seats returned before this is returned, so a retry starts
   * clean. In practice unreachable — nothing races a PENDING order created three statements ago
   * — which is exactly why it compensates rather than leaving a held seat behind for somebody
   * to find later.
   */
  | "MINT_FAILED";

export type InviteAttendeeResult =
  | {
      ok: true;
      orderId: string;
      reference: string;
      ticketIds: string[];
      /**
       * Whether the wallet-link email actually went out. **A false here is not a failed
       * invite** — the ticket exists and is valid at `/t/[token]` regardless, which is the whole
       * posture of `fulfillOrder()`. Locally it is always false, because `unusableBaseUrl()`
       * refuses to mail a `localhost` link the recipient could never open.
       */
      delivered: boolean;
      deliveryError: string | null;
      /** Addresses the ticket was mailed to, as reported by the sender. */
      recipients: string[];
    }
  | {
      ok: false;
      reason: InviteFailureReason;
      message: string;
      /** Present for `FORM_INVALID`, so the dashboard can mark the offending fields. */
      issues?: SubmissionIssue[];
    };

/**
 * Issue one comp ticket. One person, one seat, one call.
 *
 * Deliberately singular. A bulk invite is this function in a loop, and it has to be, because
 * every failure here is per-person: a duplicate, a required answer, a full crew tier. A batch
 * that takes eight seats in one hold and refuses on the fifth name has to unwind four people's
 * tickets, and an organizer watching that happen cannot tell which of the eight was the
 * problem. `scripts/import-registrations.ts` reached the same conclusion from the other
 * direction and defaults to `--limit 1`.
 */
export async function inviteAttendee(
  input: InviteAttendeeInput
): Promise<InviteAttendeeResult> {
  const now = input.now ?? new Date();
  const email = input.email.trim();
  const name = input.name.trim();

  // Tenancy first. `TicketType` has no `orgId` of its own — it inherits it through `Event` — so
  // scoping the event by org here is the isolation boundary for everything below.
  const event = await prisma.event.findFirst({
    where: { id: input.eventId, orgId: input.orgId },
    select: {
      id: true,
      ticketTypes: {
        where: { id: input.ticketTypeId },
        select: { id: true, pricePaise: true, archivedAt: true, inviteOnly: true },
      },
    },
  });
  if (!event) {
    return { ok: false, reason: "EVENT_NOT_FOUND", message: "Event not found" };
  }

  const tier = event.ticketTypes[0];
  if (!tier || tier.archivedAt !== null) {
    return { ok: false, reason: "TIER_NOT_FOUND", message: "Ticket type not found" };
  }
  if (tier.pricePaise !== 0) {
    return {
      ok: false,
      reason: "TIER_NOT_FREE",
      message:
        "Invites can only be issued on a free ticket type. Create a ₹0 invite tier — comping a paid tier would record a sale that never happened.",
    };
  }

  // Idempotency. Cheap, and it runs before any seat is reserved.
  //
  // Not a unique index, and it could not be one: the rule is "holds a live ticket", a predicate
  // over `Ticket.status` and an address that legitimately repeats across events and across
  // voided tickets. So this is a read-then-write and it races — two organizers inviting the same
  // person in the same second both win. That is a duplicate ticket for one person, not an
  // oversell: both seats are real, both are counted, and the fix is one refund. The counter
  // predicate is still the only thing standing between any of this and the inventory.
  const existing = await prisma.ticket.findFirst({
    where: {
      order: { eventId: event.id },
      status: "ISSUED",
      attendeeEmail: { equals: email, mode: "insensitive" },
    },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      reason: "ALREADY_INVITED",
      message: `${email} already holds a ticket for this event`,
    };
  }

  const buyer = {
    name,
    email,
    ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
  };

  const pending = await createPendingOrder({
    eventId: event.id,
    buyer,
    items: [{ ticketTypeId: tier.id, quantity: 1 }],
    // The invitee is the attendee. Passed explicitly rather than left to fall back to the buyer:
    // it is the same person here, but `Ticket.attendeeEmail` is what the door reads, what
    // delivery addresses, and what the duplicate check above matches on — so it is stated.
    attendees: [buyer],
    form: {
      order: input.answers?.order ?? {},
      // One ticket, so one entry. `createPendingOrder()` aligns `tickets[i]` positionally with
      // the ticket plan, and an invite's plan is always exactly one seat on one tier.
      tickets: [input.answers?.ticket ?? {}],
    },
    salesGateOverride: INVITE_GATE_OVERRIDE,
    now,
  });

  if (!pending.ok) {
    return {
      ok: false,
      reason: pending.reason,
      message: pending.message,
      ...(pending.issues ? { issues: pending.issues } : {}),
    };
  }

  const paid = await markOrderPaid({
    orderId: pending.order.id,
    // Not MANUAL — see the header.
    reason: "FREE",
    manual: { adminId: input.adminId ?? null, note: input.note?.trim() || null },
    now,
  });

  if (!paid.ok) {
    // Compensation for the one resource acquired before the mint. `cancelPendingOrder()` is
    // already the single definition of "give this order's resources back", and its conditional
    // UPDATE means a mint landing in the same instant wins and this no-ops.
    await cancelPendingOrder(pending.order.id, {
      status: "FAILED",
      reason: `Invite mint failed: ${paid.reason}`,
    });
    return { ok: false, reason: "MINT_FAILED", message: paid.message };
  }

  return {
    ok: true,
    orderId: paid.orderId,
    reference: paid.reference,
    ticketIds: paid.ticketIds,
    delivered: paid.delivery?.delivered ?? false,
    deliveryError: paid.delivery?.error ?? null,
    recipients: paid.delivery?.recipients ?? [],
  };
}
