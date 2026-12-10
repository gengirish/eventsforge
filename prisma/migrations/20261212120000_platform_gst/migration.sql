-- GST at platform and organization level (owner's decision, 2026-12-09).
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash.
--
-- Two taxes, both ADDED ON TOP of the price and shown to the buyer as separate lines:
--   * GST on the ticket value (subtotal - discount), on every rail. The organizer's tax.
--   * GST on the platform fee, so only where a fee exists (the GATEWAY rail). IntelliForge's tax;
--     it follows the fee bearer exactly like the fee does.
--
-- Rates live on "PlatformSetting" (ticketGstBps, feeGstBps) with nullable per-org overrides on
-- "Organization" (NULL = inherit that one rate). src/lib/platform-gst.ts resolveGstRates() is the
-- one definition of the effective rates; only the operator writes them (POST /api/admin/gst).
--
-- NO PRICE MOVES. Both platform rates are seeded at 0 and every org inherits, so the first order
-- after this migration costs exactly what it did before. The operator turns GST on from /admin,
-- between sales: every order snapshots its rates, so a change during a sale window charges early
-- and late buyers on the same tier differently.
--
-- Additive only: the old code never reads these columns and the new columns all default to 0, so
-- the old code can run against this schema. Migrate BEFORE the deploy -- the new code reads the
-- PlatformSetting columns on every checkout.

ALTER TABLE "PlatformSetting"
  ADD COLUMN "ticketGstBps" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "feeGstBps" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "PlatformSetting"
  ADD CONSTRAINT "PlatformSetting_gst_bounds" CHECK (
    "ticketGstBps" BETWEEN 0 AND 4000 AND "feeGstBps" BETWEEN 0 AND 4000
  );

ALTER TABLE "Organization"
  ADD COLUMN "ticketGstBps" INTEGER,
  ADD COLUMN "feeGstBps" INTEGER;

ALTER TABLE "Organization"
  ADD CONSTRAINT "Organization_gst_override_bounds" CHECK (
    ("ticketGstBps" IS NULL OR "ticketGstBps" BETWEEN 0 AND 4000)
    AND ("feeGstBps" IS NULL OR "feeGstBps" BETWEEN 0 AND 4000)
  );

ALTER TABLE "Order"
  ADD COLUMN "ticketGstPaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ticketGstBpsSnapshot" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "feeGstPaise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "feeGstBpsSnapshot" INTEGER NOT NULL DEFAULT 0;

-- Never negative. Not an identity CHECK on totalPaise: rows written before this migration were
-- never asserted against one, and a CHECK that a legacy row fails aborts the ALTER.
ALTER TABLE "Order"
  ADD CONSTRAINT "Order_gst_nonnegative" CHECK (
    "ticketGstPaise" >= 0 AND "feeGstPaise" >= 0
    AND "ticketGstBpsSnapshot" >= 0 AND "feeGstBpsSnapshot" >= 0
  );

ALTER TABLE "Settlement" ADD COLUMN "feeGstPaise" INTEGER NOT NULL DEFAULT 0;

ALTER TYPE "OperatorActionKind" ADD VALUE 'PLATFORM_GST_SET';
ALTER TYPE "OperatorActionKind" ADD VALUE 'ORG_GST_SET';
