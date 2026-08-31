/**
 * Remove test fixtures from a shared database.
 *
 * CLAUDE.md has documented this script since phase 0 — "After running Playwright against a
 * shared DB, purge test rows" — and it did not exist. The cost of that showed up as 33 of the
 * 34 organizations in the *production* database being fixtures, and a dozen "Checkout fixture
 * checkout-test-…" events listed publicly on the live landing page.
 *
 *   node --env-file=.env.local scripts/purge-e2e-records.mjs             # dry run (default)
 *   node --env-file=.env.local scripts/purge-e2e-records.mjs --execute   # actually delete
 *   node --env-file=.env.local scripts/purge-e2e-records.mjs --prefix foo --execute
 *
 * Dry-run by default, per the convention every script here follows: this deletes paid orders
 * and issued tickets, and the failure mode of getting the pattern wrong is unrecoverable.
 *
 * ── Why deleting the organization is the whole job ────────────────────────────
 *
 * `Organization → Admin/Event/Order/Ticket/…` is `ON DELETE CASCADE` at the Postgres level,
 * and `Event → TicketType → HoldItem` continues it, so removing the org removes the tier rows
 * whose counters those holds backed. Nothing is left to reconcile.
 *
 * Deleting *orders* alone would not be equivalent and is deliberately not offered:
 * `Hold.orderId` is `ON DELETE SET NULL`, so the hold survives its order as an orphan, stays
 * CONSUMED, and keeps `quantitySold` propped up on a tier that no longer has a matching order.
 * That is how a "cleanup" silently leaves an event permanently oversold.
 *
 * The invariant check at the end proves the surviving rows are still consistent:
 *
 *     quantityHeld === Σ HoldItem.quantity where Hold.status = ACTIVE
 *     quantitySold === Σ HoldItem.quantity where Hold.status = CONSUMED
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/**
 * Every tag the suites and scripts stamp onto an organization slug. Each one is a literal
 * prefix, never a substring match — `pub-` must not sweep up a real organizer called
 * "pub-crawl-collective".
 */
const DEFAULT_PREFIXES = [
  "checkout-test-", // scripts/verify-* and the phase 5 load harness
  "checkout-", // tests/e2e/checkout.spec.ts
  "ui-checkout-", // tests/e2e/checkout-ui.spec.ts
  "ui1-", // tests/e2e/dashboard.spec.ts
  "pub-", // tests/e2e/public-pages.spec.ts
  "guard-a-", // tests/e2e/api-guards.spec.ts
  "guard-b-",
  "wallet-", // tests/e2e/ticket-wallet.spec.ts
  "notif-", // tests/unit/notifications.test.ts
  "inv-test-", // tests/unit/inventory.test.ts
  "checkverify-", // scripts/verify-constraints.mjs
];

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const custom = args.flatMap((a, i) => (a === "--prefix" ? [args[i + 1]] : [])).filter(Boolean);
const prefixes = custom.length > 0 ? custom : DEFAULT_PREFIXES;

function heading(text) {
  console.log(`\n${text}\n${"─".repeat(text.length)}`);
}

