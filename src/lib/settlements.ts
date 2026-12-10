import crypto from "node:crypto";
import { Prisma, type SettlementStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { organizerNetPaise } from "@/lib/checkout";

/**
 * Settlement — paying the organizer what an event's gateway sales owe them.
 * PLAN-SETTLEMENT.md, and specifically its three resolved decisions (D1/D2/D3).
 *
 * **Nothing in this module moves money.** The transfer is a human at a bank app; these rows are
 * the record that it happened, and `markSettlementsPaid()` records an assertion about the past.
 * This is the same posture `recordOfflinePayout()` takes on the refund side and `claimUpiPayment()`
 * takes on the collection side: a typed-in reference is a claim, never a settlement. Never add a
 * route or cron that turns "a batch exists" into a transfer.
 *
 * ── Only the gateway rail is settled here ─────────────────────────────────────
 *
 * A `UPI_VPA` order is already settled at the moment it is paid: the buyer pays the organizer's
 * own `collectionVpa` and the money never touches the IntelliForge merchant account, so there is
 * no net to pay out and no platform fee was charged. `claimOrders()` excludes them **in SQL**, not
 * in a filter above it — a UPI order inside a batch is a claim to owe somebody money we never
 * held.
 *
 * ── One batch settles one event ───────────────────────────────────────────────
 *
 * PLAN-SETTLEMENT.md D2. `Order.eventId` is `NOT NULL`, so per-event batches partition an org's
 * orders exactly and nothing can fall between two of them. The consequence is that one real bank
 * transfer may cover several events, so `markSettlementsPaid()` is plural and `utrReference` is
 * deliberately not unique.
 *
 * ── A settled batch is frozen; refunds carry forward ──────────────────────────
 *
 * PLAN-SETTLEMENT.md D3. `Settlement.netPaise` is what was actually transferred and is never
 * rewritten. A refund landing on an order an earlier batch already paid out becomes a **debit
 * claimed by the next batch for the same event**, through `Refund.settlementId`. Recomputing a
 * settled batch instead would make it stop matching the bank statement, which is the one thing
 * the ledger exists to match. `netPaise` may therefore be negative, and there is no CHECK
 * forbidding it: a period whose carried-forward refunds exceed its new sales genuinely means the
 * organizer owes money back.
 *
 * ── The claim is one transaction, and the statement ORDER is the whole design ──
 *
 * Membership and arithmetic are the same statement — every claim is a conditional UPDATE with
 * RETURNING, never a SELECT followed by an UPDATE. A row landing between a select and an update
 * produces a batch whose total disagrees with its own contents. Same discipline as
 * `markOrderPaid()`'s conditional claim and `takeHold()`'s conditional decrement.
 *
 *     1. INSERT "Settlement"          — the FK target must exist before anything references it
 *     2. claim ADJUSTMENTS            — refunds against orders settled by an EARLIER batch
 *     3. claim ORDERS                 — this event's unsettled paid gateway orders
 *     4. absorb THIS batch's refunds  — stamped, NOT debited
 *     5. UPDATE "Settlement" totals   — computed in JS from 2, 3 and 4
 *
 * **2 before 3.** Step 2 catches the D3 carry-forward. Step 3's orders were `settlementId IS
 * NULL`, so the two sets are provably disjoint. Run 3 first and the orders it just claimed become
 * eligible for 2, which debits their refunds a second time on top of the `refundedPaise` already
 * inside their net.
 *
 * **4 after 3.** Step 3's `refundedPaise` already bakes in every refund against those orders, so
 * step 4 stamps them *without debiting them*. That stamp is what stops a LATER batch's step 2
 * claiming them as adjustments and debiting them twice — a bug that first appears on the second
 * batch, a month after it ships, which is exactly the kind that gets written off as a
 * reconciliation mistake.
 *
 * ── One cross-module dependency, and it is load-bearing ───────────────────────
 *
 * Between step 3 and step 4 there is a window in which a refund could commit against an order
 * this batch has just claimed: its amount would not be in the `refundedPaise` step 3 read, but
 * step 4 would stamp it anyway — swallowed, never debited, money missing from the ledger for ever.
 *
 * That window is closed by `voidAndQueueRefund()` taking `SELECT … FOR UPDATE` on the `Order` row
 * (`src/lib/refunds.ts`, header fact 3). Step 3's UPDATE holds an exclusive row lock on every
 * claimed order until this transaction commits, so a refund transaction either already held the
 * lock (and blocks step 3, landing *before* the batch) or blocks on it (and lands *after*). There
 * is no interleaving.
 *
 * **If that `FOR UPDATE` is ever removed from `refunds.ts`, this race reopens silently** — every
 * test here would still pass, because it only manifests under concurrency. `tests/unit/
 * settlements.test.ts` covers it directly.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How long an order must have been paid before a batch may claim it.
 *
 * Its job is Razorpay's cut. `gatewayFeePaise` is filled in by whichever confirmation path
 * carries the payment entity, and Razorpay reports the fee on capture — so settling too early
 * pays out a net that has not had the gateway fee taken off it yet, **overstating what the
 * organizer is owed by whatever Razorpay took**. It is the same fact `order-money-card.tsx`
 * encodes by printing "not reported yet" rather than ₹0.00.
 *
 * 48h rather than a tighter window because the cost is asymmetric: settling late is an
 * inconvenience, settling an unreported fee is an overpayment that has to be clawed back from
 * somebody who has already spent it.
 */
export const SETTLEMENT_HOLD_HOURS = 48;

const REFERENCE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const REFERENCE_LENGTH = 6;

/** `ST-8KQ2M4`. Mirrors `generateOrderReference()`; a collision is a clean unique-index retry. */
export function generateSettlementReference(): string {
  const bytes = crypto.randomBytes(REFERENCE_LENGTH);
  let out = "";
  for (let i = 0; i < REFERENCE_LENGTH; i++) {
    out += REFERENCE_ALPHABET[bytes[i] & 31];
  }
  return `ST-${out}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type SettlementTotals = {
  grossPaise: number;
  platformFeePaise: number;
  /** GST on those platform fees — IntelliForge's tax, deducted beside the fee. */
  feeGstPaise: number;
  gatewayFeePaise: number;
  refundedPaise: number;
  netPaise: number;
};

export type CutSettlementFailure =
  | "EVENT_NOT_FOUND"
  /** No unsettled orders past the cutoff and no unaccounted refunds. Nothing to record. */
  | "NOTHING_TO_SETTLE";

export type CutSettlementResult =
  | {
      ok: true;
      settlement: SettlementTotals & {
        id: string;
        reference: string;
        orgId: string;
        eventId: string;
        status: SettlementStatus;
        createdAt: Date;
      };
      /** Orders claimed by this batch. */
      orderCount: number;
      /** Refunds against EARLIER batches' orders, debited here (the D3 carry-forward). */
      adjustmentCount: number;
      /**
       * Refunds on THIS batch's own orders, stamped but not debited — they were already inside
       * the `refundedPaise` step 3 read. Reported because it is the only externally visible
       * evidence that step 4 ran, and step 4 not running is a double-count on the next batch.
       */
      absorbedRefundCount: number;
    }
  | { ok: false; reason: CutSettlementFailure };

export type MarkSettledResult =
  | {
      ok: true;
      /** Batches this call moved PENDING → SETTLED. */
      settled: string[];
      /** Batches already SETTLED. Not an error — a replayed call reports them and changes nothing. */
      alreadySettled: string[];
    }
  | { ok: false; reason: "NOT_FOUND" | "MIXED_ORGS" | "EMPTY" };

type ClaimedOrderRow = {
  id: string;
  totalPaise: number;
  platformFeePaise: number;
  feeGstPaise: number;
  gatewayFeePaise: number;
  refundedPaise: number;
};

type ClaimedRefundRow = {
  amountPaise: number;
  feePortionPaise: number;
};

// ─────────────────────────────────────────────────────────────────────────────
// Cutting a batch
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sweep one event's unsettled gateway money into a new PENDING batch.
 *
 * Takes an **event** id and derives `orgId` from it — never both. A caller-supplied pair that
 * disagrees would file a batch under the wrong organization, and there is no reason to accept an
 * argument whose only possible effect is to be wrong.
 *
 * Idempotent in the way that matters: every claim is `settlementId IS NULL`, so running this
 * twice in a row produces one batch with the money and one `NOTHING_TO_SETTLE`.
 */
export async function cutSettlement(
  eventId: string,
  options: { cutoff?: Date } = {}
): Promise<CutSettlementResult> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, orgId: true },
  });
  if (!event) return { ok: false, reason: "EVENT_NOT_FOUND" };

  const cutoff =
    options.cutoff ?? new Date(Date.now() - SETTLEMENT_HOLD_HOURS * 60 * 60 * 1000);

  return prisma.$transaction(async (tx) => {
    // ── 1. The batch row, with zero totals ──────────────────────────────────
    //
    // Written first because it is the FK target steps 2–4 stamp onto. Its totals are corrected
    // in step 5; nothing reads them in between, and the whole thing is one transaction, so a
    // zeroed row is never observable.
    const created = await tx.settlement.create({
      data: {
        orgId: event.orgId,
        eventId: event.id,
        reference: generateSettlementReference(),
        grossPaise: 0,
        platformFeePaise: 0,
        feeGstPaise: 0,
        gatewayFeePaise: 0,
        refundedPaise: 0,
        netPaise: 0,
      },
      select: { id: true, reference: true, status: true, createdAt: true },
    });

    // ── 2. ADJUSTMENTS — the D3 carry-forward, and it runs FIRST ────────────
    //
    // Refunds nobody has accounted for, against orders an EARLIER batch already paid out. The
    // organizer was paid a net that did not know about them, so they are a debit here.
    //
    // Event-scoped through the subquery (D2 consequence 4): a refund belongs to the batch for
    // *its own order's* event, never to whichever event happens to be settled next. `Refund` has
    // no `eventId` of its own, which is why this is a join back to `Order` rather than a column
    // comparison.
    //
    // Ordering: this must precede step 3. Step 3 claims rows that are `settlementId IS NULL`, so
    // the two sets are disjoint only while this one runs against `IS NOT NULL` first.
    const adjustments = await tx.$queryRaw<ClaimedRefundRow[]>(Prisma.sql`
      UPDATE "Refund" SET "settlementId" = ${created.id}
      WHERE "status" = 'PROCESSED'
        AND "settlementId" IS NULL
        AND "orderId" IN (
          SELECT "id" FROM "Order"
          WHERE "eventId" = ${event.id} AND "settlementId" IS NOT NULL
        )
      RETURNING "amountPaise", "feePortionPaise"
    `);

    // ── 3. ORDERS ───────────────────────────────────────────────────────────
    //
    // Every conjunct here is load-bearing:
    //
    //   paymentModeSnapshot = 'GATEWAY'
    //     The UPI rail settles itself. See the header.
    //
    //   settlementId IS NULL
    //     The guard. Two concurrent cuts both read their own snapshot; only one gets the row.
    //
    //   paidAt < cutoff
    //     Gives Razorpay time to report its fee. See SETTLEMENT_HOLD_HOURS.
    //
    //   NOT (left(razorpayPaymentId, 4) IS NOT DISTINCT FROM 'pay_' AND gatewayFeePaise = 0)
    //     A real Razorpay capture whose fee still has not landed even past the cutoff. Excluded
    //     rather than paid at an overstated net; it settles on a later batch once the fee
    //     arrives. Matched on the `pay_` prefix specifically so it does NOT catch the two kinds
    //     of gateway-rail order that legitimately carry no gateway fee: a ₹0 order that skipped
    //     Razorpay entirely (`reason: 'FREE'`), and a manually-settled one carrying a synthesized
    //     `manual_…` reference. A blanket `gatewayFeePaise > 0` would exclude both for ever, and
    //     silently — they would simply never appear in a batch.
    //
    //     **`IS NOT DISTINCT FROM`, not `=`, and that is not style.** A free order has a NULL
    //     `razorpayPaymentId`, so `left(NULL, 4) = 'pay_'` is NULL rather than false; `NOT (NULL
    //     AND true)` is NULL, and a WHERE clause drops a NULL row. With `=` here, every order
    //     that never touched Razorpay was silently excluded from settlement for ever — no error,
    //     no empty batch, just money that never appeared in a payout. `IS NOT DISTINCT FROM`
    //     is NULL-safe and yields false for a NULL id, which is the intended reading.
    //
    //   NOT EXISTS (a PENDING refund)
    //     That money is about to move. Paying it out now means clawing it back on the next
    //     batch, for no gain over waiting one cycle.
    //
    // The UPDATE row-locks every claimed order until this transaction commits, which is what
    // closes the step-3/step-4 window described in the header.
    const orders = await tx.$queryRaw<ClaimedOrderRow[]>(Prisma.sql`
      UPDATE "Order" SET "settlementId" = ${created.id}
      WHERE "eventId" = ${event.id}
        AND "status" = 'PAID'
        AND "paymentModeSnapshot" = 'GATEWAY'
        AND "settlementId" IS NULL
        AND "paidAt" IS NOT NULL
        AND "paidAt" < ${cutoff}
        AND NOT (
          left("razorpayPaymentId", 4) IS NOT DISTINCT FROM 'pay_'
          AND "gatewayFeePaise" = 0
        )
        AND NOT EXISTS (
          SELECT 1 FROM "Refund" r
          WHERE r."orderId" = "Order"."id" AND r."status" = 'PENDING'
        )
      RETURNING "id", "totalPaise", "platformFeePaise", "feeGstPaise", "gatewayFeePaise", "refundedPaise"
    `);

    // Nothing claimed on either side. Roll the empty batch back rather than leaving a row
    // asserting that a ₹0 payout happened — an organizer reading their billing screen should see
    // the periods money actually moved in, not every time somebody ran the sweep.
    if (orders.length === 0 && adjustments.length === 0) {
      throw new NothingToSettle();
    }

    // ── 4. Absorb this batch's own refunds — stamped, NOT debited ───────────
    //
    // These are already inside the `refundedPaise` step 3 returned, so debiting them here would
    // count them twice. The stamp exists purely so a LATER batch's step 2 cannot claim them.
    //
    // Guarded on a non-empty id list: `IN ()` is a syntax error in Postgres, and an empty batch of
    // orders (adjustments only) is a real case.
    let absorbed: ClaimedRefundRow[] = [];
    if (orders.length > 0) {
      absorbed = await tx.$queryRaw<ClaimedRefundRow[]>(Prisma.sql`
        UPDATE "Refund" SET "settlementId" = ${created.id}
        WHERE "settlementId" IS NULL
          AND "orderId" IN (${Prisma.join(orders.map((o) => o.id))})
        RETURNING "amountPaise", "feePortionPaise"
      `);
    }

    // ── 5. Totals ───────────────────────────────────────────────────────────
    const totals = computeSettlementTotals(orders, adjustments);

    const settlement = await tx.settlement.update({
      where: { id: created.id },
      data: totals,
      select: {
        id: true,
        reference: true,
        orgId: true,
        eventId: true,
        status: true,
        createdAt: true,
        grossPaise: true,
        platformFeePaise: true,
        feeGstPaise: true,
        gatewayFeePaise: true,
        refundedPaise: true,
        netPaise: true,
      },
    });

    return {
      ok: true as const,
      settlement,
      orderCount: orders.length,
      adjustmentCount: adjustments.length,
      absorbedRefundCount: absorbed.length,
    };
  }).catch((error: unknown) => {
    if (error instanceof NothingToSettle) {
      return { ok: false as const, reason: "NOTHING_TO_SETTLE" as const };
    }
    throw error;
  });
}

