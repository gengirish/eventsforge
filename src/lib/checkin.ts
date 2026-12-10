import { prisma } from "@/lib/prisma";
import { verifyTicketQr } from "@/lib/tickets";
import type { ScannerIdentity } from "@/lib/auth";

/**
 * Door check-in — BLUEPRINT §4.3, CLAUDE.md "Check-in", PLAN-REFUNDS-SCANNER.md §S2.
 *
 * Lives in `src/lib/` so the route stays parse → authorize → delegate → shape, and so the latch
 * can be driven by a concurrency test without an HTTP server.
 *
 * **The server is authoritative regardless of what the scanner verified locally.** A
 * client-side HMAC check decides what to *render* while the scanner is offline; it is never
 * authorization. This function re-verifies the QR signature itself (`verifyTicketQr`) and only
 * then attempts the conditional UPDATE that is the actual latch — the same one two racing
 * requests, or a replayed offline-queue entry, resolve against identically:
 *
 *     UPDATE "Ticket" SET "checkedInAt" = now(), "checkedInById" = $adminId,
 *            "checkInSource" = $src
 *     WHERE id = $id AND "checkedInAt" IS NULL AND status = 'ISSUED'
 *
 * Zero rows affected is not an error — it is the *second* scan of an already-checked-in
 * ticket, and the client (replaying its offline queue or a person's phone buzzing twice) needs
 * the exact same answer every time it happens, carrying the *original* check-in's timestamp
 * and who did it, not a fresh one.
 */

export type CheckinForbiddenReason = "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE";

export type CheckinInput = {
  eventId: string;
  /** The `[id]` path segment the scanner displayed. Trusted only when it matches the QR. */
  urlTicketId: string;
  qr?: string;
  code?: string;
  identity: ScannerIdentity;
  now?: Date;
};

export type CheckinResult =
  | { ok: true; ticketId: string; name: string; tierName: string; checkedInAt: Date }
  | {
      ok: false;
      reason: "ALREADY_CHECKED_IN";
      ticketId: string;
      alreadyCheckedInAt: Date | null;
      by: string;
    }
  | { ok: false; reason: CheckinForbiddenReason; message: string };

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

function forbidden(reason: CheckinForbiddenReason, message: string): CheckinResult {
  return { ok: false, reason, message };
}

export async function checkInTicket(input: CheckinInput): Promise<CheckinResult> {
  const { eventId, urlTicketId, qr, code, identity } = input;

  let ticketId = urlTicketId;
  if (qr) {
    const verified = verifyTicketQr(qr);
    if (!verified.ok) {
      return forbidden("BAD_SIGNATURE", "This code is not valid");
    }
    // The URL id is whatever the scanner displayed after its own *local* check; the id decoded
    // by the server's re-verification is the one actually trusted. A mismatch means the URL
    // was tampered with independently of the QR payload — exactly the class of bug a
    // client-side-only check cannot catch.
    if (verified.ticketId !== urlTicketId) {
      return forbidden("BAD_SIGNATURE", "This code is not valid");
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
    return forbidden("BAD_SIGNATURE", "This code is not valid");
  }
  if (ticket.eventId !== eventId) {
    return forbidden("WRONG_EVENT", "This ticket is for a different event");
  }
  if (ticket.status !== "ISSUED") {
    // Covers REFUNDED and VOIDED alike — the response contract names only REFUNDED, and both
    // are "this ticket is no longer good", not a distinction door staff need mid-scan.
    return forbidden("REFUNDED", "This ticket is no longer valid");
  }
  if (ticket.checkedInAt) {
    return conflict(ticket);
  }

  const checkedInAt = input.now ?? new Date();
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
      // this call itself just lost that race — but fail closed rather than report a false
      // success if it somehow does.
      return forbidden("REFUNDED", "This ticket is no longer valid");
    }
    return conflict(latest);
  }

  return {
    ok: true,
    ticketId: ticket.id,
    name: ticket.attendeeName,
    tierName: ticket.ticketType.name,
    checkedInAt,
  };
}

/**
 * Who checked this ticket in. Resolved from the `Admin` relation when present; a PIN scanner
 * has no `Admin` row, so it falls back to the label embedded in `checkInSource`
 * (`"pin:<label>"`). "Already used" with no *who* is exactly the generic error
 * PLAN-REFUNDS-SCANNER.md §S2 forbids.
 */
function resolveCheckedInBy(ticket: TicketRow): string {
  return checkedInByLabel(ticket);
}

/**
 * The one definition of that rule, exported because the manifest and its delta now carry it for
 * every admitted ticket (docs/scanner/PROPOSAL-progress.md §A). A second copy is how a phone
 * offline at the door would say "by Gate 3" while the 409 the same ticket earns online says
 * "by a door scanner" — two answers to one question, at the one place it gets asked.
 */
/** Longest "Scanned by" label the server sends; the scanner's delta parser allows 200. */
export const CHECKED_IN_BY_MAX = 60;

export function checkedInByLabel(ticket: {
  checkedInBy: { name: string | null; email: string } | null;
  checkInSource: string | null;
}): string {
  // Never the email. This label now ships in every PIN volunteer's manifest and sits in their
  // phone's IndexedDB, and `Admin.name` is "" for a Clerk user with no profile name — so the
  // old `name || email` fallback copied an organizer's address to every door phone. Capped so a
  // long Clerk name cannot exceed what the scanner's parser accepts and drop the row.
  if (ticket.checkedInBy) return (ticket.checkedInBy.name ?? "").trim().slice(0, CHECKED_IN_BY_MAX) || "an organizer";
  if (ticket.checkInSource?.startsWith("pin:")) {
    return ticket.checkInSource.slice("pin:".length) || "a door scanner";
  }
  if (ticket.checkInSource === "admin") return "an admin";
  return "a scanner";
}

function conflict(ticket: TicketRow): CheckinResult {
  return {
    ok: false,
    reason: "ALREADY_CHECKED_IN",
    ticketId: ticket.id,
    alreadyCheckedInAt: ticket.checkedInAt,
    by: resolveCheckedInBy(ticket),
  };
}
