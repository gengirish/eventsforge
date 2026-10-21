// Proves the database-level invariants actually hold against a real database, rather than
// trusting that application code is the only writer:
//
//   - TicketType_quantity_check  (migration 0001) rejects an oversell        — phase 3 gate 2
//   - Order_refunded_check       (migration 0002) rejects an over-refund     — R0 gate
//   - Refund.requestKey          (migration 0002) rejects a duplicate request key
//   - Order_utr_claim_check      (upi_vpa_collection) rejects a UTR with no claim timestamp
//   - Order_org_utr_unique       (upi_vpa_collection) rejects one UTR settling two orders
//   - PromoCode_min_quantity_positive / PromoCode_flat_per_ticket_value
//                                (promo_min_quantity_per_ticket) reject a bad group-offer code
//   - every DateTime column      (migration 0004) is timestamptz, not zoneless timestamp
//   - the indexes the two crons' query paths depend on still exist
//
// Cleans up after itself. Runs in the integration CI job.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const tag = `checkverify-${Date.now()}`;
let failures = 0;

function check(name, passed, detail) {
  console.log(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!passed) failures++;
}

try {
  const org = await prisma.organization.create({
    data: { name: tag, slug: tag },
  });
  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      slug: tag,
      title: "Constraint verification",
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 90_000_000),
    },
  });
  const tier = await prisma.ticketType.create({
    data: { eventId: event.id, name: "GA", pricePaise: 50000, quantityTotal: 10 },
  });

  // 1. held + sold must not exceed total
  try {
    await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = 11 WHERE id = ${tier.id}`;
    check("oversell via quantityHeld is rejected", false, "UPDATE succeeded — constraint is NOT enforcing");
  } catch (e) {
    check("oversell via quantityHeld is rejected", /TicketType_quantity_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 2. the combination, not just each column
  await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = 6, "quantitySold" = 4 WHERE id = ${tier.id}`;
  check("held 6 + sold 4 of 10 is allowed", true, "boundary accepted");
  try {
    await prisma.$executeRaw`UPDATE "TicketType" SET "quantitySold" = 5 WHERE id = ${tier.id}`;
    check("held 6 + sold 5 of 10 is rejected", false, "UPDATE succeeded — combination is NOT checked");
  } catch (e) {
    check("held 6 + sold 5 of 10 is rejected", /TicketType_quantity_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 3. negatives
  try {
    await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = -1 WHERE id = ${tier.id}`;
    check("negative quantityHeld is rejected", false, "UPDATE succeeded");
  } catch (e) {
    check("negative quantityHeld is rejected", /TicketType_quantity_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 4. the conditional-update hold pattern from BLUEPRINT 4.1 actually blocks at capacity
  await prisma.$executeRaw`UPDATE "TicketType" SET "quantityHeld" = 0, "quantitySold" = 10 WHERE id = ${tier.id}`;
  const affected = await prisma.$executeRaw`
    UPDATE "TicketType" SET "quantityHeld" = "quantityHeld" + 1
    WHERE id = ${tier.id}
      AND "quantityTotal" - "quantitySold" - "quantityHeld" >= 1`;
  check("conditional hold on a sold-out tier affects 0 rows", affected === 0, `rows affected: ${affected}`);

  // ── Refunds (migration 0002) ────────────────────────────────────────────────────────
  //
  // Order_refunded_check is the money analogue of TicketType_quantity_check. src/lib/refunds.ts
  // bumps refundedPaise with a conditional UPDATE; this constraint is the backstop for the day
  // that guard is edited wrong, and the whole point is that it fails the write rather than
  // letting the ledger drift.
  const order = await prisma.order.create({
    data: {
      orgId: org.id,
      eventId: event.id,
      reference: `EF-${tag}`,
      buyerName: "Constraint Verification",
      buyerEmail: "constraint-verify@example.invalid",
      subtotalPaise: 50000,
      totalPaise: 50000,
    },
  });

  // 5. the constraint is present under the name the migration and this script agree on.
  //    A later migration that recreates "Order" without re-adding it fails here, loudly.
  const present = await prisma.$queryRaw`
    SELECT conname FROM pg_constraint WHERE conname = 'Order_refunded_check'`;
  check("Order_refunded_check exists", present.length === 1,
    present.length === 1 ? "found in pg_constraint" : "MISSING — a later migration dropped it");

  // 6. a full refund is legal; one paisa more is not
  await prisma.$executeRaw`UPDATE "Order" SET "refundedPaise" = "totalPaise" WHERE id = ${order.id}`;
  check("refundedPaise == totalPaise is allowed", true, "full-refund boundary accepted");
  try {
    await prisma.$executeRaw`UPDATE "Order" SET "refundedPaise" = "totalPaise" + 1 WHERE id = ${order.id}`;
    check("refundedPaise > totalPaise is rejected", false, "UPDATE succeeded — constraint is NOT enforcing");
  } catch (e) {
    check("refundedPaise > totalPaise is rejected", /Order_refunded_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 7. negatives — a refund reversal that double-subtracts must fail, not go negative
  try {
    await prisma.$executeRaw`UPDATE "Order" SET "refundedPaise" = -1 WHERE id = ${order.id}`;
    check("negative refundedPaise is rejected", false, "UPDATE succeeded");
  } catch (e) {
    check("negative refundedPaise is rejected", /Order_refunded_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 8. the conditional-increment pattern src/lib/refunds.ts uses (R2) blocks at the total,
  //    so concurrent partial refunds cannot sum past it. The CHECK above is the backstop;
  //    this is the guard.
  await prisma.$executeRaw`UPDATE "Order" SET "refundedPaise" = 40000 WHERE id = ${order.id}`;
  const overRefund = await prisma.$executeRaw`
    UPDATE "Order" SET "refundedPaise" = "refundedPaise" + 20000
    WHERE id = ${order.id} AND "refundedPaise" + 20000 <= "totalPaise"`;
  check("conditional refund increment past the total affects 0 rows", overRefund === 0,
    `rows affected: ${overRefund}`);

  // 9. requestKey is the idempotency guard: a double-clicked dashboard button, a retry
  //    endpoint and the drain cron must not be able to queue two refunds for one request.
  await prisma.refund.create({
    data: { orgId: org.id, orderId: order.id, amountPaise: 10000, requestKey: `req-${tag}` },
  });
  try {
    await prisma.refund.create({
      data: { orgId: org.id, orderId: order.id, amountPaise: 10000, requestKey: `req-${tag}` },
    });
    check("duplicate Refund.requestKey is rejected", false, "second insert succeeded — refunds are NOT idempotent");
  } catch (e) {
    check("duplicate Refund.requestKey is rejected", e.code === "P2002", `${e.code ?? "?"}: ${e.message.split("\n")[0]}`);
  }

  // 10. NULL requestKeys must still coexist — the escalation backlog written before 0002 has
  //     none, and a naive "" default would collide and block the second escalation.
  await prisma.refund.create({ data: { orgId: org.id, orderId: order.id, amountPaise: 1 } });
  await prisma.refund.create({ data: { orgId: org.id, orderId: order.id, amountPaise: 1 } });
  check("two Refunds with a NULL requestKey coexist", true, "NULLs do not collide in the unique index");

  // ── Direct UPI collection (migration upi_vpa_collection) ────────────────────────────
  //
  // The gateway rail proves a payment with an HMAC. This one cannot: no webhook, no
  // signature, no API to re-fetch. A buyer types a UTR and a human verifies it against a bank
  // app, so the guards that rail gets from cryptography this rail gets from Postgres — which
  // makes them exactly the kind of invariant this script exists to prove is really enforced.

  // 10a. Order_utr_claim_check is present under the name the migration and this script agree
  //      on. A later migration that recreates "Order" without re-adding it fails here.
  const utrCheck = await prisma.$queryRaw`
    SELECT conname FROM pg_constraint WHERE conname = 'Order_utr_claim_check'`;
  check("Order_utr_claim_check exists", utrCheck.length === 1,
    utrCheck.length === 1 ? "found in pg_constraint" : "MISSING — a later migration dropped it");

  // 10b. a UTR with no claim timestamp is incoherent: paymentClaimedAt is the sort key of the
  //      verification queue, so a NULL there hides a real payment from the only screen that
  //      would ever have resolved it.
  try {
    await prisma.$executeRaw`UPDATE "Order" SET "upiUtr" = '112233445566' WHERE id = ${order.id}`;
    check("upiUtr without paymentClaimedAt is rejected", false, "UPDATE succeeded — constraint is NOT enforcing");
  } catch (e) {
    check("upiUtr without paymentClaimedAt is rejected", /Order_utr_claim_check/.test(e.message), e.message.split("\n")[0]);
  }

  // 10c. both together are fine, and so is a claim that has no reference typed in yet.
  await prisma.$executeRaw`
    UPDATE "Order" SET "upiUtr" = '112233445566', "paymentClaimedAt" = now() WHERE id = ${order.id}`;
  check("upiUtr with paymentClaimedAt is allowed", true, "claimed-order boundary accepted");
  await prisma.$executeRaw`
    UPDATE "Order" SET "upiUtr" = NULL, "paymentClaimedAt" = now() WHERE id = ${order.id}`;
  check("paymentClaimedAt without upiUtr is allowed", true, "buyer started the claim, has not typed the reference");
  await prisma.$executeRaw`
    UPDATE "Order" SET "upiUtr" = '112233445566', "paymentClaimedAt" = now() WHERE id = ${order.id}`;

  // 10d. THE GUARD: one bank reference must not settle two orders. Enforced by a partial
  //      unique index rather than a read-then-write, because the accident to prevent is two
  //      verifiers working the same queue who both read "unseen" and both mint.
  const secondOrder = {
    orgId: org.id,
    eventId: event.id,
    reference: `EF-${tag}-2`,
    buyerName: "Constraint Verification",
    buyerEmail: "constraint-verify@example.invalid",
    subtotalPaise: 50000,
    totalPaise: 50000,
  };
  try {
    await prisma.order.create({
      data: { ...secondOrder, upiUtr: "112233445566", paymentClaimedAt: new Date() },
    });
    check("duplicate upiUtr within an org is rejected", false, "second insert succeeded — one payment could settle two orders");
  } catch (e) {
    check("duplicate upiUtr within an org is rejected", e.code === "P2002", `${e.code ?? "?"}: ${e.message.split("\n")[0]}`);
  }

  // 10e. NULLs must still coexist — every unclaimed order has a NULL upiUtr, and a unique
  //      index that collided on them would make the table insertable exactly once.
  await prisma.order.create({ data: { ...secondOrder, reference: `EF-${tag}-3` } });
  await prisma.order.create({ data: { ...secondOrder, reference: `EF-${tag}-4` } });
  check("two Orders with a NULL upiUtr coexist", true, "NULLs do not collide in the partial unique index");

  // 10f. the index is scoped to the org on purpose: a UTR is only unique within the bank
  //      account that received it, and two orgs collecting to different VPAs can legitimately
  //      report the same reference. A global index would refuse the second one for no reason.
  const otherOrg = await prisma.organization.create({ data: { name: `${tag}-b`, slug: `${tag}-b` } });
  const otherEvent = await prisma.event.create({
    data: {
      orgId: otherOrg.id,
      slug: `${tag}-b`,
      title: "Constraint verification (second org)",
      startsAt: new Date(Date.now() + 86_400_000),
      endsAt: new Date(Date.now() + 90_000_000),
    },
  });
  await prisma.order.create({
    data: {
      ...secondOrder,
      orgId: otherOrg.id,
      eventId: otherEvent.id,
      reference: `EF-${tag}-b1`,
      upiUtr: "112233445566",
      paymentClaimedAt: new Date(),
    },
  });
  check("the same upiUtr in a different org is allowed", true, "uniqueness is scoped to orgId, not global");

  // 10g. the snapshot default is the BACKFILL value. Every row written before the migration
  //      was a Razorpay order, so an order created without an explicit mode must read GATEWAY
  //      — flipping this to UPI_VPA would relabel all of history.
  const backfilled = await prisma.order.findUnique({
    where: { reference: `EF-${tag}-3` },
    select: { paymentModeSnapshot: true },
  });
  check("Order.paymentModeSnapshot defaults to GATEWAY", backfilled?.paymentModeSnapshot === "GATEWAY",
    `got ${backfilled?.paymentModeSnapshot} (UPI_VPA here would relabel every historical gateway order)`);

  // ── Promo codes (migration 20261021090000_promo_min_quantity_per_ticket) ─────────────
  //
  // FLAT_PER_TICKET multiplies valuePaise by a ticket count, so a missing, zero or negative
  // value is a code that silently does nothing or a negative discount scaled by the cart. The
  // PERCENT/FLAT value shape is still enforced only in application code; the CHECK is scoped to
  // the new member, and 10i below asserts it did not start refusing the old ones.
  const promoChecks = await prisma.$queryRaw`
    SELECT conname FROM pg_constraint
    WHERE conname IN ('PromoCode_min_quantity_positive', 'PromoCode_flat_per_ticket_value')`;
  check("PromoCode CHECKs exist", promoChecks.length === 2,
    `${promoChecks.length}/2 found${promoChecks.length === 2 ? "" : " — a later migration dropped one"}`);

  // 10h. the offer this exists for: ₹100 off per head, minimum 5 travellers.
  const groupPromo = await prisma.promoCode.create({
    data: {
      orgId: org.id, eventId: event.id, code: `${tag}-G5`.toUpperCase(),
      type: "FLAT_PER_TICKET", valuePaise: 10_000, minQuantity: 5,
    },
  });
  check("FLAT_PER_TICKET with valuePaise and minQuantity is allowed", true, "₹100/head, min 5 accepted");

  const promoRefusals = [
    ["minQuantity = 0 is rejected", "PromoCode_min_quantity_positive",
      () => prisma.$executeRaw`UPDATE "PromoCode" SET "minQuantity" = 0 WHERE id = ${groupPromo.id}`],
    ["negative minQuantity is rejected", "PromoCode_min_quantity_positive",
      () => prisma.$executeRaw`UPDATE "PromoCode" SET "minQuantity" = -5 WHERE id = ${groupPromo.id}`],
    ["FLAT_PER_TICKET with NULL valuePaise is rejected", "PromoCode_flat_per_ticket_value",
      () => prisma.$executeRaw`UPDATE "PromoCode" SET "valuePaise" = NULL WHERE id = ${groupPromo.id}`],
    ["FLAT_PER_TICKET with valuePaise = 0 is rejected", "PromoCode_flat_per_ticket_value",
      () => prisma.$executeRaw`UPDATE "PromoCode" SET "valuePaise" = 0 WHERE id = ${groupPromo.id}`],
    ["FLAT_PER_TICKET with negative valuePaise is rejected", "PromoCode_flat_per_ticket_value",
      () => prisma.$executeRaw`UPDATE "PromoCode" SET "valuePaise" = -100 WHERE id = ${groupPromo.id}`],
    ["FLAT_PER_TICKET with a stray valueBps is rejected", "PromoCode_flat_per_ticket_value",
      () => prisma.$executeRaw`UPDATE "PromoCode" SET "valueBps" = 1000 WHERE id = ${groupPromo.id}`],
  ];
  for (const [name, constraint, run] of promoRefusals) {
    try {
      await run();
      check(name, false, "UPDATE succeeded — constraint is NOT enforcing");
    } catch (e) {
      check(name, new RegExp(constraint).test(e.message), e.message.split("\n")[0]);
    }
  }

  // 10i. FLAT and PERCENT are untouched: FLAT is still "once per order" and neither is
  //      constrained by the new CHECK.
  await prisma.promoCode.create({
    data: { orgId: org.id, eventId: event.id, code: `${tag}-FLAT`.toUpperCase(), type: "FLAT", valuePaise: 10_000 },
  });
  await prisma.promoCode.create({
    data: { orgId: org.id, eventId: event.id, code: `${tag}-PCT`.toUpperCase(), type: "PERCENT", valueBps: 1_000 },
  });
  check("FLAT and PERCENT codes are unaffected", true, "both accepted with minQuantity NULL");

  // 11. the indexes the crons actually query on. Adding an index is cheap; discovering a
  //     missing one from a sequential scan on a 500k-row table at 3am is not.
  const wanted = [
    ["Hold_status_expiresAt_idx", "cron/release-holds + inline reap"],
    ["Order_status_createdAt_idx", "cron/reconcile-orders"],
    ["Refund_status_createdAt_idx", "cron/drain-refunds"],
    ["Refund_requestKey_key", "refund idempotency"],
    ["Order_org_utr_unique", "one UTR cannot settle two orders"],
    ["Order_orgId_status_paymentClaimedAt_idx", "the UPI verification queue"],
  ];
  const rows = await prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`;
  const have = new Set(rows.map((r) => r.indexname));
  for (const [name, why] of wanted) {
    check(`index ${name} exists`, have.has(name), why);
  }

  // ── Timestamps (migration 0004) ──────────────────────────────────────────────────────
  //
  // Every DateTime column must be `timestamptz`. Prisma's bare `DateTime` is `timestamp`
  // (no zone), and comparing a zoneless column against `now()` (a `timestamptz`) makes
  // Postgres supply the missing offset from the session `TimeZone` GUC. Four such
  // comparisons live in raw SQL, three of them inside `takeHold`'s conditional UPDATE, so
  // on a non-UTC cluster a wide-open tier refuses every buyer with SOLD_OUT and every fresh
  // Hold reads as already expired. Neon and CI both happen to run UTC, which is exactly why
  // this needs a catalog assertion rather than a passing test suite.
  //
  // This is a whole-schema sweep, not a list of known columns, because the failure mode is a
  // *new* DateTime added later without `@db.Timestamptz(3)`. A list would not catch that.
  const zoneless = await prisma.$queryRaw`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND data_type = 'timestamp without time zone'
    ORDER BY table_name, column_name`;
  check("every timestamp column is timestamptz", zoneless.length === 0,
    zoneless.length === 0
      ? "no zoneless timestamp columns"
      : `add @db.Timestamptz(3): ${zoneless.map((r) => `${r.table_name}.${r.column_name}`).join(", ")}`);

  // 13. the six columns whose comparison is load-bearing, named explicitly. The sweep above
  //     already covers them; this fails with a more useful message if someone "fixes" a
  //     migration by converting only the columns a test happened to exercise.
  const critical = await prisma.$queryRaw`
    SELECT table_name, column_name, data_type
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND (table_name, column_name) IN (
        (${"Hold"}, ${"expiresAt"}), (${"Event"}, ${"endsAt"}),
        (${"TicketType"}, ${"salesStartAt"}), (${"TicketType"}, ${"salesEndAt"}),
        (${"PromoCode"}, ${"startsAt"}), (${"PromoCode"}, ${"endsAt"}))`;
  const wrong = critical.filter((r) => r.data_type !== "timestamp with time zone");
  check("now()-compared columns are timestamptz", critical.length === 6 && wrong.length === 0,
    `${critical.length}/6 found, ${wrong.length} wrong` +
      (wrong.length ? `: ${wrong.map((r) => `${r.table_name}.${r.column_name}`).join(", ")}` : ""));

  // 14. the behavioural regression, not just the catalog shape. A hold created a moment ago
  //     with the standard TTL must not satisfy the reap predicate from src/lib/inventory.ts.
  //     This is the exact assertion that failed on an Asia/Calcutta cluster.
  const freshHold = await prisma.hold.create({
    data: { eventId: event.id, expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  const reapable = await prisma.$queryRaw`
    SELECT c."id" FROM "Hold" c
    WHERE c."status" = 'ACTIVE'::"HoldStatus" AND c."expiresAt" < now() AND c."id" = ${freshHold.id}`;
  check("a freshly created hold does not read as expired", reapable.length === 0,
    reapable.length === 0
      ? "reap predicate correctly skips it"
      : "REAPED ON CREATION — timestamptz regression; checkout is broken on this cluster");

  // 15. the sale-window half of takeHold's conditional UPDATE, in both directions.
  const soon = new Date(Date.now() + 2 * 60 * 60_000);
  const past = new Date(Date.now() - 2 * 60 * 60_000);
  const notOpen = await prisma.ticketType.create({
    data: { eventId: event.id, name: "not-open", quantityTotal: 5, salesStartAt: soon },
  });
  const onSale = await prisma.ticketType.create({
    data: { eventId: event.id, name: "on-sale", quantityTotal: 5, salesStartAt: past, salesEndAt: soon },
  });
  const windows = await prisma.$queryRaw`
    SELECT t."id",
           (t."salesStartAt" IS NULL OR t."salesStartAt" <= now())
       AND (t."salesEndAt"   IS NULL OR t."salesEndAt"   >  now()) AS open
    FROM "TicketType" t WHERE t."id" IN (${notOpen.id}, ${onSale.id})`;
  const openById = Object.fromEntries(windows.map((r) => [r.id, r.open]));
  check("a tier that opens in 2h reads as closed", openById[notOpen.id] === false,
    `window_open=${openById[notOpen.id]} (true would sell before the on-sale time)`);
  check("a tier closing in 2h reads as open", openById[onSale.id] === true,
    `window_open=${openById[onSale.id]} (false would refuse every buyer with SOLD_OUT)`);

  // 16. tenant isolation is structural
  await prisma.organization.delete({ where: { id: org.id } });
  const orphanEvents = await prisma.event.count({ where: { orgId: org.id } });
  const orphanTiers = await prisma.ticketType.count({ where: { eventId: event.id } });
  check("deleting an org cascades events and tiers", orphanEvents === 0 && orphanTiers === 0,
    `events left: ${orphanEvents}, tiers left: ${orphanTiers}`);
  const orphanOrders = await prisma.order.count({ where: { orgId: org.id } });
  const orphanRefunds = await prisma.refund.count({ where: { orgId: org.id } });
  check("deleting an org cascades orders and refunds", orphanOrders === 0 && orphanRefunds === 0,
    `orders left: ${orphanOrders}, refunds left: ${orphanRefunds}`);
} finally {
  // startsWith, not equals: the UTR org-scoping check creates a second organization at
  // `${tag}-b`, and an exact-match cleanup would leave it behind on every run.
  await prisma.organization.deleteMany({ where: { slug: { startsWith: tag } } });
  await prisma.$disconnect();
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
