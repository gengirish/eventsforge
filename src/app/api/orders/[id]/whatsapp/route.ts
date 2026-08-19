import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { rateLimitAsync } from "@/lib/rate-limit";
import { notify } from "@/lib/notifications";
import { siteUrl, unusableBaseUrl } from "@/lib/site-url";
import type { OrderWhatsappDto } from "@/app/api/_dto";

/**
 * POST /api/orders/[id]/whatsapp — re-send a paid order's ticket links over WhatsApp. MANAGER+,
 * org-scoped. Mirrors `POST /api/orders/[id]/resend` (`src/app/api/orders/[id]/resend/route.ts`)
 * exactly in shape: same role floor, same rate-limit key (the **order**, not the caller — the
 * harm is one attendee's phone filling up, a property of the order, not of who clicks the
 * button), same "report what the sender actually reached" contract.
 *
 * Deliberately a separate endpoint from `.../resend` rather than a channel flag on it: the two
 * channels have different consent gates (`NotificationPreference.whatsappOptIn`, resolved per
 * holder below) and different failure shapes, and collapsing them would make "resend" silently
 * try a channel nobody asked for.
 *
 * `toPhones` is built from `notify()`'s own outcome, not re-derived — same reasoning as
 * `OrderResendDto.toEmails` (CLAUDE.md's note on `groupByCurrentHolder()`): a panel naming a
 * number the send never reached is worse than no panel.
 *
 * **An empty `toPhones` is success, not a failure status.** WhatsApp is opt-in per contact and
 * the hub itself may be unconfigured (CLAUDE.md, "Notifications" — `deliverWhatsApp()` returns
 * `NOT_CONFIGURED` until the hub is wired), so "nobody on this order is WhatsApp-reachable right
 * now" is an ordinary outcome of pressing the button, not an operational error — the caller
 * renders it as "no WhatsApp-reachable number on file" rather than a red toast. Only a real
 * problem with the *order itself* (not found, not paid, no tickets, or an unusable link base) is
 * a non-2xx response.
 */

type Ctx = { params: Promise<{ id: string }> };

const WHATSAPP_RESEND_LIMIT = 3;
const WHATSAPP_RESEND_WINDOW_MS = 5 * 60_000;

const ORDER_SELECT = {
  id: true,
  status: true,
  eventId: true,
  reference: true,
  buyerName: true,
  buyerPhone: true,
  event: { select: { title: true } },
  tickets: {
    select: {
      id: true,
      code: true,
      token: true,
      attendeeName: true,
      attendeePhone: true,
      transfers: { where: { status: "CLAIMED" }, take: 1, select: { id: true } },
    },
    orderBy: { code: "asc" as const },
  },
} as const;

type HolderGroup = { phone: string; name: string; ticketIds: string[] };

export const POST = withApiErrors(async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  const allowed = await rateLimitAsync(`wa-resend:${id}`, WHATSAPP_RESEND_LIMIT, WHATSAPP_RESEND_WINDOW_MS);
  if (!allowed) {
    return apiError(
      "This order's WhatsApp tickets were re-sent a few times just now. Wait a few minutes before trying again.",
      429
    );
  }

  const order = await prisma.order.findFirst({
    where: { id, orgId: session.orgId },
    select: ORDER_SELECT,
  });
  if (!order) {
    return apiError("Order not found", 404);
  }
  if (order.status !== "PAID") {
    return apiError("Only a paid order has tickets to send.", 409);
  }
  if (order.tickets.length === 0) {
    return apiError("This order has no tickets to send.", 409);
  }

  const base = siteUrl();
  const unusable = unusableBaseUrl(base);
  if (unusable) {
    return apiError("Ticket links are not configured for sending yet.", 502);
  }

  // Current-holder grouping by phone, mirroring `groupByCurrentHolder()`'s rule but on
  // `attendeePhone` rather than `attendeeEmail`: an untransferred ticket belongs to the buyer's
  // phone whatever number is on the ticket row; a transferred one belongs to whichever phone
  // `claimTransfer()` last wrote onto `attendeePhone`.
  const groups = new Map<string, HolderGroup>();
  const orphanTicketIds: string[] = [];
  for (const ticket of order.tickets) {
    const transferred = ticket.transfers.length > 0;
    const phone = (transferred ? ticket.attendeePhone : order.buyerPhone)?.trim() || null;
    const name = transferred ? ticket.attendeeName : order.buyerName;
    if (!phone) {
      orphanTicketIds.push(ticket.id);
      continue;
    }
    let group = groups.get(phone);
    if (!group) {
      group = { phone, name, ticketIds: [] };
      groups.set(phone, group);
    }
    group.ticketIds.push(ticket.id);
  }

  // No holder has a phone on file at all — a normal outcome (`toPhones: []`), not an error; see
  // the file header. `orphanTicketIds` exists only for the log line below.
  if (orphanTicketIds.length > 0) {
    console.warn(
      `[orders/whatsapp] order ${order.id}: no phone on file for tickets ${orphanTicketIds.join(", ")}`
    );
  }

  const byId = new Map(order.tickets.map((t) => [t.id, t]));
  const toPhones: string[] = [];

  for (const group of groups.values()) {
    const mine = group.ticketIds.map((tid) => byId.get(tid)!);
    const links = mine.map((t) => `${t.attendeeName} · ${t.code}: ${base}/t/${t.token}`);
    const shortText = [
      `Hi ${group.name}, here ${mine.length === 1 ? "is your ticket" : "are your tickets"} for ${order.event.title}:`,
      ...links,
    ].join("\n");

    const pref = await prisma.notificationPreference.findUnique({
      where: { phone: group.phone },
      select: { whatsappOptIn: true },
    });

    const result = await notify(
      {
        orgId: session.orgId,
        name: group.name,
        phone: group.phone,
        whatsappOptIn: pref?.whatsappOptIn ?? false,
      },
      "TICKET_ISSUED",
      {
        subject: `Your ticket${mine.length === 1 ? "" : "s"} for ${order.event.title}`,
        text: shortText,
        short: shortText,
      },
      { orderId: order.id }
    );

    if (result.delivered) {
      toPhones.push(group.phone);
    } else {
      const reason = result.outcomes.map((o) => `${o.channel}: ${o.error ?? "failed"}`).join("; ");
      console.warn(
        `[orders/whatsapp] order ${order.id}: ${group.phone} not reached (${reason || "not opted in to WhatsApp"})`
      );
    }
  }

  // Whatever fraction of holders were actually reached — including zero — is a successful
  // response. See the file header: an empty list is a normal outcome, not a failure status.
  return apiOk<OrderWhatsappDto>({
    toPhones,
    resentAt: new Date().toISOString(),
  });
});
