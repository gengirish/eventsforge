-- The buyer's payment receipt, `/receipt/[token]`. Additive and nullable: the old code never reads
-- the column, so migrate BEFORE the deploy (Prisma selects every column wherever a query names
-- none, so the new client against the old table fails on ordinary Order reads).
--
-- No backfill. NULL means "no receipt link issued yet"; `ensureReceiptToken()` mints one the first
-- time a paid order's ticket email is composed, including a resend of an older order.

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "receiptToken" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Order_receiptToken_key" ON "Order"("receiptToken");
