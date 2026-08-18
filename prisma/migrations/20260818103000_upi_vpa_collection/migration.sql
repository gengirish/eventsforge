-- Direct UPI collection: a second payment rail with no gateway in it. BLUEPRINT.md 4.2.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash -- a WIN1252 cluster
-- rejects non-ASCII comment characters with SQLSTATE 22P05 and fails the whole migration.
--
-- Additive only: one enum, five nullable columns, three defaulted columns, one index, one
-- partial unique index and one CHECK. Nothing existing is altered or dropped, and every new
-- column is either nullable or has a default, so this is safe to apply while an event is live.
-- On PG11+ ADD COLUMN with a non-volatile DEFAULT stores the default in the catalog rather
-- than rewriting the table, so the three enum columns do not take a rewrite either.
--
-- WHAT THIS RAIL LACKS, WHICH IS THE WHOLE REASON FOR THE CONSTRAINTS BELOW.
-- On the Razorpay rail a payment is proven by an HMAC over a payload the gateway signed, and
-- the "dual-path idempotency" section of CLAUDE.md describes two independent confirmation
-- paths that both funnel into one conditional UPDATE. None of that exists here. A buyer pays
-- the organizer VPA from their own UPI app; there is no webhook, no signature, no API to
-- re-fetch, and no "WebhookEvent" row to dedupe against. The only evidence is a 12-digit UTR
-- typed in by an untrusted party, and the only verifier is a human with a bank app open.
--
-- So the guards the gateway gets from cryptography, this rail gets from Postgres.
--
-- Deliberately NOT added: a sixth "OrderStatus" value. PENDING already means "no money
-- confirmed, no ticket minted", which is exactly true of a claimed-but-unverified order --
-- its hold keeps its normal TTL and expires if nobody ever verifies. A new value would have
-- to be taught to the manifest, the refund engine, the scanner and every dashboard query to
-- express something the existing value already expresses.
--
-- Verification calls the EXISTING markOrderPaidManually() in src/lib/checkout.ts, so minting,
-- QR signing and delivery are untouched and a UPI order is indistinguishable downstream from
-- a webhook-confirmed one -- the property CLAUDE.md requires of MarkPaidReason.

-- 1. The rail.
CREATE TYPE "PaymentMode" AS ENUM ('UPI_VPA', 'GATEWAY');

-- 2. Collection details on the organization.
--
--    These are NOT the payout fields, and "payoutVpa" is deliberately not reused. The payout
--    VPA is where we send an organizer their settlement: read by one human at invoice time,
--    and documented in 20260807120000_payout_vpa as never rendered in full below OWNER,
--    because a VPA cannot be truncated the way an account number can.
--
--    A collection VPA is the opposite exposure class by design -- printed on a public checkout
--    page and encoded into the UPI intent link that every anonymous buyer phone opens.
--    Reusing the payout column would silently promote an OWNER-only field into a published
--    one, and an organizer who set a personal VPA for settlement would have it exposed to the
--    internet without ever being asked. Separate columns also allow collecting into one
--    account and settling into another, which is normal once a treasurer and an event lead
--    are two different people.
--
--    Nullable with no default, per 20260807120000_payout_vpa: "unset" must stay
--    distinguishable from "set to something empty", because an org with no collectionVpa
--    cannot sell on this rail and checkout has to say so rather than render a UPI link
--    addressed to nobody. No format CHECK -- the shape is validated in src/lib/validations.ts
--    where a bad value can be reported to the human typing it, and the NPCI handle list
--    changes more often than migrations do.
ALTER TABLE "Organization" ADD COLUMN     "collectionVpa" TEXT,
ADD COLUMN     "collectionVpaName" TEXT,
ADD COLUMN     "defaultPaymentMode" "PaymentMode" NOT NULL DEFAULT 'UPI_VPA';

-- 3. Per-event rail, seeded from the org default. One org routinely runs a ticketed show that
--    warrants a gateway alongside a community meetup that does not.
ALTER TABLE "Event" ADD COLUMN     "paymentMode" "PaymentMode" NOT NULL DEFAULT 'UPI_VPA';

