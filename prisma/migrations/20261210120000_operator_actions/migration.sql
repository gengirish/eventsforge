-- Operator change log. 2026-12-10.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- One append-only row per platform-operator write (plan, limits, fees, settlements), written by
-- src/lib/operators.ts recordOperatorAction(). Nothing on any organizer or buyer path reads or
-- writes this table, so it is safe to apply before or after the code that uses it -- but apply it
-- FIRST: the new admin routes insert into it, and an insert into a missing table fails the write.
--
-- orgId is SET NULL on org deletion (orgSlug is a snapshot), so deleting an org -- including
-- scripts/purge-e2e-records.mjs -- never fails on this table and the history keeps its name.

-- CreateEnum
CREATE TYPE "OperatorActorKind" AS ENUM ('CLERK', 'ADMIN_SECRET');

-- CreateEnum
CREATE TYPE "OperatorActionKind" AS ENUM ('PLAN_SET', 'LIMITS_SET', 'ORG_FEE_SET', 'PLATFORM_FEE_SET', 'SETTLEMENT_CUT', 'SETTLEMENT_PAID');

-- CreateTable
CREATE TABLE "OperatorAction" (
    "id" TEXT NOT NULL,
    "kind" "OperatorActionKind" NOT NULL,
    "actorKind" "OperatorActorKind" NOT NULL,
    "actorId" TEXT,
    "actorLabel" TEXT,
    "orgId" TEXT,
    "orgSlug" TEXT,
    "reason" TEXT,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OperatorAction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OperatorAction_orgId_createdAt_idx" ON "OperatorAction"("orgId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "OperatorAction_kind_createdAt_idx" ON "OperatorAction"("kind", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "OperatorAction_createdAt_idx" ON "OperatorAction"("createdAt" DESC);

-- AddForeignKey
ALTER TABLE "OperatorAction" ADD CONSTRAINT "OperatorAction_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A Clerk actor always names the user; the shared secret never claims to be anyone.
ALTER TABLE "OperatorAction"
  ADD CONSTRAINT "OperatorAction_actor_complete"
  CHECK (("actorKind" = 'CLERK') = ("actorId" IS NOT NULL));

-- A reason is bounded so a pasted document cannot land in the log.
ALTER TABLE "OperatorAction"
  ADD CONSTRAINT "OperatorAction_reason_length"
  CHECK ("reason" IS NULL OR char_length("reason") <= 500);
