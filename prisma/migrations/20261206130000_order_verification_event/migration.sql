-- Append-only history of verify / reject decisions on a direct-UPI order (QA P1-3).
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash.
--
-- Order.verificationNote / verifiedAt / verifiedByAdminId hold only the last write, and a reject
-- overwrote them with a machine string. Nothing rendered any of it. This table is the record the
-- verification panel shows. Purely additive: no existing row or column is touched.

CREATE TYPE "OrderVerificationAction" AS ENUM ('VERIFIED', 'REJECTED');

CREATE TABLE "OrderVerificationEvent" (
  "id"         TEXT NOT NULL,
  "orgId"      TEXT NOT NULL,
  "orderId"    TEXT NOT NULL,
  "action"     "OrderVerificationAction" NOT NULL,
  "adminId"    TEXT NOT NULL,
  "actorLabel" TEXT,
  "note"       TEXT,
  "utr"        TEXT,
  "createdAt"  TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "OrderVerificationEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OrderVerificationEvent_orderId_createdAt_idx"
  ON "OrderVerificationEvent"("orderId", "createdAt");
CREATE INDEX "OrderVerificationEvent_orgId_idx" ON "OrderVerificationEvent"("orgId");

ALTER TABLE "OrderVerificationEvent"
  ADD CONSTRAINT "OrderVerificationEvent_orgId_fkey"
  FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrderVerificationEvent"
  ADD CONSTRAINT "OrderVerificationEvent_orderId_fkey"
  FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
