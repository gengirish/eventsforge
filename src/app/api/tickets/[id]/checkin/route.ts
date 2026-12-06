import type { NextRequest } from "next/server";
import { apiError, apiOk, requireScannerAccess, withApiErrors } from "@/lib/auth";
import { firstIssueMessage, ticketCheckinSchema } from "@/lib/validations";
import { checkInTicket, type CheckinForbiddenReason } from "@/lib/checkin";

/**
 * POST /api/tickets/[id]/checkin — the door. BLUEPRINT §4.3, CLAUDE.md "Check-in",
 * PLAN-REFUNDS-SCANNER.md §S2.
 *
 * Self-verifying (src/middleware.ts) — a PIN-only door volunteer has no Clerk session, so
 * authentication for this route happens inside the handler via `requireScannerAccess()`
 * rather than in middleware. Parse happens first because `requireScannerAccess()` needs
 * `eventId` out of the body before it can decide "does this identity's access cover this
 * event" — the parse → authorize ordering CLAUDE.md's route shape describes still holds, it
 * is just that authorize depends on parse's output here.
 *
 * **The server is authoritative regardless of what the scanner verified locally.** A
 * client-side HMAC check decides what to *render* while the scanner is offline; it is never
 * authorization. This handler re-verifies the QR signature itself (`verifyTicketQr`) and only
 * then attempts the conditional UPDATE that is the actual latch — the same one two racing
 * requests, or a replayed offline-queue entry, resolve against identically:
 *
 *     UPDATE "Ticket" SET "checkedInAt" = now(), "checkedInById" = $adminId,
 *            "checkInSource" = $src
 *     WHERE id = $id AND "checkedInAt" IS NULL AND status = 'ISSUED'
 *
 * Zero rows affected is not an error — it is the *second* scan of an already-checked-in
 * ticket, and the client (replaying its offline queue or a person's phone buzzing twice) needs
 * the exact same 409 body every time it happens, carrying the *original* check-in's timestamp
 * and who did it, not a fresh one.
 */

type Ctx = { params: Promise<{ id: string }> };

export type CheckinSuccessDto = { name: string; tierName: string; checkedInAt: string };

/** The three domain outcomes a scanner renders red for. Never a generic "error" — CLAUDE.md
 * and PLAN-REFUNDS-SCANNER.md §S4 are explicit that a generic error is what makes door staff
 * wave people through. */
export type { CheckinForbiddenReason };

export const POST = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const { id } = await ctx.params;

  const raw = await req.json().catch(() => null);
  const parsed = ticketCheckinSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { eventId, qr, code } = parsed.data;

  // Authorize, second — see the file header on why parse comes first here.
  const identity = await requireScannerAccess(eventId);

  const result = await checkInTicket({ eventId, urlTicketId: id, qr, code, identity });

  if (result.ok) {
    return apiOk<CheckinSuccessDto>({
      name: result.name,
      tierName: result.tierName,
      checkedInAt: result.checkedInAt.toISOString(),
    });
  }
  if (result.reason === "ALREADY_CHECKED_IN") {
    return Response.json(
      {
        success: false,
        error: "Already checked in",
        code: "ALREADY_CHECKED_IN",
        alreadyCheckedInAt: result.alreadyCheckedInAt
          ? result.alreadyCheckedInAt.toISOString()
          : null,
        by: result.by,
      },
      { status: 409 }
    );
  }
  return forbidden(result.message, result.reason);
});

/** `apiError` only carries a message; a 403 here also has to carry which red-path reason so
 * the scanner can render the right copy without parsing the sentence. */
function forbidden(message: string, reason: CheckinForbiddenReason): Response {
  return Response.json({ success: false, error: message, reason }, { status: 403 });
}
