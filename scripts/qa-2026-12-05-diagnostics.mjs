/**
 * QA fix pack 2026-12-05 — read-only diagnostics for D1, D2 and D9.
 *
 *   node --env-file=.env.local scripts/qa-2026-12-05-diagnostics.mjs
 *
 * **This script never writes, and has no --execute.** Every query runs inside one transaction
 * opened `READ ONLY`, so Postgres itself refuses any write that a later edit might add by
 * mistake (`ERROR: cannot execute UPDATE in a read-only transaction`). It is safe to point at
 * production, which is what it is for: the QA findings were observed there.
 *
 * What each section answers:
 *
 *   D2a  Orders whose stored subtotal disagrees with their own line items. Expected: none.
 *        computeOrderMoney() derives the subtotal from the lines in one pure function, so any
 *        row here is a real defect, not a display issue.
 *   D2b  Order lines whose snapshotted unit price differs from the tier's CURRENT price, with
 *        the ratio. The working hypothesis for EF-PDSCR6 (₹2,000.00 on a now-₹2.00 tier) is
 *        that the tier was re-priced after the order was placed — `PATCH .../tiers` allows it,
 *        and `OrderItem.unitPricePaise` is a snapshot by design. A ratio of exactly 1000 with
 *        the tier's updatedAt after the order's createdAt confirms it; a ratio of 100 would
 *        instead point at a rupee/paise mix-up and needs a code fix.
 *   D2c  EF-PDSCR6 in full: lines, current tier price, tier updatedAt, its hold.
 *   D2d  Expired holds still ACTIVE (still counted in quantityHeld), by event. These are what
 *        "1 held" 45 days later is made of. The fix releases them when the organizer opens the
 *        event page; this lists what exists before that ever runs.
 *   D1   Tiers of CANCELLED events, archived or not, with what they sold — tests the hypothesis
 *        that "0 / 0 seats sold" on "Test Event" is archived tiers dropping out of the list.
 *   D9   The settled order EF-2DNQ9S (batch ST-4C2UH8): the platform fee decomposed into its
 *        bps part and the flat per-ticket remainder. The flat component has no column, so it
 *        is inferred as fee − round(net × bps / 10000); it must divide evenly by the paid
 *        ticket count for the fee to be formula-consistent.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

function heading(text) {
  console.log(`\n${text}\n${"─".repeat(text.length)}`);
}

function table(rows) {
  if (rows.length === 0) console.log("  (none)");
  else console.table(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]))));
}

async function main() {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");

      heading("D2a · stored subtotal ≠ sum of the order's own lines");
      table(
        await tx.$queryRaw`
          SELECT o.reference, o.status, o."paymentModeSnapshot" AS rail,
                 o."subtotalPaise" AS stored_subtotal,
                 SUM(oi."unitPricePaise" * oi.quantity)::int AS lines_subtotal,
                 o."totalPaise" AS total, o."createdAt"
          FROM "Order" o JOIN "OrderItem" oi ON oi."orderId" = o.id
          GROUP BY o.id
          HAVING o."subtotalPaise" <> SUM(oi."unitPricePaise" * oi.quantity)
          ORDER BY o."createdAt" DESC
          LIMIT 200`
      );

      heading("D2b · order line price ≠ tier's current price (ratio = snapshot / current)");
      table(
        await tx.$queryRaw`
          SELECT o.reference, o.status, oi."tierNameSnapshot" AS tier,
                 oi."unitPricePaise" AS snapshot_paise, tt."pricePaise" AS current_paise,
                 CASE WHEN tt."pricePaise" > 0
                      THEN round(oi."unitPricePaise"::numeric / tt."pricePaise", 2) END AS ratio,
                 o."createdAt" AS order_created, tt."updatedAt" AS tier_updated,
                 tt."updatedAt" > o."createdAt" AS tier_edited_after_order
          FROM "OrderItem" oi
          JOIN "Order" o ON o.id = oi."orderId"
          JOIN "TicketType" tt ON tt.id = oi."ticketTypeId"
          WHERE oi."unitPricePaise" <> tt."pricePaise"
          ORDER BY (oi."unitPricePaise"::numeric / NULLIF(tt."pricePaise", 0)) DESC NULLS LAST,
                   o."createdAt" DESC
          LIMIT 200`
      );

      heading("D2c · EF-PDSCR6 in full");
      table(
        await tx.$queryRaw`
          SELECT o.reference, o.status, o."paymentModeSnapshot" AS rail,
                 o."subtotalPaise", o."totalPaise", o."paymentClaimedAt", o."createdAt",
                 oi.quantity, oi."unitPricePaise", oi."tierNameSnapshot",
                 tt."pricePaise" AS tier_price_now, tt."updatedAt" AS tier_updated,
                 tt."quantityHeld", tt."quantitySold",
                 h.status AS hold_status, h."expiresAt" AS hold_expires, h."releasedAt"
          FROM "Order" o
          JOIN "OrderItem" oi ON oi."orderId" = o.id
          JOIN "TicketType" tt ON tt.id = oi."ticketTypeId"
          LEFT JOIN "Hold" h ON h."orderId" = o.id
          WHERE o.reference = 'EF-PDSCR6'`
      );

      heading("D2d · ACTIVE holds already past expiry (still counted as held), by event");
      table(
        await tx.$queryRaw`
          SELECT e.slug, e.status, e."endsAt" < now() AS event_ended,
                 COUNT(DISTINCT h.id)::int AS stale_holds,
                 COALESCE(SUM(hi.quantity), 0)::int AS seats_held,
                 MIN(h."expiresAt") AS oldest_expiry
          FROM "Hold" h
          JOIN "Event" e ON e.id = h."eventId"
          LEFT JOIN "HoldItem" hi ON hi."holdId" = h.id
          WHERE h.status = 'ACTIVE' AND h."expiresAt" < now()
          GROUP BY e.id
          ORDER BY oldest_expiry`
      );

      heading("D1 · tiers of CANCELLED events (archived tiers drop out of the list's seat count)");
      table(
        await tx.$queryRaw`
          SELECT e.slug, e.title, tt.name AS tier, tt."archivedAt" IS NOT NULL AS archived,
                 tt."quantitySold", tt."quantityTotal",
                 (SELECT COUNT(*)::int FROM "Ticket" t
                   WHERE t."ticketTypeId" = tt.id AND t.status = 'ISSUED') AS issued_tickets
          FROM "Event" e JOIN "TicketType" tt ON tt."eventId" = e.id
          WHERE e.status = 'CANCELLED'
          ORDER BY e.slug, tt."sortOrder"`
      );

      heading("D9 · EF-2DNQ9S platform fee, decomposed");
      table(
        await tx.$queryRaw`
          WITH o AS (
            SELECT o.*,
                   (o."subtotalPaise" - o."discountPaise") AS net,
                   (SELECT COALESCE(SUM(quantity), 0)::int FROM "OrderItem"
                     WHERE "orderId" = o.id AND "unitPricePaise" > 0) AS paid_tickets
            FROM "Order" o WHERE o.reference = 'EF-2DNQ9S'
          )
          SELECT reference, "subtotalPaise", "discountPaise", "platformFeePaise",
                 "platformFeeBpsSnapshot" AS bps, "feeBearerSnapshot" AS bearer,
                 "totalPaise", paid_tickets,
                 round(net * "platformFeeBpsSnapshot" / 10000.0)::int AS bps_part,
                 ("platformFeePaise" - round(net * "platformFeeBpsSnapshot" / 10000.0))::int
                   AS inferred_flat_total,
                 CASE WHEN paid_tickets > 0
                      THEN ("platformFeePaise" - round(net * "platformFeeBpsSnapshot" / 10000.0))
                           / paid_tickets END AS inferred_flat_per_ticket
          FROM o`
      );
    },
    { timeout: 60_000 }
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
