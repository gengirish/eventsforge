-- Scanner PIN: plaintext -> hash. PLAN-REFUNDS-SCANNER.md S0.
--
-- NOTE: this file is deliberately pure ASCII. Migration SQL is sent to the server and
-- transcoded to the database encoding; a Postgres cluster initialised with a WIN1252 locale
-- (the default for initdb on an English-Windows box, which is what a developer's local
-- scratch database often is) rejects a box-drawing or em-dash character in a comment with
-- SQLSTATE 22P05 and the whole migration fails. Production is UTF8 and would not care, which
-- is exactly why it is worth not relying on. Keep every migration in this folder ASCII-only.
--
-- "Event"."scannerPin" held a 4-8 digit door PIN in cleartext. The DTO layer never leaked it
-- (src/app/api/_dto.ts exposes only `hasScannerPin`, and the public data modules allowlist it
-- out), so this is not a disclosed-credential incident -- but it is a shared credential handed
-- to venue volunteers, sitting in plaintext in every database backup, every `SELECT *` in a
-- support session, and every logical-replication stream. It is replaced by a hash.
--
-- =========================================================================================
-- THIS MIGRATION DESTROYS EXISTING PINs. THAT IS THE POINT OF A HASH.
-- =========================================================================================
--
-- A hash cannot be computed from SQL: the application hashes with node:crypto scrypt, and
-- pgcrypto's crypt() is a different algorithm producing a digest the verifier would reject.
-- So existing PINs are not migrated -- they are dropped, and "scannerPinHash" starts NULL for
-- every event. **Every organizer with a door PIN set must re-set it from the dashboard**, and
-- until they do, `POST /api/scan/[eventId]/auth` has no PIN to match and that event's staff
-- must sign in with Clerk. Tell the affected organizers before applying, not after.
--
-- PRE-FLIGHT -- run this against production BEFORE applying, so you know who to tell.
-- Once this migration runs the column is gone and the answer is unrecoverable:
--
--   SELECT e."id", e."slug", e."title", e."startsAt", o."name" AS org, o."supportEmail"
--   FROM "Event" e JOIN "Organization" o ON o."id" = e."orgId"
--   WHERE e."scannerPin" IS NOT NULL
--     AND e."status" IN ('PUBLISHED', 'DRAFT')
--   ORDER BY e."startsAt";
--
-- An event whose "startsAt" is in the next few days is the urgent case: its door staff may
-- already have been given a PIN that will stop working the moment this applies.
--
-- The DO block below RAISEs the same count as a NOTICE at apply time. Postgres NOTICEs are
-- not always surfaced by the migration engine, so treat it as a belt-and-braces record in the
-- server log, not as a substitute for running the pre-flight query yourself.
--
-- =========================================================================================
-- DEPLOY ORDER: SHIP THE CODE FIRST, THEN APPLY THIS.
-- =========================================================================================
--
-- This drops a column that currently-deployed code still names. Prisma generates explicit
-- column lists, so a client built against the OLD schema issues
-- `SELECT ..., "scannerPin", ... FROM "Event"` and every event read 500s the instant the
-- column disappears -- far worse than the plaintext it fixes. `src/lib/validations.ts`,
-- `src/app/api/events/route.ts` and `src/app/api/events/[id]/route.ts` still write
-- `scannerPin` as of this migration being authored (ef-api, wave 2, removes them).
--
--   safe:    deploy the build that no longer references "scannerPin"  ->  apply 0003
--   BROKEN:  apply 0003  ->  deploy
--
-- There is no backward-compatible window here, because the whole requirement is that the
-- plaintext column stop existing. If you need one, the expand/contract split is: add the two
-- new columns in one release, stop writing the old one, drop it in a later migration.

DO $$
DECLARE
  with_pin INT;
BEGIN
  SELECT count(*) INTO with_pin FROM "Event" WHERE "scannerPin" IS NOT NULL;
  IF with_pin > 0 THEN
    RAISE NOTICE '0003_scanner_pin_hash: % event(s) had a plaintext scannerPin. Those PINs are now discarded; the organizers must re-set them from the dashboard.', with_pin;
  ELSE
    RAISE NOTICE '0003_scanner_pin_hash: no event had a scannerPin set; nothing was lost.';
  END IF;
END $$;

-- AlterTable
ALTER TABLE "Event" DROP COLUMN "scannerPin",
ADD COLUMN     "scannerPinHash" TEXT,
ADD COLUMN     "scannerPinSetAt" TIMESTAMP(3);
