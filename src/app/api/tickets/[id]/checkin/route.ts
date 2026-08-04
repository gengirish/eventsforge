import type { NextRequest } from "next/server";
import { apiError, apiOk, requireScannerAccess, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { firstIssueMessage, ticketCheckinSchema } from "@/lib/validations";
import { verifyTicketQr } from "@/lib/tickets";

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
export type CheckinForbiddenReason = "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE";

const TICKET_SELECT = {
  id: true,
  eventId: true,
  status: true,
  attendeeName: true,
  checkedInAt: true,
  checkedInById: true,
  checkInSource: true,
  ticketType: { select: { name: true } },
  checkedInBy: { select: { name: true, email: true } },
} as const;

type TicketRow = {
  id: string;
  eventId: string;
  status: string;
  attendeeName: string;
  checkedInAt: Date | null;
  checkedInById: string | null;
  checkInSource: string | null;
  ticketType: { name: string };
  checkedInBy: { name: string | null; email: string } | null;
};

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

  let ticketId = id;
  if (qr) {
    const verified = verifyTicketQr(qr);
    if (!verified.ok) {
      return forbidden("This code is not valid", "BAD_SIGNATURE");
    }
    // The URL id is whatever the scanner displayed after its own *local* check; the id decoded
    // by the server's re-verification is the one actually trusted. A mismatch means the URL
    // was tampered with independently of the QR payload — exactly the class of bug a
    // client-side-only check cannot catch.
    if (verified.ticketId !== id) {
      return forbidden("This code is not valid", "BAD_SIGNATURE");
    }
    ticketId = verified.ticketId;
  }

  // Manual code entry has no signature to re-verify — the door staff typed it, which is the
  // trust boundary for that fallback (BLUEPRINT §5.4 / PLAN-REFUNDS-SCANNER.md §S4).
  const ticket: TicketRow | null = qr
    ? await prisma.ticket.findUnique({ where: { id: ticketId }, select: TICKET_SELECT })
    : await prisma.ticket.findFirst({
        where: { code: code as string, eventId },
        select: TICKET_SELECT,
      });

  if (!ticket) {
    return forbidden("This code is not valid", "BAD_SIGNATURE");
  }
  if (ticket.eventId !== eventId) {
    return forbidden("This ticket is for a different event", "WRONG_EVENT");
  }
  if (ticket.status !== "ISSUED") {
    // Covers REFUNDED and VOIDED alike — the response contract names only REFUNDED, and both
    // are "this ticket is no longer good", not a distinction door staff need mid-scan.
    return forbidden("This ticket is no longer valid", "REFUNDED");
  }
  if (ticket.checkedInAt) {
    return conflict(ticket);
  }

  const checkedInAt = new Date();
  const checkedInById = identity.kind === "admin" ? identity.adminId : null;
  // PLAN-REFUNDS-SCANNER.md §S2 attribution decision: a PIN scanner has no `Admin` row, so no
  // new column — the identity lives in `checkInSource` as `"pin:<label>"`, and `"admin"` for a
  // Clerk scanner (whose name/email resolve through the `checkedInBy` relation instead).
  const checkInSource = identity.kind === "admin" ? "admin" : `pin:${identity.label}`;

  // The latch. Re-evaluated against the committed row, so two concurrent scans of the same
  // ticket cannot both win — exactly one `count === 1`.
  const attempt = await prisma.ticket.updateMany({
    where: { id: ticket.id, checkedInAt: null, status: "ISSUED" },
    data: { checkedInAt, checkedInById, checkInSource },
  });

  if (attempt.count === 0) {
    // Lost a race to a concurrent scan between the read above and this write. Re-read the
    // now-current row so the amber screen names the actual winner and the actual first
    // timestamp, not a generic "try again".
    const latest = await prisma.ticket.findUnique({
      where: { id: ticket.id },
      select: TICKET_SELECT,
    });
    if (!latest?.checkedInAt) {
      // Should not happen — the row is either checked in by the winner of the race above, or
      // this handler itself just lost that race — but fail closed rather than report a false
      // 200 if it somehow does.
      return forbidden("This ticket is no longer valid", "REFUNDED");
    }
    return conflict(latest);
  }

  return apiOk<CheckinSuccessDto>({
    name: ticket.attendeeName,
    tierName: ticket.ticketType.name,
    checkedInAt: checkedInAt.toISOString(),
  });
});

/** `apiError` only carries a message; a 403 here also has to carry which red-path reason so
 * the scanner can render the right copy without parsing the sentence. */
function forbidden(message: string, reason: CheckinForbiddenReason): Response {
  return Response.json({ success: false, error: message, reason }, { status: 403 });
}

/**
 * Who checked this ticket in. Resolved from the `Admin` relation when present; a PIN scanner
 * has no `Admin` row, so it falls back to the label embedded in `checkInSource`
 * (`"pin:<label>"`). "Already used" with no *who* is exactly the generic error
 * PLAN-REFUNDS-SCANNER.md §S2 forbids.
 */
function resolveCheckedInBy(ticket: TicketRow): string {
  if (ticket.checkedInBy) return ticket.checkedInBy.name || ticket.checkedInBy.email;
  if (ticket.checkInSource?.startsWith("pin:")) {
    return ticket.checkInSource.slice("pin:".length) || "a door scanner";
  }
  if (ticket.checkInSource === "admin") return "an admin";
  return "a scanner";
}

function conflict(ticket: TicketRow): Response {
  return Response.json(
    {
      success: false,
      error: "Already checked in",
      alreadyCheckedInAt: ticket.checkedInAt ? ticket.checkedInAt.toISOString() : null,
      by: resolveCheckedInBy(ticket),
    },
    { status: 409 }
  );
}
