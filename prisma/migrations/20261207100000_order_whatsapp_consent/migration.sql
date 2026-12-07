-- Per-booking WhatsApp consent: the checkout box "Send my tickets and event updates on WhatsApp".
--
-- GENERATED, NOT APPLIED to staging or production. Hand-written (two columns and a CHECK); apply
-- with `prisma migrate deploy` yourself, after 20261207090000_whatsapp_omnly_outbox.
--
-- Additive only. Every existing order gets whatsappOptIn = false -- nobody has ticked a box that did
-- not exist -- so no existing booking starts receiving WhatsApp because of this migration.

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "whatsappOptIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "whatsappOptInAt" TIMESTAMPTZ(3);

-- A consent flag with no date cannot answer "when did they agree?". Same rule, same reason, as
-- NotificationPreference_whatsapp_consent_dated.
ALTER TABLE "Order" ADD CONSTRAINT "Order_whatsapp_consent_dated"
  CHECK ("whatsappOptIn" = false OR "whatsappOptInAt" IS NOT NULL);