/** Internal control flow: rolls the transaction back without reporting a failure to the caller. */
class NothingToSettle extends Error {
  constructor() {
    super("NOTHING_TO_SETTLE");
    this.name = "NothingToSettle";
  }
}

/**
 * The batch arithmetic, pure and separately testable.
 *
 * **The five columns are the organizer's ledger and they add up**, which is the property that
 * makes the billing screen readable:
 *
 *     net = gross − platformFee − feeGst − gatewayFee − refunded
 *
 * `feeGst` is GST on the platform fee, IntelliForge's tax, so it leaves with the fee. GST on
 * *tickets* is the organizer's and stays inside `gross`: it is paid out to them, and remitting it
 * is theirs to do.
 *
 * Equivalently, `Σ organizerNetPaise(order) − Σ adjustment.amountPaise` — asserted below rather
 * than assumed, because the two expressions drifting apart is exactly the silent failure the
 * one-definition rule exists to prevent. `organizerNetPaise()` stays the authority on what one
 * order owes; this function is only responsible for aggregating and for the carry-forward.
 *
 * **`platformFeePaise` here means "charged", not "retained".** The platform fee returned to a
 * buyer on a refund (`Refund.feePortionPaise`) is a *component of* `amountPaise` and is therefore
 * already inside `refundedPaise` — subtracting it again would double-count it and break the
 * identity above. The schema comment on `feePortionPaise` refers to a different question, platform
 * revenue rather than organizer net; that figure is derivable from the refunds this batch stamped
 * and is deliberately not one of these five columns.
 */
