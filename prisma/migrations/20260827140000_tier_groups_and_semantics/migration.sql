-- PLAN-EVENT-PARITY.md Phase 2 — structure and semantics.
--
-- Every column here is nullable or defaulted, so this is a pure `ADD COLUMN` with no backfill
-- and no data migration. Nothing existing changes behaviour: a tier with no `groupName` renders
-- exactly as it did, `transfersEnabled` defaults to the behaviour every event already has, and
-- `semantic` is advisory.

-- ── TicketType: grouping ─────────────────────────────────────────────────────────────────────
--
-- A flat string, deliberately NOT a `TicketTypeGroup` table. A real event carries about five
-- group names; five strings do not earn a join, a CRUD surface, a cascade rule and a second
-- ordering column to keep in step. If groups ever need their own description or colour, that is
-- the migration that introduces the table, and it can read these strings to seed itself.
ALTER TABLE "TicketType" ADD COLUMN "groupName" TEXT;
ALTER TABLE "TicketType" ADD COLUMN "groupSortOrder" INTEGER NOT NULL DEFAULT 0;

-- ── RegistrationField: semantics ─────────────────────────────────────────────────────────────
--
-- Lets the engine reason about a *particular* field without matching on its label. Free-text
-- labels cannot do this: an organizer who writes "D.O.B." instead of "Date of birth" would
-- silently switch off any rule keyed on the wording.
--
-- Nullable and advisory. A field with no semantic is an ordinary field.
CREATE TYPE "FieldSemantic" AS ENUM (
  'DATE_OF_BIRTH',
  'TSHIRT_SIZE',
  'GENDER',
  'BLOOD_GROUP',
  'EMERGENCY_CONTACT_NAME',
  'EMERGENCY_CONTACT_PHONE'
);

ALTER TABLE "RegistrationField" ADD COLUMN "semantic" "FieldSemantic";

-- At most one live field per semantic per event. Two fields both claiming to be the date of
-- birth make "which one does the age check read?" a question with no defensible answer, and the
-- rule that consumes this (PLAN-EVENT-PARITY §4.1) has to resolve it deterministically.
--
-- PARTIAL on `archivedAt IS NULL`, matching `TicketTransfer_one_pending_per_ticket`: archiving a
-- field and adding its replacement is the documented way to change a question's type, and that
-- is precisely the moment two rows would briefly share a semantic. Constraining live rows only
-- keeps history unconstrained, exactly as the transfer indexes do.
CREATE UNIQUE INDEX "RegistrationField_one_live_semantic_per_event"
  ON "RegistrationField" ("eventId", "semantic")
  WHERE "archivedAt" IS NULL AND "semantic" IS NOT NULL;

-- ── Event: policy ────────────────────────────────────────────────────────────────────────────
--
-- `true` is the behaviour every existing event already has, so no row changes meaning.
ALTER TABLE "Event" ADD COLUMN "transfersEnabled" BOOLEAN NOT NULL DEFAULT true;

-- An event-level registration deadline. Per-tier `salesEndAt` still wins where it is set; this
-- is the one field that closes the whole event at once, which on a 21-tier event is the
-- difference between one edit and twenty-one chances to mistype.
ALTER TABLE "Event" ADD COLUMN "registrationClosesAt" TIMESTAMPTZ(3);

-- Both halves of the sales window are checked inside `takeHold()`'s conditional UPDATE, against
-- the row Postgres just locked. That statement already filters on `Event.status` and
-- `Event.endsAt`, so this column joins an EXISTS subquery that is on the plan regardless.
COMMENT ON COLUMN "Event"."registrationClosesAt" IS
  'Event-wide sales cutoff. Enforced in takeHold(); per-tier salesEndAt is checked alongside it.';
