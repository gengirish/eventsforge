-- PLAN-SETTLEMENT.md T0 — make the settlement ledger writable.
--
-- `Settlement` and `Order.settlementId` have existed since the initial schema and have NEVER been
-- written to: no route, cron or lib function references either. This migration does not create the
-- ledger, it makes the existing one usable — one new column on `Refund`, one required column and
-- one identifier on `Settlement`, and the two access paths a batch sweep needs.
--
-- Every statement below assumes `Settlement` is empty. The guard at the top turns that assumption
-- into a failed migration rather than a silent bad conversion.

-- ── Guard ────────────────────────────────────────────────────────────────────────────────────
--
-- `Settlement.eventId` becomes NOT NULL below and `Settlement.reference` is added NOT NULL with
-- no default. Both are safe on an empty table and neither has a truthful backfill on a non-empty
-- one: a settlement with no event is a payout nobody can attribute, and inventing references for
-- historical payouts would fabricate identifiers an organizer may already have been quoted.
--
-- If this raises, someone started writing settlements between this plan and this migration. Stop
-- and write a real backfill; do not delete the rows.
DO $$
DECLARE
  existing BIGINT;
BEGIN
  SELECT count(*) INTO existing FROM "Settlement";
  IF existing > 0 THEN
    RAISE EXCEPTION
      'Settlement has % row(s); this migration assumes an empty table. See PLAN-SETTLEMENT.md T0.',
      existing;
  END IF;
END $$;

-- ── Settlement.reference ─────────────────────────────────────────────────────────────────────
--
-- Human-facing, e.g. ST-8KQ2M4. An organizer disputing a payout has to be able to name it, the
-- same way `Order.reference` exists for the money coming in. Unique for the same reason that one
-- is: a reference two payouts share cannot settle an argument.
ALTER TABLE "Settlement" ADD COLUMN "reference" TEXT NOT NULL;
CREATE UNIQUE INDEX "Settlement_reference_key" ON "Settlement"("reference");

-- ── Settlement.eventId — required, and no longer erasable ────────────────────────────────────
--
-- A batch settles exactly one event (PLAN-SETTLEMENT.md D2). Two changes, and the second is the
-- one that matters:
--
--   NOT NULL     — a settlement with no event describes a transfer nobody can attribute.
--   SET NULL  →  NO ACTION
--                `eventId` is the only thing identifying what this batch paid for. Under SET NULL,
--                deleting an event silently erased it and left an orphan row asserting money had
--                moved for an unknown reason. Event deletion is a live path (event-lifecycle.spec.ts),
--                so this was reachable, not theoretical.
--
-- The consequence is deliberate and is the point: **an event that has been settled cannot be
-- deleted.** Financial history outliving a cancelled event is the same argument
-- `Refund.initiatedByAdminId` makes for surviving an admin leaving the org. An organizer who
-- wants such an event out of their list cancels it; DELETE is refused with a foreign key error.
--
-- ⚠️ **NO ACTION, not RESTRICT, and they are not interchangeable here.** Postgres checks RESTRICT
-- immediately and NO ACTION at the end of the statement. `Organization` cascades to BOTH `Event`
-- and `Settlement`, so under RESTRICT `DELETE FROM "Organization"` would abort: the cascade
-- reaches the event while the settlement pointing at it still exists. That would break
-- `scripts/purge-e2e-records.mjs` (which deletes the organization precisely because everything
-- hangs off it), every DB-gated test's `afterAll`, and org deletion generally — for any
-- organization that had ever been settled. NO ACTION lets the end-of-statement check see both
-- rows already gone, while a bare `DELETE FROM "Event"` still fails exactly as intended.
ALTER TABLE "Settlement" ALTER COLUMN "eventId" SET NOT NULL;

ALTER TABLE "Settlement" DROP CONSTRAINT "Settlement_eventId_fkey";
ALTER TABLE "Settlement" ADD CONSTRAINT "Settlement_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- ── Refund.settlementId ──────────────────────────────────────────────────────────────────────
--
-- Which batch has ACCOUNTED FOR this refund — not which batch paid it. No settlement ever moves
-- refund money; this column exists so the carry-forward is exactly-once.
--
-- `cutSettlement()` stamps it from two places. A refund against an order settled by an EARLIER
-- batch is claimed as a debit by this one, because the organizer was already paid a net that did
-- not know about it. A refund against an order this batch is claiming right now is stamped without
-- being debited, because `Order.refundedPaise` already deducted it inside `organizerNetPaise()`.
-- Both end stamped, which is what stops a later batch counting it twice.
--
-- SET NULL matches `Order.settlementId` and carries the same hazard: deleting a Settlement row
-- un-accounts every refund it absorbed, and the next batch debits them again. There is no delete
-- path in the codebase and none may be added.
ALTER TABLE "Refund" ADD COLUMN "settlementId" TEXT;
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_settlementId_fkey"
  FOREIGN KEY ("settlementId") REFERENCES "Settlement"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Settlement read paths ────────────────────────────────────────────────────────────────────
CREATE INDEX "Settlement_orgId_createdAt_idx" ON "Settlement"("orgId", "createdAt");
CREATE INDEX "Settlement_eventId_createdAt_idx" ON "Settlement"("eventId", "createdAt");

-- ── The two sweep indexes ────────────────────────────────────────────────────────────────────
--
-- PARTIAL, and therefore raw SQL — Prisma's schema language cannot express a WHERE clause on an
-- index. Same posture as `Order_org_utr_unique` (upi_vpa_collection); the schema.prisma comments
-- name them so they are not invisible to a reader of the model.
--
-- Partial rather than plain because the predicate is the point: a settled order is settled for
-- ever, so the unsettled set stays small while the table grows without bound. A plain index on
-- ("eventId", "paidAt") would carry every order the event ever sold, for ever, to answer a
-- question only about the ones nobody has been paid for.

-- The order sweep: one event's unsettled paid orders, oldest first. Leads on `eventId`, not
-- `orgId` — the batch claims a single event (D2), and an org-leading index would scan across every
-- event the organization has ever run to find one event's rows.
CREATE INDEX "Order_settlement_sweep" ON "Order"("eventId", "paidAt")
  WHERE "settlementId" IS NULL AND "status" = 'PAID';

-- The adjustment sweep: refunds no batch has accounted for yet. Org-leading rather than
-- event-leading because `Refund` carries `orgId` and not `eventId` — the event scope is applied by
-- the subquery's join back to `Order`, which uses the index above.
CREATE INDEX "Refund_settlement_sweep" ON "Refund"("orgId", "processedAt")
  WHERE "settlementId" IS NULL AND "status" = 'PROCESSED';

-- ── Deliberately absent ──────────────────────────────────────────────────────────────────────
--
-- No CHECK on `Settlement.netPaise`. Unlike `Order_refunded_check` and `TicketType_quantity_check`,
-- a negative value here is CORRECT: a period whose carried-forward refunds exceed its new sales
-- means the organizer owes money back, and clamping it at zero would report a debt as settled.
--
-- No unique constraint on `utrReference`. One real bank transfer may cover several events, and
-- those batches share one reference by design.
