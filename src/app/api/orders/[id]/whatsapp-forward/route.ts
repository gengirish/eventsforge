import type { NextRequest } from "next/server";
import { formatEventWindow, formatPaise } from "@/components/format";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { siteUrl, unusableBaseUrl } from "@/lib/site-url";
import {
  buildOrderForwards,
  buildOrderStatusForward,
  type MessageKind,
} from "@/lib/whatsapp-forward";
import { shareVenueLine } from "@/lib/whatsapp-share";
import type { OrderWhatsappForwardDto } from "@/app/api/_dto";

/**
 * GET /api/orders/[id]/whatsapp-forward?kind=… — the `wa.me` links for one order, for an
 * organizer to send from their own WhatsApp. MANAGER+, org-scoped.
 *
 * **It sends nothing.** That is the entire difference from its neighbour
 * `POST /api/orders/[id]/whatsapp`, which sends from the platform's number through the hub and
 * needs a key, an opt-in row and an approved template. This route composes a message and hands it
 * back; the organizer's own WhatsApp sends it, so it works with the hub unconfigured and with
 * nobody opted in — which today is every contact. Nothing is written: no `NotificationLog`, no
 * `deliveredAt`, no rate limit, because there is nothing to flood. It is a **read**, hence GET.
 *
 * **Three kinds, one `?kind=` param, defaulting to `ticket` for backward compatibility** — every
 * caller that predates this parameter (`DeliveryPanel`) keeps requesting the exact same URL and
 * gets the exact same response it always did.
 *
 * - `ticket` (default) — one message per current holder, carrying `Ticket.token`. Requires a PAID
 *   order with tickets on it, and the full `unusableBaseUrl()` guard, because the message *is* a
 *   link. See `buildOrderForwards()` for who gets which.
 * - `payment-received` — one message to the buyer, acknowledging a direct-UPI claim that is still
 *   waiting on a human. Requires a claim on file (`upiUtr`/`paymentClaimedAt` set) that has not yet
 *   been verified.
 * - `claim-rejected` — one message to the buyer, right after Reject clears a mistyped reference.
 *   Requires a `UPI_VPA` order that is still PENDING — the state `rejectUpiClaim()` leaves it in.
 *
 * The latter two carry **no link at all** — there is nowhere on this rail to send someone before a
 * ticket exists, and the fix for a rejected claim is retyping the reference on the same checkout
 * tab the buyer is already looking at — so `unusableBaseUrl()` does not apply to them. That guard
 * exists specifically to stop a dead `/t/<token>` link reaching someone who cannot tell it is dead;
 * a message with no URL in it has nothing for the guard to protect.
 *
 * **Why a route at all, when the dashboard could have rendered the links server-side.** The ticket
 * message is built around `/t/<token>`, and `OrderTicketRow` deliberately carries no token — so
 * server-rendering the links would put a bearer credential for every ticket into the HTML of a page
 * an organizer leaves open, on every visit, whether or not anyone ever forwards anything. Behind a
 * route they are fetched when the button is pressed and not before. The tokens still reach that
 * browser — a link *is* the message — so this narrows the window rather than closing it, which is
 * why the response is `no-store`: it must not be sat on by any cache between here and there.
 *
 * The `unusableBaseUrl()` guard, where it applies, applies in full, unlike on the wallet page.
 * There the sender is looking at the origin they are about to paste; here the *recipient* is
 * somebody else, and a `localhost` link is dead on arrival with no way for them to tell — the exact
 * failure the guard was extracted for.
 *
 * Which tickets go in which message is `buildOrderForwards()` / `buildOrderStatusForward()`, not
 * this file. See them for why a transferred ticket's link must never travel in the buyer's message,
 * and why the other two kinds never split by holder at all.
 */

type Ctx = { params: Promise<{ id: string }> };

const VALID_KINDS = new Set<MessageKind>(["ticket", "payment-received", "claim-rejected"]);

