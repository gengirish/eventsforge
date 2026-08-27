-- Restore the platform take rate at the end of the launch promotion.
--
-- The promotion (20260803181336_zero_platform_fee_launch_promo) set both defaults to 0 and
-- zeroed every existing organization. This is the other half of that: 300 bps + 300 paise is
-- what the fee arithmetic in src/lib/checkout.ts and its unit tests were written against.
--
-- Restored 2026-08-27, ahead of the 2026-09-03 revisit date, deliberately. A sale window that
-- straddles a rate change charges early and late buyers differently on the same tier, because
-- `Order.platformFeeBpsSnapshot` freezes the rate per order and is never recomputed. Moving the
-- change to before any large sale opens is the only way every buyer on a tier pays the same.

-- AlterTable
ALTER TABLE "Organization" ALTER COLUMN "platformFeeBps" SET DEFAULT 300,
ALTER COLUMN "platformFeeFlatPaise" SET DEFAULT 300;

-- Existing rows. Scoped to organizations still sitting at exactly 0/0 — that is the promo
-- value, written by the migration above. An organization that has since set its own rate
-- through `PUT /api/org` keeps it: this migration ends a promotion, it does not overwrite a
-- decision somebody made.
--
-- Both columns must be 0 to match. An org at 300/0 or 0/300 chose that combination; only the
-- pair the promotion wrote is reset.
UPDATE "Organization"
SET "platformFeeBps" = 300,
    "platformFeeFlatPaise" = 300
WHERE "platformFeeBps" = 0
  AND "platformFeeFlatPaise" = 0;
