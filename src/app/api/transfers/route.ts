import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { notifyTransferRequested } from "@/lib/notifications";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  initiateTransfer,
  ticketByToken,
  transferMailContext,
  type InitiateFailureReason,
} from "@/lib/transfers";
import { firstIssueMessage, transferCreateSchema } from "@/lib/validations";

/**
 * POST /api/transfers — the holder offers their ticket to somebody else.
 *
 * **Public, and authorized by the ticket's own bearer token.** Attendees have no accounts
 * (BLUEPRINT §2), and the token in `/t/[token]` is already the credential that renders the
 * ticket. Requiring anything more would mean inventing attendee auth, which §2 explicitly
 * forbids without revisiting the whole design.
 *
 * That does mean whoever holds the link can give the ticket away. Worth being clear-eyed about
 * the delta: forwarding the link already shares the ticket today, and the first person through
 * the door wins. What transfer adds is the ability to *take* it permanently — which is why the
 * outgoing holder is emailed the moment a claim lands (see `notifyTransferCompleted`), rather
 * than discovering it at the door.
 *
 * Nothing about the ticket changes here. This writes one `TicketTransfer` row and sends one
 * email; the ticket moves only when the recipient claims it.
 */

const CREATE_LIMIT = 5;
const CREATE_WINDOW_MS = 60 * 60_000;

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

export type TransferCreateDto = {
  transferId: string;
  toEmail: string;
  expiresAt: string;
  /** False when the row was written but the claim email did not go out — the offer exists and
   *  nobody has been told, which the caller must surface rather than swallow. */
  emailed: boolean;
  emailError: string | null;
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const raw = await req.json().catch(() => null);
  const parsed = transferCreateSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;

  // Per IP: the ticket token is the thing being guessed at, so keying the limit on it would let
  // an attacker with many tokens through and would also leak, by timing, which tokens are real.
  const allowed = await rateLimitAsync(
    `transfer-create:${getClientIp(req)}`,
    CREATE_LIMIT,
    CREATE_WINDOW_MS
  );
  if (!allowed) {
    return apiError("Too many transfer requests. Try again in a little while.", 429);
  }

  const ticket = await ticketByToken(input.ticketToken);
  // Same 404 for a bad token and for a token that is not this ticket's — never confirm that a
  // token exists.
  if (!ticket) return apiError("Ticket not found", 404);

  const result = await initiateTransfer({
    orgId: ticket.orgId,
    ticketId: ticket.id,
    toEmail: input.toEmail,
    toName: input.toName ?? null,
    // No admin: the holder did this themselves. The distinction is recorded, not inferred.
    initiatedByAdminId: null,
  });
  if (!result.ok) return apiError(result.message, FAILURE_STATUS[result.reason]);

  const ctx = await transferMailContext(result.transfer.id);
  const mailed = ctx
    ? await notifyTransferRequested({
        orgId: ctx.orgId,
        transferId: result.transfer.id,
        ticketId: ctx.ticketId,
        claimToken: result.claimToken,
        toEmail: result.transfer.toEmail,
        toName: result.transfer.toName,
        fromName: result.transfer.fromName,
        eventTitle: ctx.eventTitle,
        eventWhen: ctx.eventWhen,
        eventWhere: ctx.eventWhere,
        expiresAt: result.transfer.expiresAt,
        timezone: ctx.timezone,
      })
    : { sent: false, error: "Could not load event details for the email" };

  return apiOk<TransferCreateDto>(
    {
      transferId: result.transfer.id,
      toEmail: result.transfer.toEmail,
      expiresAt: result.transfer.expiresAt.toISOString(),
      emailed: mailed.sent,
      emailError: mailed.error,
    },
    201
  );
});
