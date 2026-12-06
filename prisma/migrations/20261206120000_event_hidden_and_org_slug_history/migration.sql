-- QA fix pack 2026-12-05, Phase 3: D9 (unlisted events) and D10 (editable org slug).
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- ADDITIVE ONLY. One new column with a constant default (no table rewrite on Postgres 11+) and
-- one new table. Nothing existing is renamed, dropped or backfilled; every event keeps
-- hiddenFromPublic = false, which is exactly how every event behaves today.
--
-- ROLLBACK (only if the application code that reads these has been rolled back first):
--   DROP TABLE "OrgSlugHistory";
--   ALTER TABLE "Event" DROP COLUMN "hiddenFromPublic";
-- Dropping OrgSlugHistory forgets old-slug redirects; links to a renamed org's old slug 404.

ALTER TABLE "Event" ADD COLUMN "hiddenFromPublic" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "OrgSlugHistory" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgSlugHistory_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OrgSlugHistory_slug_key" ON "OrgSlugHistory"("slug");
CREATE INDEX "OrgSlugHistory_orgId_idx" ON "OrgSlugHistory"("orgId");

ALTER TABLE "OrgSlugHistory" ADD CONSTRAINT "OrgSlugHistory_orgId_fkey"
    FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
