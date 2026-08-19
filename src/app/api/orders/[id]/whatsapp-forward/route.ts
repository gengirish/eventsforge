import type { NextRequest } from "next/server";
import { formatEventWindow } from "@/components/format";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { siteUrl, unusableBaseUrl } from "@/lib/site-url";
import { buildOrderForwards } from "@/lib/whatsapp-forward";
import { shareVenueLine } from "@/lib/whatsapp-share";
import type { OrderWhatsappForwardDto } from "@/app/api/_dto";

/**
 * GET /api/orders/[id]/whatsapp-forward — the `wa.me` links for one paid order, one per current
 * holder. MANAGER+, org-scoped.
 *
 * **It sends nothing.** That is the entire difference from its neighbour
 * `POST /api/orders/[id]/whatsapp`, which sends from the platform's number through the hub and
 * needs a key, an opt-in row and an approved template. This route composes a message and hands it
 * back; the organizer's own WhatsApp sends it, so it works with the hub unconfigured and with
 * nobody opted in — which today is every contact. Nothing is written: no `NotificationLog`, no
 * `deliveredAt`, no rate limit, because there is nothing to flood. It is a **read**, hence GET.
 *
 * **Why a route at all, when the dashboard could have rendered the links server-side.** The message
 * is built around `/t/<token>`, and `OrderTicketRow` deliberately carries no token — so
 * server-rendering the links would put a bearer credential for every ticket into the HTML of a page
 * an organizer leaves open, on every visit, whether or not anyone ever forwards anything. Behind a
 * route they are fetched when the button is pressed and not before. The tokens still reach that
 * browser — a link *is* the message — so this narrows the window rather than closing it, which is
 * why the response is `no-store`: it must not be sat on by any cache between here and there.
 *
 * The `unusableBaseUrl()` guard applies in full, unlike on the wallet page. There the sender is
 * looking at the origin they are about to paste; here the *recipient* is somebody else, and a
 * `localhost` link is dead on arrival with no way for them to tell — the exact failure the guard
 * was extracted for.
 *
 * Which tickets go in which message is `buildOrderForwards()`, not this file. See it for why a
 * transferred ticket's link must never travel in the buyer's message.
 */

type Ctx = { params: Promise<{ id: string }> };

export const GET = withApiErrors(async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  const order = await prisma.order.findFirst({
    where: { id, orgId: session.orgId },
    select: {
      id: true,
      status: true,
      buyerName: true,
      buyerPhone: true,
      event: {
        select: {
          title: true,
          startsAt: true,
          endsAt: true,
          timezone: true,
          isOnline: true,
          venueName: true,
          city: true,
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

  const targets = buildOrderForwards({
    base,
    eventTitle: order.event.title,
    when: formatEventWindow(
      order.event.startsAt.toISOString(),
      order.event.endsAt.toISOString(),
      order.event.timezone
    ),
    place: shareVenueLine(order.event),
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

  const res = apiOk<OrderWhatsappForwardDto>({ targets });
  // Bearer tokens in a URL in a body. Nothing between here and the tab that asked may keep it.
  res.headers.set("Cache-Control", "no-store, private");
  return res;
});
