-- Platform fee settings: one platform-wide rate, with an optional per-org override.
-- Product decision of 2026-12-06, made together with re-opening the GATEWAY rail
-- (IntelliForge's own Razorpay merchant account) for new events.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- Before this, the take rate lived only on "Organization" (platformFeeBps / platformFeeFlatPaise,
-- NOT NULL DEFAULT 300/300) and was writable by the org's own OWNER through PUT /api/org -- a
-- self-granted discount. After it:
--
--   * "PlatformSetting" holds the platform rate, exactly one row (id = 'default').
--   * "Organization".platformFeeBps / platformFeeFlatPaise become NULLABLE overrides.
--     NULL means "use the platform rate"; src/lib/platform-fees.ts resolveGatewayFee() is the
--     one definition of the effective rate.
--   * Only the operator writes either, through POST /api/admin/fees (ADMIN_SECRET).
--
-- EFFECTIVE RATES DO NOT MOVE. The platform row is seeded at 300/300, and only orgs sitting on
-- exactly 300/300 -- the column default -- are cleared to NULL. Any org with another pair chose
-- it (or had it chosen) deliberately and keeps it as an override; that includes 0/0, which the
-- 20260827090000_restore_platform_fee migration already reset once, so a 0/0 today was set on
-- purpose after that date.
--
-- Historical orders are untouched: each carries platformFeeBpsSnapshot / platformFeePaise, and a
-- historical fee is never recomputed from current settings.

CREATE TABLE "PlatformSetting" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "gatewayFeeBps" INTEGER NOT NULL,
    "gatewayFeeFlatPaise" INTEGER NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "PlatformSetting"
  ADD CONSTRAINT "PlatformSetting_singleton" CHECK ("id" = 'default'),
  ADD CONSTRAINT "PlatformSetting_fee_bounds" CHECK (
    "gatewayFeeBps" BETWEEN 0 AND 2500 AND "gatewayFeeFlatPaise" BETWEEN 0 AND 10000
  );

INSERT INTO "PlatformSetting" ("id", "gatewayFeeBps", "gatewayFeeFlatPaise", "updatedAt")
VALUES ('default', 300, 300, CURRENT_TIMESTAMP);

ALTER TABLE "Organization"
  ALTER COLUMN "platformFeeBps" DROP DEFAULT,
  ALTER COLUMN "platformFeeBps" DROP NOT NULL,
  ALTER COLUMN "platformFeeFlatPaise" DROP DEFAULT,
  ALTER COLUMN "platformFeeFlatPaise" DROP NOT NULL;

UPDATE "Organization"
SET "platformFeeBps" = NULL,
    "platformFeeFlatPaise" = NULL
WHERE "platformFeeBps" = 300
  AND "platformFeeFlatPaise" = 300;

-- An override is a PAIR: a rate with half of it inherited is a configuration nobody can read
-- off the dashboard. The bounds match the Zod schema and the platform row.
ALTER TABLE "Organization"
  ADD CONSTRAINT "Organization_fee_override_complete" CHECK (
    ("platformFeeBps" IS NULL) = ("platformFeeFlatPaise" IS NULL)
  ),
  ADD CONSTRAINT "Organization_fee_override_bounds" CHECK (
    "platformFeeBps" IS NULL
    OR ("platformFeeBps" BETWEEN 0 AND 2500 AND "platformFeeFlatPaise" BETWEEN 0 AND 10000)
  );
