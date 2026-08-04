-- Refund guards. PLAN-REFUNDS-SCANNER.md R0, BLUEPRINT.md 4.4 and 4.6.
--
-- NOTE: this file is deliberately pure ASCII, for the reason spelled out at the top of
-- 0003_scanner_pin_hash -- a WIN1252 cluster rejects non-ASCII comment characters with
-- SQLSTATE 22P05 and fails the whole migration. Keep it that way.
--
-- Three things, none of which application code can enforce on its own:
--
--   1. "Refund"."requestKey"        -- a UNIQUE idempotency key. Refund creation is reachable
--      from a dashboard button, POST /api/refunds/[id]/retry and the drain cron. A
--      read-then-insert in application code loses that race; a unique index does not. The
--      second insert fails with 23505 (Prisma P2002) and the caller treats it as "already
--      queued". Nullable, because the Refund rows escalateUnfulfillablePayment() has
--      already written carry no key -- and NULLs do not collide in a Postgres unique index,
--      so the backlog stays insertable and future rows stay guarded.
--
--   2. "Refund"."feePortionPaise"   -- the platform fee returned to the buyer as part of THIS
--      refund. The product rule is that the fee comes back in full on any refund, partial or
--      full. It is recorded per refund row and NOT by rewriting "Order"."platformFeePaise",
--      because that column (with platformFeeBpsSnapshot / feeBearerSnapshot) is a historical
--      snapshot of what the organizer was actually charged, and CLAUDE.md is explicit that a
--      historical fee is never recomputed or edited. Rewriting it would also destroy the
--      audit trail for the first of two partial refunds. See the doc comment on the field in
--      schema.prisma before changing this.
--
--   3. "Order_refunded_check"       -- the money analogue of "TicketType_quantity_check"
--      (migration 0001). refundedPaise is bumped by a conditional UPDATE
--      (WHERE "refundedPaise" + $amt <= "totalPaise") so concurrent partial refunds cannot
--      sum past the total. That conditional UPDATE is the guard; this CHECK is the backstop
--      that turns drifted refund math into a failed write with a stack trace instead of a
--      ledger discrepancy nobody notices for a month.
--
-- Prisma has no schema-level representation for a CHECK constraint, so it lives here as raw
-- SQL and MUST survive every subsequent migration on "Order". `prisma migrate diff` will
-- never re-emit it -- if a later migration recreates the table, re-add it in the same
-- migration. scripts/verify-constraints.mjs asserts it, and runs in the integration CI job.
-- Verify by hand with:
--   SELECT conname FROM pg_constraint WHERE conname = 'Order_refunded_check';

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "requestKey" TEXT,
ADD COLUMN     "feePortionPaise" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "Refund_requestKey_key" ON "Refund"("requestKey");

-- CreateIndex
-- The drain cron's access path: PENDING refunds, oldest first.
CREATE INDEX "Refund_status_createdAt_idx" ON "Refund"("status", "createdAt");

-- Money invariant on "Order". No refund may return more than the buyer paid, and a refund
-- total can never go negative.
--
-- ADD CONSTRAINT ... CHECK takes ACCESS EXCLUSIVE and scans the table to validate existing
-- rows. Nothing writes "refundedPaise" today (grep: src/lib/checkout.ts reads it only), so
-- every existing row is 0 and the scan is trivial. If "Order" is ever large enough for the
-- lock to matter, the two-step form is ADD CONSTRAINT ... NOT VALID followed by a separate
-- VALIDATE CONSTRAINT, which takes only SHARE UPDATE EXCLUSIVE.
ALTER TABLE "Order" ADD CONSTRAINT "Order_refunded_check" CHECK ("refundedPaise" >= 0 AND "refundedPaise" <= "totalPaise");
