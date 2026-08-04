-- 0004_timestamptz
-- Convert every DateTime column from `timestamp(3)` to `timestamptz(3)`.
--
--
-- WHY
-- ---
-- Prisma's bare `DateTime` maps to `timestamp(3)` -- "timestamp WITHOUT time zone", a wall
-- clock with no offset attached. `now()` returns `timestamptz`. When Postgres compares the
-- two it must invent the missing offset, and it takes it from the session `TimeZone` GUC:
--
--     timestamp_without_tz < timestamptz
--       =>  (timestamp_without_tz AT TIME ZONE current_setting('TimeZone')) < timestamptz
--
-- So the result of the comparison depends on a server setting that no code in this repo
-- asserts. On an Asia/Kolkata cluster (+05:30) every zoneless value written by Prisma as a
-- UTC wall clock is re-read as if it were local, i.e. shifted 5h30m into the past.
--
-- Observed consequence, found by ef-test: every freshly created `Hold` read as already
-- expired and was reaped the instant it was created. But `Hold.expiresAt` was not the only
-- column. Four columns are compared against `now()` inside raw SQL, and three of them sit in
-- `takeHold`'s conditional UPDATE -- the authoritative sold-out guard, which is the single
-- most correctness-critical statement in the codebase:
--
--     Hold.expiresAt          reapExpiredHolds / claimAndReleaseSql  (src/lib/inventory.ts)
--     Event.endsAt            takeHold, EXISTS clause                (src/lib/inventory.ts)
--     TicketType.salesStartAt takeHold, conditional UPDATE           (src/lib/inventory.ts)
--     TicketType.salesEndAt   takeHold, conditional UPDATE           (src/lib/inventory.ts)
--
-- and two more that the original report missed, comparing against a bound JS Date rather
-- than against now(), with the same session-dependent resolution:
--
--     PromoCode.startsAt      redeemPromoCode conditional UPDATE     (src/lib/promo.ts)
--     PromoCode.endsAt        redeemPromoCode conditional UPDATE     (src/lib/promo.ts)
--
-- On a non-UTC cluster an event reads as already ended, a sale window as not yet open, and a
-- valid promo code as outside its window -- so buyers are refused SOLD_OUT on tiers that are
-- wide open. That is a total loss of sales, presenting as a correct-looking application.
--
--
-- WHY ALL 44 COLUMNS AND NOT JUST THE SIX
-- ---------------------------------------
-- A mixed schema is the actual trap. If only the six columns known to be compared today are
-- converted, the schema carries no rule -- and the next raw query written against any of the
-- other 38 reintroduces the identical bug, silently, with no failing test, because CI and
-- Neon both happen to run UTC. `timestamptz` is the same 8 bytes on disk, Prisma maps both
-- types to a JS `Date`, and no application code changes. There is no cost to being uniform
-- and no way to enforce a partial rule.
--
-- Note that `timestamptz` does not "store a timezone" -- it stores an absolute instant and
-- renders it in the session zone. That is precisely the semantics every column here wants:
-- each one records *when something happened or will happen*. Event-local wall-clock time
-- continues to come from `Event.timezone`, never from the server zone.
--
-- scripts/verify-constraints.mjs now fails if any DateTime column is anything other than
-- `timestamp with time zone`, so a column added later without `@db.Timestamptz(3)` is caught
-- in CI rather than at a venue.
--
--
-- WHY `USING "col" AT TIME ZONE 'UTC'` -- DO NOT REMOVE IT
-- -------------------------------------------------------
-- `prisma migrate diff` generates these ALTERs *without* a USING clause. Do not use its
-- output. With no USING, Postgres applies the implicit cast, which interprets the stored
-- wall clock in the session `TimeZone`. Run that on an Asia/Kolkata connection and every
-- historical row silently moves 5h30m -- and afterwards there is no way to tell which
-- interpretation was intended, because both produce well-formed timestamps.
--
-- Prisma wrote these values as UTC wall clocks. `"col" AT TIME ZONE 'UTC'` applied to a
-- zoneless value means "read this wall clock as UTC and produce the corresponding instant",
-- which is the correct and only lossless reading. It is also independent of the session
-- zone, so this migration produces identical data whatever GUC the deploying client has.
--
--
-- LOCKING -- READ BEFORE RUNNING AT SCALE
-- ---------------------------------------
-- `ALTER COLUMN ... SET DATA TYPE` with a USING clause rewrites the entire table and rebuilds
-- its indexes, holding ACCESS EXCLUSIVE for the duration. Nothing can read or write the table
-- while it runs. Columns are grouped one ALTER TABLE per table so each table is rewritten
-- once rather than once per column.
--
-- At the time of writing production holds 2 events and a correspondingly small number of
-- orders and tickets, so the whole migration completes in well under a second and a plain
-- `prisma migrate deploy` is fine. THIS DOES NOT STAY TRUE. Once "Ticket", "Order" or
-- "NotificationLog" reach millions of rows this becomes a multi-minute full outage on those
-- tables. If you are reading this with a large database, do not run it as-is -- either take
-- a scheduled maintenance window, or convert the large tables one at a time with a
-- `lock_timeout` set so a failed attempt aborts instead of queueing behind a long read and
-- blocking every subsequent query on the table.
--
-- Deploy ordering: this migration is backward compatible in both directions. Prisma reads and
-- writes a JS `Date` for either column type, so the currently deployed application keeps
-- working against the converted schema, and the new schema works against either. It can be
-- applied before, during or after an application deploy.