export function computeSettlementTotals(
  orders: readonly ClaimedOrderRow[],
  adjustments: readonly ClaimedRefundRow[]
): SettlementTotals {
  const sum = (ns: readonly number[]) => ns.reduce((a, b) => a + b, 0);

  const grossPaise = sum(orders.map((o) => o.totalPaise));
  const platformFeePaise = sum(orders.map((o) => o.platformFeePaise));
  const feeGstPaise = sum(orders.map((o) => o.feeGstPaise));
  const gatewayFeePaise = sum(orders.map((o) => o.gatewayFeePaise));

  const refundedWithinOrders = sum(orders.map((o) => o.refundedPaise));
  const carriedForward = sum(adjustments.map((r) => r.amountPaise));
  const refundedPaise = refundedWithinOrders + carriedForward;

  // May be negative. See the header (D3) and the absent CHECK in the migration.
  const netPaise = grossPaise - platformFeePaise - feeGstPaise - gatewayFeePaise - refundedPaise;

  // The two derivations must agree. If this ever throws, one of them has been "simplified".
  const viaOrganizerNet = sum(orders.map((o) => organizerNetPaise(o))) - carriedForward;
  if (netPaise !== viaOrganizerNet) {
    throw new Error(
      `settlement arithmetic disagrees: columns=${netPaise} organizerNetPaise=${viaOrganizerNet}`
    );
  }

  return { grossPaise, platformFeePaise, feeGstPaise, gatewayFeePaise, refundedPaise, netPaise };
}

