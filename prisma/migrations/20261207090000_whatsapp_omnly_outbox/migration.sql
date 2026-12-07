-- WhatsApp notifications via Omnly -- the outbox, consent timestamps and receipt audit.
--
-- GENERATED, NOT APPLIED. Body produced by `prisma migrate diff` against a throwaway local database;
-- the raw-SQL section at the end is hand-written (Prisma cannot express CHECKs). Apply with
-- `prisma migrate deploy` yourself -- nothing in this change has touched staging or production.
--
-- Additive except for ONE data statement, in the consent section below: a NotificationPreference
-- row claiming WhatsApp consent with no timestamp is set back to false. Nothing in the codebase has
-- ever written `whatsappOptIn = true`, so it should affect zero rows.
--
-- Extends the existing NotificationLog rather than adding a second log, because CLAUDE.md makes
-- `notify()` and that table the single record of everything outbound. Mapping from the brief:
--   provider_log_id -> "providerMessageId"   last_error -> "error"   to_e164 -> "toPhone"
--   status "sending" -> 'PENDING' (same meaning: claimed before the provider call)

-- CreateEnum
CREATE TYPE "NotificationRecipientRole" AS ENUM ('ATTENDEE', 'ORGANIZER');

-- CreateEnum
CREATE TYPE "NotificationEventSource" AS ENUM ('STATUS', 'INBOUND');

-- AlterEnum


ALTER TYPE "NotificationStatus" ADD VALUE 'QUEUED';
ALTER TYPE "NotificationStatus" ADD VALUE 'SKIPPED_DISABLED';
ALTER TYPE "NotificationStatus" ADD VALUE 'SKIPPED_NO_CONSENT';
ALTER TYPE "NotificationStatus" ADD VALUE 'CANCELLED';

-- AlterEnum


ALTER TYPE "NotificationType" ADD VALUE 'EVENT_REMINDER_2H';
ALTER TYPE "NotificationType" ADD VALUE 'ORGANIZER_NEW_ORDER';

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "scheduleVersion" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "NotificationLog" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "deliveredAt" TIMESTAMPTZ(3),
ADD COLUMN     "eventId" TEXT,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "payload" JSONB,
ADD COLUMN     "providerResponse" JSONB,
ADD COLUMN     "readAt" TIMESTAMPTZ(3),
ADD COLUMN     "recipientRole" "NotificationRecipientRole" NOT NULL DEFAULT 'ATTENDEE',
ADD COLUMN     "scheduledFor" TIMESTAMPTZ(3),
ADD COLUMN     "templateWid" TEXT,
ADD COLUMN     "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "NotificationPreference" ADD COLUMN     "whatsappOptInAt" TIMESTAMPTZ(3),
ADD COLUMN     "whatsappOptOutAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "notificationPhone" TEXT;

-- CreateTable
CREATE TABLE "NotificationEvent" (
    "id" TEXT NOT NULL,
    "orgId" TEXT,
    "notificationId" TEXT,
    "source" "NotificationEventSource" NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'omnly',
    "providerMessageId" TEXT,
    "providerStatus" TEXT,
    "phone" TEXT,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NotificationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NotificationEvent_notificationId_idx" ON "NotificationEvent"("notificationId");

-- CreateIndex
CREATE INDEX "NotificationEvent_providerMessageId_idx" ON "NotificationEvent"("providerMessageId");

-- CreateIndex
CREATE INDEX "NotificationEvent_orgId_receivedAt_idx" ON "NotificationEvent"("orgId", "receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationLog_idempotencyKey_key" ON "NotificationLog"("idempotencyKey");

-- CreateIndex
CREATE INDEX "NotificationLog_status_scheduledFor_idx" ON "NotificationLog"("status", "scheduledFor");

-- CreateIndex
CREATE INDEX "NotificationLog_providerMessageId_idx" ON "NotificationLog"("providerMessageId");

-- CreateIndex
CREATE INDEX "NotificationLog_eventId_type_status_idx" ON "NotificationLog"("eventId", "type", "status");

-- AddForeignKey
ALTER TABLE "NotificationLog" ADD CONSTRAINT "NotificationLog_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationEvent" ADD CONSTRAINT "NotificationEvent_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationEvent" ADD CONSTRAINT "NotificationEvent_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "NotificationLog"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Hand-written: data guard and CHECK constraints
-- ---------------------------------------------------------------------------------------------

-- Consent and its timestamp travel together, as with NotificationPreference_marketing_consent_dated.
-- An undated consent cannot answer "when did they agree?", which is the whole of what makes it
-- defensible under the DPDP Act, so such a row is treated as no consent rather than given an
-- invented date. Expected to touch zero rows (see header).
UPDATE "NotificationPreference"
   SET "whatsappOptIn" = false
 WHERE "whatsappOptIn" = true AND "whatsappOptInAt" IS NULL;

-- Asymmetric on purpose: opting OUT leaves the original timestamp as the record of what was agreed.
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_whatsapp_consent_dated"
  CHECK ("whatsappOptIn" = false OR "whatsappOptInAt" IS NOT NULL);

-- The dispatcher claims `status = 'QUEUED' AND "scheduledFor" <= now()`. A QUEUED row with no time
-- matches no claim and would sit unsent for ever with nothing reporting it.
--
-- Compared as text, not as the enum: 'QUEUED' was added by ALTER TYPE earlier in this same
-- transaction, and Postgres refuses to use a new enum value before that transaction commits
-- ("unsafe use of new value"). The text comparison means the same thing and is safe here.
ALTER TABLE "NotificationLog" ADD CONSTRAINT "NotificationLog_queued_is_scheduled"
  CHECK ("status"::text <> 'QUEUED' OR "scheduledFor" IS NOT NULL);

-- Backoff arithmetic and the attempts < 5 retry cap both assume a non-negative counter.
ALTER TABLE "NotificationLog" ADD CONSTRAINT "NotificationLog_attempts_nonnegative"
  CHECK ("attempts" >= 0);

-- Handed straight to a provider as a recipient, so only E.164 (+, then 8-15 digits, no leading 0).
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_notification_phone_e164"
  CHECK ("notificationPhone" IS NULL OR "notificationPhone" ~ '^\+[1-9][0-9]{7,14}$');
