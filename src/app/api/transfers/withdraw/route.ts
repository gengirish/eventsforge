import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { notifyTransferCancelled } from "@/lib/notifications";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  cancelTransfer,
  pendingTransferForTicket,
  ticketByToken,
  transferMailContext,
} from "@/lib/transfers";
import { firstIssueMessage, transferWithdrawSchema } from "@/lib/validations";

/**
 * POST /api/transfers/withdraw — the holder takes back an offer nobody has claimed yet.
 *
 * Public, authorized by the ticket's bearer token, same as `POST /api/transfers`. Withdrawing is
 * the inverse of an action the same credential already permits, so it grants nothing new.
 *
 * Racing a claim is safe by construction: `cancelTransfer()` is a conditional UPDATE gated on
 * `PENDING`, and so is the claim. Exactly one of them wins, and the loser is told which.
 */

const WITHDRAW_LIMIT = 10;
const WITHDRAW_WINDOW_MS = 60 * 60_000;

export type TransferWithdrawDto = { withdrawn: true; toEmail: string };

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const raw = await req.json().catch(() => null);
  const parsed = transferWithdrawSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);

  const allowed = await rateLimitAsync(
    `transfer-withdraw:${getClientIp(req)}`,
    WITHDRAW_LIMIT,
    WITHDRAW_WINDOW_MS
  );
  if (!allowed) return apiError("Too many attempts. Try again shortly.", 429);

  const ticket = await ticketByToken(parsed.data.ticketToken);
  if (!ticket) return apiError("Ticket not found", 404);

  const pending = await pendingTransferForTicket(ticket.id);
  if (!pending) return apiError("There is no transfer waiting to be claimed", 409);

  const ctx = await transferMailContext(pending.id);
  const result = await cancelTransfer({
    orgId: ticket.orgId,
    transferId: pending.id,
    note: "Withdrawn by the ticket holder",
  });
  if (!result.ok) {
    // NOT_PENDING here means a claim landed in the moment between the read above and this
    // update. The ticket has already changed hands; say so plainly rather than reporting a
    // generic failure the holder cannot act on.
    return apiError(
      result.reason === "NOT_PENDING"
        ? "This transfer was claimed a moment ago and can no longer be withdrawn."
        : result.message,
      409
    );
  }

  if (ctx) {
    await notifyTransferCancelled({
      orgId: ctx.orgId,
      transferId: pending.id,
      ticketId: ctx.ticketId,
      toEmail: result.transfer.toEmail,
      toName: result.transfer.toName,
      fromName: result.transfer.fromName,
      eventTitle: ctx.eventTitle,
    });
  }

  return apiOk<TransferWithdrawDto>({ withdrawn: true, toEmail: result.transfer.toEmail });
});
