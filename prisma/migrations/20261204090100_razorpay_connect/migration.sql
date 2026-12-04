-- Razorpay Connect, part 2 of 2: the connection table and the order's account snapshot.
-- PLAN-RAZORPAY-CONNECT.md, "Design -> Schema", D2 and D5.
--
-- NOTE: pure ASCII, for the reason at the top of 0003_scanner_pin_hash.
--
-- Depends on 20261204090000_payment_mode_razorpay_connect having COMMITTED the enum value: the
-- "Order_connect_account" CHECK below uses the literal 'RAZORPAY_CONNECT', which Postgres refuses
-- in the transaction that added it. That file records why the split was chosen over a ::text cast.
--
-- Additive only: one nullable column on "Order", one new table, its indexes and CHECKs. Nothing
-- existing is altered or dropped, so this is safe to apply while an event is on sale. The new
-- CHECK on "Order" validates existing rows, and passes trivially: no row can carry the new enum
-- value yet.
--
-- WHAT THE RAIL IS. The organizer connects their OWN Razorpay account through IntelliForge's
-- Technology Partner app (OAuth). Orders are created in that account with the host's access
-- token and the buyer's money settles into the host's balance -- never through ours. So: no
-- platform fee, no settlement batch (cutSettlement() claims = 'GATEWAY' in SQL), and refunds run
-- with the host's token against the account recorded on the order.

-- 1. The account that took the payment, snapshotted on the order.
--
--    Written in the same conditional UPDATE that attaches "razorpayOrderId". Not derived from the
--    org's current connection, because a host may disconnect and reconnect a DIFFERENT account,
--    and a refund must go to the account that holds the money. The partner webhook matches on it
--    as well, so an event from one host's account cannot mark another host's order paid.
--
--    No new index: the webhook finds the order by "razorpayOrderId", which already has the unique
--    index "Order_razorpayOrderId_key" from 0000_init, and then compares this column on that one
--    row.
ALTER TABLE "Order" ADD COLUMN "razorpayAccountId" TEXT;

-- A connected order that has a Razorpay order attached must say which account it lives in.
-- Without it the order can be neither refunded (which token?) nor matched by the partner webhook.
-- Before attach ("razorpayOrderId" IS NULL) the account is legitimately unknown, and the other two
-- rails never set it.
ALTER TABLE "Order" ADD CONSTRAINT "Order_connect_account"
  CHECK ("paymentModeSnapshot" <> 'RAZORPAY_CONNECT'
         OR "razorpayOrderId" IS NULL
         OR "razorpayAccountId" IS NOT NULL);

-- 2. The connection.
--
--    A FOURTH exposure class: "payoutVpa" is ours-to-them (OWNER-only), "collectionVpa" is theirs
--    and public, "Refund"."buyerVpa" is buyer PII. These tokens never leave the server and are
--    never logged; they are stored only as AES-256-GCM ciphertext. "publicToken" is the Checkout
--    key and is public by design.
--
--    One row per org ("orgId" UNIQUE). Disconnect keeps the row: it sets "revokedAt" and nulls
--    both token columns, which is why they are nullable. Reconnect UPDATEs the same row, so the
--    history kept is the latest disconnect only; the per-payment record that matters is
--    "Order"."razorpayAccountId" above.
--
--    "orgId" is NOT NULL with ON DELETE CASCADE like every tenant-scoped table: deleting an org
--    takes its connection with it, and an orphaned credential is structurally impossible.
CREATE TABLE "RazorpayConnection" (
    "id"                 TEXT NOT NULL,
    "orgId"              TEXT NOT NULL,
    "accountId"          TEXT NOT NULL,
    "mode"               TEXT NOT NULL,
    "publicToken"        TEXT NOT NULL,
    "accessTokenEnc"     TEXT,
    "refreshTokenEnc"    TEXT,
    "accessExpiresAt"    TIMESTAMPTZ(3) NOT NULL,
    "refreshExpiresAt"   TIMESTAMPTZ(3) NOT NULL,
    "connectedByAdminId" TEXT NOT NULL,
    "connectedAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt"          TIMESTAMPTZ(3),
    "lastIssue"          TEXT,
    "lastIssueAt"        TIMESTAMPTZ(3),

    CONSTRAINT "RazorpayConnection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RazorpayConnection_orgId_key" ON "RazorpayConnection"("orgId");

-- The revoke webhook names an account, not an org. Plain index for that lookup; the partial
-- unique index below covers live rows only, and history rows must stay findable too.
CREATE INDEX "RazorpayConnection_accountId_idx" ON "RazorpayConnection"("accountId");

ALTER TABLE "RazorpayConnection" ADD CONSTRAINT "RazorpayConnection_orgId_fkey"
  FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 3. Constraints Prisma has no syntax for.

-- D5: one Razorpay account may be LIVE on only one organization (ACCOUNT_IN_USE). Otherwise the
-- revoke webhook, which carries only the account id, would disconnect an unrelated org. Partial
-- on "revokedAt" IS NULL so history rows never collide: an account one org disconnected may be
-- connected by another, so a revoked row and a live row on one account coexist. Enforced here
-- rather than by a read in the callback, because two callbacks racing would both read "unused"
-- and both store.
CREATE UNIQUE INDEX "RazorpayConnection_live_account"
  ON "RazorpayConnection" ("accountId")
  WHERE "revokedAt" IS NULL;

-- A live connection is usable or it is not a live connection. Disconnect nulls the tokens AND sets
-- "revokedAt" in one write; a later edit that nulls them without revoking would leave a row that
-- reads as connected, lets events publish, and then fails every checkout on a decrypt of NULL.
ALTER TABLE "RazorpayConnection" ADD CONSTRAINT "RazorpayConnection_live_has_tokens"
  CHECK ("revokedAt" IS NOT NULL
         OR ("accessTokenEnc" IS NOT NULL AND "refreshTokenEnc" IS NOT NULL));

-- Derived from the public token prefix (rzp_test_oauth_ / rzp_live_oauth_). A third spelling
-- would slip past the live-key-off-production guard, which tests for 'live'.
ALTER TABLE "RazorpayConnection" ADD CONSTRAINT "RazorpayConnection_mode_valid"
  CHECK ("mode" IN ('test', 'live'));

-- AUTH: Razorpay refused the token (revoked / expired) -> Reconnect.
-- ACCOUNT: Razorpay refused the account (most likely KYC unfinished) -> finish activation.
-- The settings card branches on exactly these two; any other value would render as neither.
ALTER TABLE "RazorpayConnection" ADD CONSTRAINT "RazorpayConnection_last_issue_valid"
  CHECK ("lastIssue" IS NULL OR "lastIssue" IN ('AUTH', 'ACCOUNT'));

-- Written together or not at all, in the style of "Refund_buyer_vpa_complete": an issue with no
-- timestamp cannot be told apart from a stale one, and a timestamp with no issue means nothing.
ALTER TABLE "RazorpayConnection" ADD CONSTRAINT "RazorpayConnection_last_issue_complete"
  CHECK (("lastIssue" IS NULL) = ("lastIssueAt" IS NULL));