// ─────────────────────────────────────────────────────────────────────────────
// Recording that the transfer happened
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Record one bank transfer against one or more batches.
 *
 * **Plural, and that is the D2 consequence.** One transfer may cover several events, and those
 * batches share a single `utrReference` recorded in one transaction — a per-id route would let a
 * three-event transfer half-succeed and leave two batches claiming a UTR the third does not.
 *
 * **`utrReference` is deliberately not validated as a UTR.** `normalizeUtr()` enforces the 12
 * digits a UPI app returns, and a payout is usually NEFT/IMPS/RTGS, whose references are neither.
 * The same reasoning already governs `Refund.payoutReference`: a stricter rule pushes organizers
 * into inventing a number to get past the form.
 *
 * The guard is the conditional UPDATE (`WHERE status = 'PENDING'`), not the read above it. A
 * replayed call reports the ids as `alreadySettled` and changes nothing — it does not overwrite
 * the UTR of a payout already recorded, because the second assertion is not more true than the
 * first.
 */
export async function markSettlementsPaid(
  ids: readonly string[],
  input: { utrReference: string; notes?: string | null }
): Promise<MarkSettledResult> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { ok: false, reason: "EMPTY" };

  const utrReference = input.utrReference.trim();
  if (utrReference.length === 0) return { ok: false, reason: "EMPTY" };

  const found = await prisma.settlement.findMany({
    where: { id: { in: unique } },
    select: { id: true, orgId: true, status: true },
  });

  if (found.length !== unique.length) return { ok: false, reason: "NOT_FOUND" };

  // One transfer belongs to one organizer. A mixed list is a mistake worth refusing outright
  // rather than half-applying — the same posture as refusing a cross-org id anywhere else.
  if (new Set(found.map((s) => s.orgId)).size > 1) return { ok: false, reason: "MIXED_ORGS" };

  const settled = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      UPDATE "Settlement"
      SET "status" = 'SETTLED',
          "settledAt" = now(),
          "utrReference" = ${utrReference},
          "notes" = ${input.notes ?? null}
      WHERE "id" IN (${Prisma.join(unique)}) AND "status" = 'PENDING'
      RETURNING "id"
    `);
    return rows.map((r) => r.id);
  });

  const settledSet = new Set(settled);
  return {
    ok: true,
    settled,
    alreadySettled: unique.filter((id) => !settledSet.has(id)),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading
// ─────────────────────────────────────────────────────────────────────────────

export type SettlementListItem = SettlementTotals & {
  id: string;
  reference: string;
  eventId: string;
  eventTitle: string;
  status: SettlementStatus;
  utrReference: string | null;
  settledAt: Date | null;
  notes: string | null;
  createdAt: Date;
  orderCount: number;
};

/**
 * One organization's batches, newest first. Org-scoped by an explicit `where`, like every other
 * read in this codebase — there is no invisible middleware doing it.
 */
export async function loadSettlements(
  orgId: string,
  options: { eventId?: string; take?: number } = {}
): Promise<SettlementListItem[]> {
  const rows = await prisma.settlement.findMany({
    where: { orgId, ...(options.eventId ? { eventId: options.eventId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: Math.min(options.take ?? 50, 200),
    select: {
      id: true,
      reference: true,
      eventId: true,
      status: true,
      utrReference: true,
      settledAt: true,
      notes: true,
      createdAt: true,
      grossPaise: true,
      platformFeePaise: true,
      feeGstPaise: true,
      gatewayFeePaise: true,
      refundedPaise: true,
      netPaise: true,
      event: { select: { title: true } },
      _count: { select: { orders: true } },
    },
  });

  return rows.map(({ event, _count, ...rest }) => ({
    ...rest,
    eventTitle: event.title,
    orderCount: _count.orders,
  }));
}
