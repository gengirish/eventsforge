-- Organization plans. Product decision of 2026-12-04, for go-to-market.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- FREE is capped (src/lib/plans.ts: 1 live event, 100 seats per event, no FILE questions, no
-- Razorpay Connect). PARTNER and PRO are unlimited. The limits are enforced in application code
-- at the moment an organizer configures something, never at checkout, so this migration changes
-- nothing about any page that is live today.
--
-- EVERY existing organization lands on FREE, by the column default. That is the owner's
-- explicit choice, not an oversight: an org already over a FREE limit keeps every live event
-- selling, and is refused only on its next publish or capacity increase. The operator raises an
-- org with POST /api/admin/orgs/plan.

CREATE TYPE "OrgPlan" AS ENUM ('FREE', 'PARTNER', 'PRO');

ALTER TABLE "Organization"
  ADD COLUMN "plan" "OrgPlan" NOT NULL DEFAULT 'FREE',
  ADD COLUMN "planUpdatedAt" TIMESTAMPTZ(3);
