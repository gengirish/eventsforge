-- WhatsApp switches at platform and organization level (2026-12-09).
--
-- Four gates decide whether a WhatsApp message is sent, all of which must be open
-- (resolveWhatsAppSwitch() in src/lib/whatsapp-switch.ts):
--   1. the deployment's WHATSAPP_NOTIFICATIONS_ENABLED (unchanged, still the ceiling);
--   2. PlatformSetting.whatsappEnabled — the operator's switch in /admin;
--   3. Organization.whatsappEnabled   — the organizer's own switch in Settings;
--   4. Organization.whatsappBlocked   — the operator's block on one organization.
--
-- The platform switch defaults ON, so this migration changes nothing at the platform level.
-- The organization switch defaults OFF for every org, existing ones included: WhatsApp is
-- opt-in per organization (owner's decision). After this migration no organization sends
-- WhatsApp until its owner (or nobody else — the operator can only block) turns it on.
--
-- Additive only: the old code never reads these columns, so it can run against this schema.
-- Migrate BEFORE the deploy — the new code reads them on every enqueue.

ALTER TABLE "PlatformSetting" ADD COLUMN "whatsappEnabled" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "Organization" ADD COLUMN "whatsappEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Organization" ADD COLUMN "whatsappBlocked" BOOLEAN NOT NULL DEFAULT false;

ALTER TYPE "OperatorActionKind" ADD VALUE 'WHATSAPP_PLATFORM_SET';
ALTER TYPE "OperatorActionKind" ADD VALUE 'WHATSAPP_ORG_BLOCK_SET';