export const GET = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  const rawKind = req.nextUrl.searchParams.get("kind") ?? "ticket";
  if (!VALID_KINDS.has(rawKind as MessageKind)) {
    return apiError("Unknown message kind.", 400);
  }
  const kind = rawKind as MessageKind;

  const order = await prisma.order.findFirst({
    where: { id, orgId: session.orgId },
    select: {
      id: true,
      status: true,
      reference: true,
      buyerName: true,
      buyerPhone: true,
      totalPaise: true,
      paymentModeSnapshot: true,
      upiUtr: true,
      paymentClaimedAt: true,
      verifiedAt: true,
      event: {
        select: {
          title: true,
          startsAt: true,
          endsAt: true,
          timezone: true,
          isOnline: true,
          venueName: true,
          city: true,
          attendeeGroupUrl: true,
        },
      },
      tickets: {
        select: {
          id: true,
          code: true,
          token: true,
          attendeeName: true,
          // The current holder's number, kept live by claimTransfer(). Only consulted for a ticket
          // that actually changed hands — see groupByCurrentHolderPhone.
          attendeePhone: true,
          ticketType: { select: { name: true } },
          // Has this ticket ever changed hands? One row is enough to know.
          transfers: { where: { status: "CLAIMED" }, take: 1, select: { id: true } },
        },
        orderBy: { code: "asc" },
      },
    },
  });

  if (!order) {
    return apiError("Order not found", 404);
  }

  let targets: OrderWhatsappForwardDto["targets"];

  if (kind === "ticket") {
    if (order.status !== "PAID") {
      return apiError("Only a paid order has tickets to forward.", 409);
    }
    if (order.tickets.length === 0) {
      return apiError("This order has no tickets to forward.", 409);
    }

    const base = siteUrl();
    const unusable = unusableBaseUrl(base);
    if (unusable) {
      return apiError("Ticket links are not configured for sending yet.", 502);
    }

    targets = buildOrderForwards({
      base,
      eventTitle: order.event.title,
      when: formatEventWindow(
        order.event.startsAt.toISOString(),
        order.event.endsAt.toISOString(),
        order.event.timezone
      ),
      place: shareVenueLine(order.event),
      groupUrl: order.event.attendeeGroupUrl,
      buyer: { name: order.buyerName, phone: order.buyerPhone },
      tickets: order.tickets.map((t) => ({
        id: t.id,
        code: t.code,
        token: t.token,
        tierName: t.ticketType.name,
        attendeeName: t.attendeeName,
        attendeePhone: t.attendeePhone,
        transferred: t.transfers.length > 0,
      })),
    });
  } else {
    // The two order-status kinds only make sense on the direct-UPI rail — there is no "we're
    // verifying it" moment on a gateway order, which confirms itself in seconds via webhook.
    if (order.paymentModeSnapshot !== "UPI_VPA") {
      return apiError("This message only applies to a direct-UPI order.", 409);
    }

    if (kind === "payment-received") {
      if (order.upiUtr === null || order.paymentClaimedAt === null) {
        return apiError("This order has no payment claim to acknowledge yet.", 409);
      }
      if (order.verifiedAt !== null) {
        return apiError("This order has already been verified.", 409);
      }
    }
    // `claim-rejected` has no further precondition beyond the paymentMode check above:
    // `rejectUpiClaim()` NULLs both `upiUtr` and `paymentClaimedAt`, so by the time this kind is
    // requested — right after a successful reject — neither field is left to check against.

    targets = buildOrderStatusForward(kind, {
      eventTitle: order.event.title,
      reference: order.reference,
      amount: formatPaise(order.totalPaise),
      buyer: { name: order.buyerName, phone: order.buyerPhone },
    });
  }

  const res = apiOk<OrderWhatsappForwardDto>({ targets });
  // Bearer tokens in a URL in a body, on the `ticket` kind. Nothing between here and the tab that
  // asked may keep it — and the other two kinds carry no secret, but sharing one posture for the
  // whole route is one fewer thing to get wrong later.
  res.headers.set("Cache-Control", "no-store, private");
  return res;
});