try {
  heading(execute ? "PURGE (executing)" : "PURGE (dry run — pass --execute to delete)");
  console.log("Matching organization slugs starting with:");
  for (const p of prefixes) console.log(`  ${p}`);

  const orgs = await prisma.organization.findMany({
    where: { OR: prefixes.map((p) => ({ slug: { startsWith: p } })) },
    select: {
      id: true,
      slug: true,
      name: true,
      _count: { select: { events: true, orders: true, tickets: true, admins: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  const totals = orgs.reduce(
    (acc, o) => ({
      events: acc.events + o._count.events,
      orders: acc.orders + o._count.orders,
      tickets: acc.tickets + o._count.tickets,
      admins: acc.admins + o._count.admins,
    }),
    { events: 0, orders: 0, tickets: 0, admins: 0 }
  );

  heading(`Matched ${orgs.length} organization(s)`);
  for (const o of orgs) {
    console.log(
      `  ${o.slug.padEnd(48)} events=${o._count.events} orders=${o._count.orders} tickets=${o._count.tickets}`
    );
  }

  // What survives. Printed every run, because the number that matters when deleting from a
  // production database is the one you are keeping.
  const survivors = await prisma.organization.findMany({
    where: { NOT: { OR: prefixes.map((p) => ({ slug: { startsWith: p } })) } },
    select: { slug: true, name: true, _count: { select: { events: true, orders: true } } },
  });
  heading(`Keeping ${survivors.length} organization(s)`);
  for (const s of survivors) {
    console.log(`  ${s.slug.padEnd(48)} events=${s._count.events} orders=${s._count.orders}  "${s.name}"`);
  }

  // Webhook deliveries recorded against fixture events. Not reachable by cascade — WebhookEvent
  // has no FK, by design, so that a delivery for an unknown order is still recorded.
  const hookIds = await prisma.webhookEvent.findMany({
    where: { OR: prefixes.map((p) => ({ eventId: { startsWith: p } })) },
    select: { id: true },
  });

  heading("Would delete");
  console.log(`  organizations : ${orgs.length}`);
  console.log(`  events        : ${totals.events}`);
  console.log(`  orders        : ${totals.orders}`);
  console.log(`  tickets       : ${totals.tickets}`);
  console.log(`  admins        : ${totals.admins}`);
  console.log(`  webhookEvents : ${hookIds.length}`);
  console.log("  (+ tiers, holds, hold items, answers and notification logs, by cascade)");

  if (!execute) {
    console.log("\nDry run. Nothing was deleted. Re-run with --execute to apply.");
  } else if (orgs.length === 0 && hookIds.length === 0) {
    console.log("\nNothing to delete.");
  } else {
    const removedOrgs = await prisma.organization.deleteMany({
      where: { id: { in: orgs.map((o) => o.id) } },
    });
    const removedHooks = await prisma.webhookEvent.deleteMany({
      where: { id: { in: hookIds.map((h) => h.id) } },
    });
    console.log(
      `\nDeleted ${removedOrgs.count} organization(s) and ${removedHooks.count} webhook event(s).`
    );
  }

  // ── The invariant, checked against whatever remains ────────────────────────
  heading("Inventory invariant on surviving tiers");
  const tiers = await prisma.ticketType.findMany({
    select: { id: true, name: true, quantityHeld: true, quantitySold: true, event: { select: { slug: true } } },
  });

  let drift = 0;
  for (const tier of tiers) {
    /*
     * `quantityHeld` is checked against ACTIVE hold items, which is a true mirror: a hold either
     * owns its seats or it does not.
     *
     * **`quantitySold` is NOT the sum of CONSUMED hold items, and comparing it to that was a bug
     * this script shipped with.** A refund decrements `quantitySold` (gated on the ticket's own
     * status transition, so exactly once — see src/lib/inventory.ts), while the CONSUMED hold is
     * deliberately never released, because it is the historical record of a conversion. So every
     * legitimately refunded seat made the two figures differ by one, and the script reported
     * `DRIFT … investigate before selling` on healthy tiers — for ever, since a CONSUMED hold
     * never goes away.
     *
     * That is the dangerous direction for a false positive. The obvious "correction" it invites
     * is raising `quantitySold` to match the hold ledger, which would manufacture a real oversell
     * on a tier that was correct. It fired on all three tiers carrying a refund in production on
     * 2026-08-31, including the two live-test refunds from 2026-08-18.
     *
     * `quantitySold` means "seats sold and not returned", so the mirror is the count of tickets
     * still ISSUED. REFUNDED and VOIDED tickets have had their seats given back.
     */
    const [held, issued, consumedItems] = await Promise.all([
      prisma.holdItem.aggregate({
        _sum: { quantity: true },
        where: { ticketTypeId: tier.id, hold: { status: "ACTIVE" } },
      }),
      prisma.ticket.count({ where: { ticketTypeId: tier.id, status: "ISSUED" } }),
      prisma.holdItem.aggregate({
        _sum: { quantity: true },
        where: { ticketTypeId: tier.id, hold: { status: "CONSUMED" } },
      }),
    ]);
    const ledgerHeld = held._sum.quantity ?? 0;
    const ledgerSold = issued;

    if (ledgerHeld !== tier.quantityHeld || ledgerSold !== tier.quantitySold) {
      drift++;
      const returned = (consumedItems._sum.quantity ?? 0) - issued;
      console.log(
        `  DRIFT ${tier.event.slug}/${tier.name}: counters held=${tier.quantityHeld} sold=${tier.quantitySold}` +
          ` vs ledger held=${ledgerHeld} sold=${ledgerSold}` +
          (returned > 0 ? `  (${returned} seat(s) returned by refund — already excluded)` : "")
      );
    }
  }

  console.log(
    drift === 0
      ? `  ${tiers.length} tier(s) checked, all consistent.`
      : `  ${drift} tier(s) drifted — investigate before selling.`
  );

  process.exitCode = drift === 0 ? 0 : 1;
} finally {
  await prisma.$disconnect();
}
