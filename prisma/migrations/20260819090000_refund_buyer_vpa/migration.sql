-- Returning money on a rail that has no gateway.
--
-- An order settled outside Razorpay carries a synthesized `manual_…` payment reference, so
-- `isGatewayRefundable()` refuses it and `processRefund()` records the refund as an offline
-- liability: terminal, not retryable, and telling a human to "pay the buyer back through the
-- channel that collected it, then mark this refund settled". Neither half of that instruction was
-- possible. There was nowhere to record WHERE the money should go, and nothing that could mark it
-- settled — `settleRefund()` matches on `razorpayRefundId`, which such a refund never has.
--
-- All six columns are additive and nullable. None of them moves money, and none of them is read
-- by the drain cron or by the refunded-total accounting: `Order.refundedPaise` was already bumped
-- in the same transaction as the ticket void, long before any of this. Recording a destination is
-- not a refund — the collection side of this rail already learned that a typed-in string is an
-- assertion (`Order.upiUtr`, and `claimUpiPayment()` which mints nothing).

ALTER TABLE "Refund"
  ADD COLUMN "buyerVpa"              TEXT,
  ADD COLUMN "buyerVpaCollectedAt"   TIMESTAMPTZ(3),
  ADD COLUMN "vpaClaimToken"         TEXT,
  ADD COLUMN "vpaClaimExpiresAt"     TIMESTAMPTZ(3),
  ADD COLUMN "payoutReference"       TEXT,
  ADD COLUMN "payoutMarkedAt"        TIMESTAMPTZ(3),
  ADD COLUMN "payoutMarkedByAdminId" TEXT;

-- The claim link is a bearer credential and a higher-value one than its siblings: `Ticket.token`
-- and `TicketTransfer.claimToken` grant admission, this one decides where a payment is sent.
-- UNIQUE so a token can never address two refunds; NULLs do not collide in a Postgres unique
-- index, so the overwhelming majority of refunds (gateway ones, which never mint a token) cost
-- nothing here.
CREATE UNIQUE INDEX "Refund_vpaClaimToken_key" ON "Refund" ("vpaClaimToken");

-- The organizer's work queue: which offline refunds are still owed.
CREATE INDEX "Refund_orgId_payoutMarkedAt_idx" ON "Refund" ("orgId", "payoutMarkedAt");

-- A destination is either absent or complete. A row carrying a VPA with no collection timestamp
-- (or the reverse) means some later edit wrote one and forgot the other, and the thing that would
-- be lost is the audit answer to "when did the buyer tell us this?" — the same reason
-- `Order_org_utr_unique` is enforced by Postgres rather than by application care.
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_buyer_vpa_complete"
  CHECK (("buyerVpa" IS NULL) = ("buyerVpaCollectedAt" IS NULL));

-- Likewise for the payout half. `payoutMarkedByAdminId` is deliberately NOT in this check: a
-- payout recorded by a script or a cron has no admin, exactly as `Refund.initiatedByAdminId` is
-- nullable for the same reason.
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_payout_complete"
  CHECK (("payoutReference" IS NULL) = ("payoutMarkedAt" IS NULL));
