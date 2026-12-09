-- Per-organization overrides of the plan limits. 2026-12-09.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- A sparse JSON object written only by the platform operator (POST /api/admin/orgs/limits):
-- an absent key inherits the org's plan, a present key wins, and null on a numeric limit means
-- unlimited. src/lib/plan-limits.ts resolveOrgLimits() is the one reader and validates the shape
-- with Zod; this CHECK only guarantees it is an object, so a scalar or array can never be read as
-- "no overrides" by accident.
--
-- Both columns are nullable with no default: every existing org keeps exactly the limits its
-- plan gives it today. Nothing about checkout reads either column.

ALTER TABLE "Organization"
  ADD COLUMN "planOverrides" JSONB,
  ADD COLUMN "planOverridesUpdatedAt" TIMESTAMPTZ(3);

ALTER TABLE "Organization"
  ADD CONSTRAINT "Organization_plan_overrides_object"
  CHECK ("planOverrides" IS NULL OR jsonb_typeof("planOverrides") = 'object');
