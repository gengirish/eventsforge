// Proves the database-level invariants actually hold against a real database, rather than
// trusting that application code is the only writer:
//
//   - TicketType_quantity_check  (migration 0001) rejects an oversell        — phase 3 gate 2
//   - Order_refunded_check       (migration 0002) rejects an over-refund     — R0 gate
//   - Refund.requestKey          (migration 0002) rejects a duplicate request key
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

  // 11. the indexes the crons actually query on. Adding an index is cheap; discovering a
  //     missing one from a sequential scan on a 500k-row table at 3am is not.
  const wanted = [
    ["Hold_status_expiresAt_idx", "cron/release-holds + inline reap"],
    ["Order_status_createdAt_idx", "cron/reconcile-orders"],
    ["Refund_status_createdAt_idx", "cron/drain-refunds"],
    ["Refund_requestKey_key", "refund idempotency"],
  ];
  const rows = await prisma.$queryRaw`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`;
  const have = new Set(rows.map((r) => r.indexname));
  for (const [name, why] of wanted) {
    check(`index ${name} exists`, have.has(name), why);
  }

  // 12. tenant isolation is structural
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
  await prisma.organization.deleteMany({ where: { slug: tag } });
  await prisma.$disconnect();
}

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