-- 4. The order columns.
--
--    "paymentModeSnapshot" DEFAULTS TO 'GATEWAY' AND THAT IS THE BACKFILL VALUE, not the
--    product default. Every row existing before this migration was a Razorpay order, so
--    GATEWAY is the only truthful thing to write into history, and the DEFAULT fills it in
--    one pass with no data migration. Event and Organization default to UPI_VPA instead. The
--    disagreement is intentional; do not "make them consistent", because that would relabel
--    every historical gateway order as a direct-UPI one, and with it every downstream refund
--    eligibility decision. Same snapshot discipline as "feeBearerSnapshot": order creation
--    must write this EXPLICITLY from the event rather than leaning on the default.
--
--    "verifiedByAdminId" is a bare id with no FK, matching "Refund"."initiatedByAdminId". It
--    must survive the admin leaving the org -- the record of who approved money is worth more
--    than referential tidiness, and a CASCADE would delete exactly the evidence a dispute
--    needs.
ALTER TABLE "Order" ADD COLUMN     "paymentClaimedAt" TIMESTAMPTZ(3),
ADD COLUMN     "paymentModeSnapshot" "PaymentMode" NOT NULL DEFAULT 'GATEWAY',
ADD COLUMN     "upiUtr" TEXT,
ADD COLUMN     "verificationNote" TEXT,
ADD COLUMN     "verifiedAt" TIMESTAMPTZ(3),
ADD COLUMN     "verifiedByAdminId" TEXT;

-- 5. The verification queue access path: one org PENDING orders, oldest claim first.
--    A human works this screen while a buyer stands waiting to be let in, so it must not
--    degrade into a sequential scan over every order the org has ever taken.
CREATE INDEX "Order_orgId_status_paymentClaimedAt_idx" ON "Order"("orgId", "status", "paymentClaimedAt");

-- 6. THE GUARD: one bank reference must not be able to settle two orders.
--
--    A PARTIAL unique index, so unclaimed orders (upiUtr IS NULL) stay freely insertable
--    while every claimed one is checked -- NULLs do not collide in a Postgres unique index,
--    the same property "Refund"."requestKey" relies on in migration 0002.
--
--    This is a constraint rather than a read-then-write for the same reason
--    "TicketTransfer_one_pending_per_ticket" and "TicketType_quantity_check" are. The natural
--    attack is a buyer resubmitting the UTR of a payment already used on another order; the
--    natural accident is two verifiers working the same queue, both reading "unseen" and both
--    minting. Application code loses both races. Postgres loses neither: the second write is
--    a 23505 (Prisma P2002) and the caller reports "that reference is already recorded".
--
--    Scoped to "orgId", not global. A UTR is only unique within the bank account that
--    received it, so two organizations collecting to different VPAs can legitimately see the
--    same reference, and a global index would refuse the second one for no reason.
--
--    Prisma has no syntax for a partial unique index, so this is raw and the model carries no
--    @@unique for it. Do not "tidy" it away -- prisma migrate diff will never re-emit it.
CREATE UNIQUE INDEX "Order_org_utr_unique" ON "Order"("orgId", "upiUtr") WHERE "upiUtr" IS NOT NULL;

-- 7. THE BACKSTOP: a UTR with no claim timestamp is incoherent state.
--
--    Same role as "Order_refunded_check" from migration 0002 -- application code sets both in
--    one write, and this turns the day that stops being true into a failed write with a stack
--    trace instead of an invisible orphan. "paymentClaimedAt" is the sort key of the
--    verification queue and the input to any "claimed three days ago, still unverified"
--    sweep, so a NULL there hides the order from the only screen that would ever have
--    resolved it: the buyer has paid real money and nobody is looking. The converse is
--    allowed on purpose (a claim timestamp with no UTR is a buyer who started the claim and
--    has not typed the reference yet).
--
--    ADD CONSTRAINT ... CHECK takes ACCESS EXCLUSIVE and scans the table to validate existing
--    rows. "upiUtr" was created NULL on every existing row two statements ago, so the scan is
--    trivially satisfied. If "Order" is ever large enough for the lock to matter, the two-step
--    form is ADD CONSTRAINT ... NOT VALID followed by a separate VALIDATE CONSTRAINT, which
--    takes only SHARE UPDATE EXCLUSIVE.
--
--    Like every CHECK in this folder it MUST survive later migrations on "Order" --
--    prisma migrate diff will never re-emit it. scripts/verify-constraints.mjs asserts it and
--    runs in the integration CI job. Verify by hand with:
--      SELECT conname FROM pg_constraint WHERE conname = 'Order_utr_claim_check';
ALTER TABLE "Order" ADD CONSTRAINT "Order_utr_claim_check" CHECK ("upiUtr" IS NULL OR "paymentClaimedAt" IS NOT NULL);
