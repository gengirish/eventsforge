-- Three features' schema, in ONE migration and ONE writer.
--
-- BUILD-PLAN.md Rule 2: `prisma/` has exactly one owner, and every phase needing schema starts with
-- a serial change that completes before anything else dispatches. Marketing consent, organizer
-- branding and meal coupons are being built by different agents in parallel; if each generated its
-- own migration the folders would interleave by timestamp and the history would not replay against
-- a fresh database. So the schema lands first, together, here.
--
-- All of it is additive. No column is dropped, no default backfills a value anybody can act on, and
-- nothing below is read by the money path.

-- ── Marketing consent ───────────────────────────────────────────────────────────────────────────
--
-- A THIRD flag, deliberately not a reuse of `whatsappOptIn`. Transactional consent ("send me my
-- ticket") and marketing consent ("tell me what else is on") are different permissions in fact and
-- in law: collapsing them means the first ticket somebody buys silently signs them up for
-- promotion, and the opt-out they eventually click takes their ticket delivery down with it.
--
-- Defaults FALSE and the checkout box ships unticked. A pre-ticked box is not consent under the
-- DPDP Act, and this column is the only record that anybody ever agreed. The timestamp is the half
-- that makes the record defensible — a bare boolean cannot answer "when, and on which form?".
ALTER TABLE "NotificationPreference"
  ADD COLUMN "marketingOptIn"   BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "marketingOptInAt" TIMESTAMPTZ(3);

-- Consent and its timestamp travel together, in the same spirit as `Refund_buyer_vpa_complete`.
-- Asymmetric on purpose: opting OUT (false) legitimately leaves the original timestamp in place as
-- the record of what was once agreed, so only the true case is constrained.
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_marketing_consent_dated"
  CHECK ("marketingOptIn" = false OR "marketingOptInAt" IS NOT NULL);

-- ── Organizer branding ──────────────────────────────────────────────────────────────────────────
--
-- Applied as a CSS custom property, never as a Tailwind class: a class built as `bg-brand-${x}` is
-- purged silently at build time, which is why category colours are a static lookup map. Accents
-- only — it must never set body text or a surface colour, because the per-token contrast ratios in
-- globals.css are load-bearing and user input must not be able to undo them.
--
-- The `#rrggbb` shape is enforced here as well as in Zod because this column is interpolated into a
-- style attribute. A value that is not a colour is a CSS injection point, and the database is the
-- one place no future writer can skip.
ALTER TABLE "Organization" ADD COLUMN "brandColor" TEXT;

ALTER TABLE "Organization" ADD CONSTRAINT "Organization_brandColor_hex"
  CHECK ("brandColor" IS NULL OR "brandColor" ~ '^#[0-9a-fA-F]{6}$');

-- ── Meal coupons ────────────────────────────────────────────────────────────────────────────────

-- Tier-gated: "dinner included" is a property of what was sold, not of the event. Read at mint time
-- and never again, so editing the tier later cannot retract a coupon already issued — the same
-- snapshot discipline `OrderItem` applies to price.
ALTER TABLE "TicketType" ADD COLUMN "includesMeal" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "MealCoupon" (
  "id"           TEXT NOT NULL,
  "orgId"        TEXT NOT NULL,
  "eventId"      TEXT NOT NULL,
  "ticketId"     TEXT NOT NULL,
  "code"         TEXT NOT NULL,
  "redeemedAt"   TIMESTAMPTZ(3),
  "redeemedById" TEXT,
  "redeemSource" TEXT,
  "createdAt"    TIMESTAMPTZ(3) NOT NULL DEFAULT now(),

  CONSTRAINT "MealCoupon_pkey" PRIMARY KEY ("id")
);

-- Tenancy, cascading from the organization exactly like every other scoped table, so orphan rows
-- are structurally impossible and `purge-e2e-records.mjs` deleting an org still cleans up.
ALTER TABLE "MealCoupon"
  ADD CONSTRAINT "MealCoupon_orgId_fkey"   FOREIGN KEY ("orgId")   REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "MealCoupon_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id")        ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "MealCoupon_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id")     ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "MealCoupon_redeemedById_fkey" FOREIGN KEY ("redeemedById") REFERENCES "Admin"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE UNIQUE INDEX "MealCoupon_code_key" ON "MealCoupon"("code");

-- ONE meal per ticket. A second coupon on the same ticket is a second dinner, and this index is the
-- only thing standing between a mint bug and an event that runs out of food. Enforced by Postgres
-- rather than by a read-then-insert, for the same reason `TicketTransfer_one_pending_per_ticket` is.
CREATE UNIQUE INDEX "MealCoupon_ticketId_key" ON "MealCoupon"("ticketId");

CREATE INDEX "MealCoupon_orgId_idx" ON "MealCoupon"("orgId");
-- The counter's manifest, and "how many meals are left".
CREATE INDEX "MealCoupon_eventId_redeemedAt_idx" ON "MealCoupon"("eventId", "redeemedAt");

-- Redemption is a conditional UPDATE gated on `redeemedAt IS NULL`, the same one-shot latch as
-- check-in. This asserts the other half of that contract: a row can never claim it was redeemed
-- without saying when.
ALTER TABLE "MealCoupon" ADD CONSTRAINT "MealCoupon_redeem_complete"
  CHECK (("redeemedAt" IS NULL) = ("redeemSource" IS NULL));
