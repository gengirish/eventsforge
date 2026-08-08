-- Ticket hand-over. BLUEPRINT.md 1.3 listed transfer as out of MVP scope; this brings it in.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- Additive only: one enum, three enum values, one table, one partial unique index. Nothing
-- existing is altered or dropped, so this is safe to apply while an event is live.
--
-- The design decision this schema encodes: a transfer is TWO-STEP, and raising one does not
-- touch the ticket. The ticket moves only when the incoming holder claims it, so an ignored
-- transfer email leaves the original holder with a working ticket rather than stranding a
-- paid seat that nobody can use and nobody notices.
--
-- ALTER TYPE ... ADD VALUE runs inside Prisma's migration transaction. Postgres 12+ permits
-- that as long as the new value is not USED in the same transaction, and nothing below uses
-- them -- they are written by application code on a later connection.

-- 1. Transfer lifecycle. Every terminal state is reached by a conditional UPDATE gated on
--    'PENDING', the same one-shot latch shape as check-in, so a replayed claim link is a
--    no-op rather than a second hand-over.
CREATE TYPE "TicketTransferStatus" AS ENUM ('PENDING', 'CLAIMED', 'CANCELLED', 'EXPIRED');

-- 2. Notification types for the three messages a transfer produces.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'TICKET_TRANSFER_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'TICKET_TRANSFER_COMPLETED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'TICKET_TRANSFER_CANCELLED';

-- 3. The transfer row.
--
--    "fromName"/"fromEmail" are snapshots, not joins. Claiming OVERWRITES
--    "Ticket"."attendeeName"/"attendeeEmail" -- without the snapshot the audit trail is
--    destroyed by the very operation it exists to record, and a dispute at the door has
--    nothing to appeal to.
CREATE TABLE "TicketTransfer" (
    "id"                 TEXT NOT NULL,
    "orgId"              TEXT NOT NULL,
    "eventId"            TEXT NOT NULL,
    "ticketId"           TEXT NOT NULL,
    "claimToken"         TEXT NOT NULL,
    "status"             "TicketTransferStatus" NOT NULL DEFAULT 'PENDING',
    "toEmail"            TEXT NOT NULL,
    "toName"             TEXT,
    "fromName"           TEXT NOT NULL,
    "fromEmail"          TEXT,
    "initiatedByAdminId" TEXT,
    "expiresAt"          TIMESTAMPTZ(3) NOT NULL,
    "claimedAt"          TIMESTAMPTZ(3),
    "cancelledAt"        TIMESTAMPTZ(3),
    "note"               TEXT,
    "createdAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"          TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TicketTransfer_pkey" PRIMARY KEY ("id")
);

-- Tenant isolation at the Postgres level, as every scoped table does. ON DELETE CASCADE from
-- the ticket: a deleted ticket's pending hand-over is meaningless, and a claim link pointing
-- at nothing is worse than no link.
ALTER TABLE "TicketTransfer"
  ADD CONSTRAINT "TicketTransfer_orgId_fkey"
  FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TicketTransfer"
  ADD CONSTRAINT "TicketTransfer_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TicketTransfer"
  ADD CONSTRAINT "TicketTransfer_ticketId_fkey"
  FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- SET NULL, not CASCADE: an admin leaving the org must not delete the record of a transfer
-- they performed. The same posture "Ticket"."checkedInById" already takes.
ALTER TABLE "TicketTransfer"
  ADD CONSTRAINT "TicketTransfer_initiatedByAdminId_fkey"
  FOREIGN KEY ("initiatedByAdminId") REFERENCES "Admin"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "TicketTransfer_claimToken_key" ON "TicketTransfer"("claimToken");
CREATE INDEX "TicketTransfer_ticketId_idx"           ON "TicketTransfer"("ticketId");
CREATE INDEX "TicketTransfer_orgId_status_idx"       ON "TicketTransfer"("orgId", "status");
CREATE INDEX "TicketTransfer_eventId_status_idx"     ON "TicketTransfer"("eventId", "status");
CREATE INDEX "TicketTransfer_claimToken_idx"         ON "TicketTransfer"("claimToken");

-- 4. THE GUARD: at most one live offer per ticket.
--
--    A PARTIAL unique index, so terminal rows (CLAIMED / CANCELLED / EXPIRED) accumulate
--    freely as history while only one PENDING row can exist. Two people cannot each be holding
--    a valid claim link for the same seat, and that is enforced by Postgres rather than by a
--    read-then-insert in application code that loses the race under a double-clicked button.
--
--    Prisma has no syntax for a partial unique index, so this is raw and the model carries a
--    plain @@index instead. Do not "tidy" it away.
CREATE UNIQUE INDEX "TicketTransfer_one_pending_per_ticket"
  ON "TicketTransfer" ("ticketId")
  WHERE "status" = 'PENDING';