-- AlterTable
ALTER TABLE "Admin"
  ALTER COLUMN "lastActiveAt" SET DATA TYPE TIMESTAMPTZ(3) USING "lastActiveAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "AdminInvite"
  ALTER COLUMN "expiresAt" SET DATA TYPE TIMESTAMPTZ(3) USING "expiresAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "acceptedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "acceptedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Event"
  ALTER COLUMN "startsAt" SET DATA TYPE TIMESTAMPTZ(3) USING "startsAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "endsAt" SET DATA TYPE TIMESTAMPTZ(3) USING "endsAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "scannerPinSetAt" SET DATA TYPE TIMESTAMPTZ(3) USING "scannerPinSetAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "publishedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "publishedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "cancelledAt" SET DATA TYPE TIMESTAMPTZ(3) USING "cancelledAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
-- Rebuilds "Hold_status_expiresAt_idx" (the reap's only access path) as part of the rewrite.
ALTER TABLE "Hold"
  ALTER COLUMN "expiresAt" SET DATA TYPE TIMESTAMPTZ(3) USING "expiresAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "releasedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "releasedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "NotificationLog"
  ALTER COLUMN "sentAt" SET DATA TYPE TIMESTAMPTZ(3) USING "sentAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "NotificationPreference"
  ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
-- Rebuilds "Order_status_createdAt_idx" (cron/reconcile-orders) as part of the rewrite.
-- "Order_refunded_check" (migration 0002) is a CHECK on Int columns and is revalidated and
-- retained by the rewrite; verify-constraints.mjs asserts it is still present.
ALTER TABLE "Order"
  ALTER COLUMN "paidAt" SET DATA TYPE TIMESTAMPTZ(3) USING "paidAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "deliveredAt" SET DATA TYPE TIMESTAMPTZ(3) USING "deliveredAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Organization"
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
-- startsAt / endsAt are compared against a bound JS Date in redeemPromoCode (src/lib/promo.ts).
ALTER TABLE "PromoCode"
  ALTER COLUMN "startsAt" SET DATA TYPE TIMESTAMPTZ(3) USING "startsAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "endsAt" SET DATA TYPE TIMESTAMPTZ(3) USING "endsAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
-- Rebuilds "Refund_status_createdAt_idx" (cron/drain-refunds) as part of the rewrite.
ALTER TABLE "Refund"
  ALTER COLUMN "processedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "processedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "RegistrationAnswer"
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "RegistrationField"
  ALTER COLUMN "archivedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "archivedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "Settlement"
  ALTER COLUMN "settledAt" SET DATA TYPE TIMESTAMPTZ(3) USING "settledAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';

-- AlterTable
-- Rebuilds "Ticket_eventId_checkedInAt_idx" as part of the rewrite.
ALTER TABLE "Ticket"
  ALTER COLUMN "checkedInAt" SET DATA TYPE TIMESTAMPTZ(3) USING "checkedInAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
-- salesStartAt / salesEndAt are two of the three now() comparisons inside takeHold's
-- conditional UPDATE. "TicketType_quantity_check" (migration 0001) is a CHECK over the three
-- Int counters; a type change on unrelated columns revalidates and retains it, and
-- verify-constraints.mjs proves it still rejects an oversell after this migration runs.
ALTER TABLE "TicketType"
  ALTER COLUMN "salesStartAt" SET DATA TYPE TIMESTAMPTZ(3) USING "salesStartAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "salesEndAt" SET DATA TYPE TIMESTAMPTZ(3) USING "salesEndAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "archivedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "archivedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "updatedAt" AT TIME ZONE 'UTC';

-- AlterTable
ALTER TABLE "WebhookEvent"
  ALTER COLUMN "processedAt" SET DATA TYPE TIMESTAMPTZ(3) USING "processedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" SET DATA TYPE TIMESTAMPTZ(3) USING "createdAt" AT TIME ZONE 'UTC';
