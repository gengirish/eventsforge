import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { notifyTransferCancelled, notifyTransferRequested } from "@/lib/notifications";
import {
  cancelTransfer,
  initiateTransfer,
  pendingTransferForTicket,
  transferMailContext,
  type InitiateFailureReason,
} from "@/lib/transfers";
import { firstIssueMessage, transferCreateByOrganizerSchema } from "@/lib/validations";
import type { TransferCreateDto } from "@/app/api/transfers/route";

/**
 * POST   /api/tickets/[id]/transfer — an organizer hands a ticket to somebody else. MANAGER+.
 * DELETE /api/tickets/[id]/transfer — withdraw the pending offer on that ticket. MANAGER+.
 *
 * The organizer half of the same feature the holder drives from `/t/[token]`. Both funnel into
 * `initiateTransfer()` / `cancelTransfer()` so the guards cannot drift apart between the two
 * surfaces — the only difference recorded is `initiatedByAdminId`, which is set here and null
 * there.
 *
 * MANAGER rather than OWNER: no money moves, nothing is minted, no counter changes. It is the
 * attendee-list correction that "the person who booked cannot come" always turns into, and
 * putting it behind OWNER would keep it from whoever is actually working the list.
 *
 * `orgId` comes from the session and is paired with the ticket id in the lookup, so a ticket
 * belonging to another organization is a 404 rather than a 403 that would confirm it exists.
 */

type Ctx = { params: Promise<{ id: string }> };

const FAILURE_STATUS: Record<InitiateFailureReason, number> = {
  TICKET_NOT_FOUND: 404,
  NOT_TRANSFERABLE: 409,
  ALREADY_CHECKED_IN: 409,
  EVENT_OVER: 409,
  SAME_RECIPIENT: 400,
  ALREADY_PENDING: 409,
  ALREADY_TRANSFERRED: 409,
  // The event forbids transfers. 409, like every other "the request is fine, the state says
  // no" refusal here — not 403, which would suggest the caller lacks permission when in fact
  // nobody has it on this event.
  TRANSFERS_DISABLED: 409,
};

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = transferCreateByOrganizerSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const result = await initiateTransfer({
    orgId: session.orgId,
    ticketId: id,
    toEmail: parsed.data.toEmail,
    toName: parsed.data.toName ?? null,
    initiatedByAdminId: session.adminId,
  });
  if (!result.ok) return apiError(result.message, FAILURE_STATUS[result.reason]);

  const mailCtx = await transferMailContext(result.transfer.id);
  const mailed = mailCtx
    ? await notifyTransferRequested({
        orgId: mailCtx.orgId,
        transferId: result.transfer.id,
        ticketId: mailCtx.ticketId,
        claimToken: result.claimToken,
        toEmail: result.transfer.toEmail,
        toName: result.transfer.toName,
        fromName: result.transfer.fromName,
        eventTitle: mailCtx.eventTitle,
        eventWhen: mailCtx.eventWhen,
        eventWhere: mailCtx.eventWhere,
        expiresAt: result.transfer.expiresAt,
        timezone: mailCtx.timezone,
      })
    : { sent: false, error: "Could not load event details for the email" };

  return apiOk<TransferCreateDto>(
    {
      transferId: result.transfer.id,
      toEmail: result.transfer.toEmail,
      expiresAt: result.transfer.expiresAt.toISOString(),
      // Reported rather than swallowed: an offer nobody was told about is an offer nobody can
      // accept, and the organizer is the only one in a position to chase it.
      emailed: mailed.sent,
      emailError: mailed.error,
    },
    201
  );
});

export type TransferCancelDto = { cancelled: true; toEmail: string };

export const DELETE = withApiErrors(async (_req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id } = await ctx.params;

  // Scoped read first: a ticket in another org must 404 here exactly as it does on POST.
  const owned = await pendingTransferForTicketInOrg(id, session.orgId);
  if (!owned) return apiError("There is no transfer waiting to be claimed", 404);

  const mailCtx = await transferMailContext(owned.id);
  const result = await cancelTransfer({
    orgId: session.orgId,
    transferId: owned.id,
    note: `Withdrawn by ${session.adminId}`,
  });
  if (!result.ok) {
    return apiError(
      result.reason === "NOT_PENDING"
        ? "This transfer was claimed a moment ago and can no longer be withdrawn."
        : result.message,
      409
    );
  }

  if (mailCtx) {
    await notifyTransferCancelled({
      orgId: mailCtx.orgId,
      transferId: owned.id,
      ticketId: mailCtx.ticketId,
      toEmail: result.transfer.toEmail,
      toName: result.transfer.toName,
      fromName: result.transfer.fromName,
      eventTitle: mailCtx.eventTitle,
    });
  }

  return apiOk<TransferCancelDto>({ cancelled: true, toEmail: result.transfer.toEmail });
});

/** `pendingTransferForTicket` plus the tenant check the public path does not need. */
async function pendingTransferForTicketInOrg(ticketId: string, orgId: string) {
  const { prisma } = await import("@/lib/prisma");
  const ticket = await prisma.ticket.findFirst({
    where: { id: ticketId, orgId },
    select: { id: true },
  });
  if (!ticket) return null;
  return pendingTransferForTicket(ticket.id);
}
