-- Order attribution (PLAN-ORDER-ATTRIBUTION.md). Additive and nullable: the old code never
-- reads these columns, so migrate BEFORE the deploy that writes them. No backfill — existing
-- orders stay NULL, which means "no link data", which is true of them.

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "referrerHost" VARCHAR(255),
ADD COLUMN     "utmCampaign" VARCHAR(100),
ADD COLUMN     "utmContent" VARCHAR(100),
ADD COLUMN     "utmMedium" VARCHAR(100),
ADD COLUMN     "utmSource" VARCHAR(100),
ADD COLUMN     "utmTerm" VARCHAR(100);

-- CreateIndex
CREATE INDEX "Order_eventId_utmContent_idx" ON "Order"("eventId", "utmContent");
