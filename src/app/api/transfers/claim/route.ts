import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { notifyTransferCompleted } from "@/lib/notifications";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { claimTransfer, type ClaimFailureReason } from "@/lib/transfers";
import { firstIssueMessage, transferClaimSchema } from "@/lib/validations";
import type { AnswerIssue } from "@/lib/registration-forms";

/**
 * POST /api/transfers/claim — the incoming holder accepts, and the ticket changes hands.
 *
 * Public and authorized by the claim token, the same bearer-credential posture as `/t/[token]`.
 *
 * This is the only route in the system that moves a ticket between people. Everything that can
 * fail on input fails before `claimTransfer()` opens its transaction; inside it there are two
 * conditional UPDATEs and the answer writes, so a half-transferred ticket has no window to exist
 * in. A replayed claim link is `NOT_PENDING`, not a second hand-over.
 */

// Deliberately tighter than the create limit. A claim token is a bearer credential and this is
// the endpoint worth brute-forcing; failed guesses cost an attacker a 404 and this bucket.
const CLAIM_LIMIT = 10;
const CLAIM_WINDOW_MS = 10 * 60_000;

const FAILURE_STATUS: Record<ClaimFailureReason, number> = {
  NOT_FOUND: 404,
  NOT_PENDING: 409,
  EXPIRED: 410,
  TICKET_UNAVAILABLE: 409,
  FORM_INVALID: 400,
  ALREADY_TRANSFERRED: 409,
};

export type TransferClaimErrorDto = {
  success: false;
  error: string;
  reason: ClaimFailureReason;
  /** Per-field messages, so the claim form can put each one next to the right input. */
  issues?: AnswerIssue[];
};

export type TransferClaimDto = {
  /** The new bearer link path. The previous holder's is dead as of this response. */
  ticketPath: string;
  code: string;
  attendeeName: string;
};

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const raw = await req.json().catch(() => null);
  const parsed = transferClaimSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;

  const allowed = await rateLimitAsync(
    `transfer-claim:${getClientIp(req)}`,
    CLAIM_LIMIT,
    CLAIM_WINDOW_MS
  );
  if (!allowed) return apiError("Too many attempts. Try again in a few minutes.", 429);

  const result = await claimTransfer({
    claimToken: input.claimToken,
    attendeeName: input.attendeeName,
    attendeePhone: input.attendeePhone ?? null,
    answers: input.answers,
  });

  if (!result.ok) {
    const body: TransferClaimErrorDto = {
      success: false,
      error: result.message,
      reason: result.reason,
      ...(result.issues && result.issues.length > 0 ? { issues: result.issues } : {}),
    };
    return Response.json(body, { status: FAILURE_STATUS[result.reason] });
  }

  // Best effort, after the fact. The ticket has already moved; an email failure must not unwind
  // it, and the new holder is redirected to their ticket regardless.
  await notifyTransferCompleted({
    orgId: result.orgId,
    transferId: result.transferId,
    ticketId: result.ticketId,
    ticketToken: result.token,
    ticketCode: result.code,
    eventTitle: result.eventTitle,
    eventWhen: result.eventWhen,
    eventWhere: result.eventWhere,
    toEmail: result.attendeeEmail,
    toName: result.attendeeName,
    fromEmail: result.previousHolder.email,
    fromName: result.previousHolder.name,
  }).catch((err) => {
    console.error("[transfers] claim notification failed", err);
  });

  return apiOk<TransferClaimDto>({
    ticketPath: `/t/${result.token}`,
    code: result.code,
    attendeeName: result.attendeeName,
  });
});
