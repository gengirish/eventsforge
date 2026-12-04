-- Retire the GATEWAY rail for new sales. Product decision of 2026-12-04.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- THE DECISION.
-- IntelliForge stops collecting buyer money into its own Razorpay merchant account. Organizers
-- sell on UPI_VPA (their own collection VPA) or RAZORPAY_CONNECT (their own Razorpay account,
-- PLAN-RAZORPAY-CONNECT.md). Existing GATEWAY events move to UPI_VPA -- not to Connect, because
-- Connect needs a live OAuth connection this migration cannot create, while UPI_VPA needs only a
-- column the organizer may already have filled in.
--
-- WHAT THIS DELIBERATELY DOES NOT TOUCH.
--   * "Order" rows. "paymentModeSnapshot" records the rail an order was actually sold on and is
--     the only legitimate discriminator downstream (refunds, settlement, the money card). Its
--     schema comment says never relabel history; a GATEWAY order rewritten to UPI_VPA would be
--     refused by isGatewayRefundable() and dropped from the settlement claim, i.e. a real
--     Razorpay payment nobody could refund or pay out.
--   * "Refund", "Settlement", "WebhookEvent". The legacy back-office for gateway money already
--     taken still has to run to completion: webhooks for those payments, queued refunds, and the
--     settlement batches that pay organizers their net. scripts/retire-gateway.mjs counts what is
--     left of it.
--   * Every column default. "Order"."paymentModeSnapshot" stays DEFAULT 'GATEWAY' (the backfill
--     value recorded in 20260818103000_upi_vpa_collection). "Event"."paymentMode" and
--     "Organization"."defaultPaymentMode" already default to UPI_VPA.
--   * The enum. 'GATEWAY' stays a member of "PaymentMode": historical orders carry it, and
--     dropping it would mean rewriting them.
--
-- 1. ORGANIZATION DEFAULTS. "defaultPaymentMode" only seeds new drafts, so moving it cannot break
--    anything that is live; it stops the composer from offering the retired rail as the default.
--    UPI_VPA, not RAZORPAY_CONNECT, for the reason above.
UPDATE "Organization"
SET "defaultPaymentMode" = 'UPI_VPA'
WHERE "defaultPaymentMode" = 'GATEWAY';

-- 2. EVENTS. "Event"."paymentMode" is read only at ORDER CREATION (createPendingOrder()), and
--    every existing order keeps its own snapshot. So moving an event that is ended, a draft,
--    cancelled or completed changes no money that has already moved; it only decides which rail
--    any FUTURE order on it would use.
--
--    THE ONE EXCEPTION, AND WHY IT EXISTS. A UPI_VPA event whose organization has no usable
--    "collectionVpa" is the invariant CLAUDE.md "Direct UPI collection" states: it cannot be
--    published, because createPendingOrder() refuses every paid cart on it with
--    UPI_NOT_CONFIGURED. PATCH /api/events/[id] enforces that at publish time, and Postgres
--    cannot express it (the two columns live on different tables). Moving a PUBLISHED event
--    whose sales window is still open (endsAt > now(), the same bound takeHold() sells to) onto
--    UPI_VPA without a usable VPA would manufacture exactly the state the route forbids: a live
--    public page that refuses every buyer and reads as a broken site. Those stragglers stay on
--    GATEWAY and keep selling through the old rail until their organizer sets a collection VPA;
--    scripts/retire-gateway.mjs --execute then moves them.
--
--    "USABLE" MIRRORS isValidVpa() IN src/lib/upi.ts AS CLOSELY AS SQL ALLOWS:
--
--        VPA_PATTERN = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/   tested on vpa.trim()
--
--    Two departures, each in the SAFE direction (SQL may call a VPA unusable that JS would
--    accept -- that only leaves an event on GATEWAY -- but never the reverse, which would move a
--    live event onto a rail that refuses every cart):
--      * Postgres caps a regex bound at 255 (RE_DUP_MAX; "{2,256}" raises "invalid repetition
--        count(s)", reproduced on Postgres 17 while writing this). The local part is therefore
--        "{2,}" in the regex with "<= 256" enforced by length() on the part before the first '@'.
--        The class excludes '@', so split_part(..., '@', 1) is exactly that part. Equivalent.
--      * JS trim() strips every Unicode whitespace code point; btrim() here strips only the ASCII
--        set (space, \t, \n, \r, \f, \v), all of which JS also strips. A value padded with, say,
--        U+00A0 is accepted by JS and refused here -- the safe direction.
--    The bracket ranges are ASCII-only under a case-sensitive "~" (checked under en_US.utf8: 'e'
--    with an acute accent does not match [a-zA-Z]).
--
--    Written as UNUSABLE rather than usable so that no NULL can reach the outer NOT: a NULL
--    "collectionVpa" makes the first disjunct TRUE, and a non-NULL one makes every disjunct
--    non-NULL.
UPDATE "Event" AS e
SET "paymentMode" = 'UPI_VPA'
FROM "Organization" AS o
WHERE e."orgId" = o."id"
  AND e."paymentMode" = 'GATEWAY'
  AND NOT (
        e."status" = 'PUBLISHED'
    AND e."endsAt" > now()
    AND (
          o."collectionVpa" IS NULL
       OR btrim(o."collectionVpa", E' \t\n\r\f\v') = ''
       OR NOT (
               btrim(o."collectionVpa", E' \t\n\r\f\v') ~ '^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,64}$'
           AND length(split_part(btrim(o."collectionVpa", E' \t\n\r\f\v'), '@', 1)) <= 256
          )
    )
  );

-- 3. REPORT THE STRAGGLERS. Every event still on GATEWAY after step 2 is, by construction, a
--    live published event whose organization has no usable collection VPA. Zero on a fresh
--    database. `prisma migrate deploy` does not print server notices; replay this block in psql,
--    or run `node --env-file=.env.local scripts/retire-gateway.mjs`, to see the list.
DO $$
DECLARE
  stragglers integer;
BEGIN
  SELECT count(*) INTO stragglers FROM "Event" WHERE "paymentMode" = 'GATEWAY';
  RAISE NOTICE 'retire_gateway_rail: % live published event(s) left on GATEWAY (organization has no usable collectionVpa); see scripts/retire-gateway.mjs', stragglers;
END
$$;
