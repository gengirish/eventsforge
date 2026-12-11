import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * "Bookings by source" — the numbers behind the card on an event's page. See
 * PLAN-ORDER-ATTRIBUTION.md.
 *
 * Why it lives here and not in the page: the card is one question ("which link brought how much
 * money?") and it must reconcile with the event's own order and ticket numbers, so the
 * definition of "a booking" is stated once, in SQL, where a reader can compare it to
 * `GET /api/orders/stats`.
 *
 * **A booking is a `PAID` or `PARTIALLY_REFUNDED` order.** A fully refunded order took money
 * and gave it back; a pending one took none. Counting either would make the card disagree with
 * the paid-order count beside it. `collectedPaise` is `totalPaise - refundedPaise`, so a partial
 * refund shrinks the source that earned it rather than hiding in a total.
 *
 * **Case is kept in storage and ignored in grouping** (plan D7): `Instagram` and `instagram`
 * are one row. The row shows the spelling most orders used (ties broken alphabetically, so two
 * loads of unchanged data print the same word).
 *
 * **Untagged means no `utmSource` AND no `utmContent`.** An order carrying only a referrer host
 * or a medium/campaign has nothing this card can name, so it joins the untagged group rather
 * than inventing a row with a null source and a stray image code. The card's total is therefore
 * the sum of its rows by construction.
 *
 * Tickets are counted in a per-order subquery, never by joining tickets into the grouped
 * query: a join would repeat each order's `totalPaise` once per ticket and overstate money.
 */

export type SourceBreakdownRow = {
  /** Display spelling: the most common original casing in the group; `null` = untagged. */
  source: string | null;
  /** Likewise for `utmContent` (the image code). */
  content: string | null;
  orders: number;
  /** `ISSUED` tickets on those orders. */
  tickets: number;
  /** `sum(totalPaise - refundedPaise)`. */
  collectedPaise: number;
};

export type SourceBreakdown = {
  /** Tagged groups, orders desc then source/content asc; the untagged group last. */
  rows: SourceBreakdownRow[];
  totals: { orders: number; tickets: number; collectedPaise: number };
};

type RawGroup = {
  source: string | null;
  content: string | null;
  orders: bigint;
  tickets: bigint;
  collected: bigint;
};

const keyOf = (source: string | null, content: string | null): string =>
  `${source?.toLowerCase() ?? ""}\u0000${content?.toLowerCase() ?? ""}`;

export async function loadSourceBreakdown(orgId: string, eventId: string): Promise<SourceBreakdown> {
  // Grouped on the stored spelling so the display casing can be chosen below; the
  // case-insensitive merge happens in `merge`, not in SQL, so there is one rule for "same".
  const groups = await prisma.$queryRaw<RawGroup[]>(Prisma.sql`
    SELECT o."utmSource" AS source,
           o."utmContent" AS content,
           count(*) AS orders,
           coalesce(sum(t.n), 0) AS tickets,
           coalesce(sum(o."totalPaise" - o."refundedPaise"), 0) AS collected
    FROM "Order" o
    LEFT JOIN LATERAL (
      SELECT count(*) AS n FROM "Ticket" tk
      WHERE tk."orderId" = o.id AND tk."status" = 'ISSUED'
    ) t ON true
    WHERE o."orgId" = ${orgId}
      AND o."eventId" = ${eventId}
      AND o."status" IN ('PAID', 'PARTIALLY_REFUNDED')
    GROUP BY o."utmSource", o."utmContent"
  `);

  type Acc = { spellings: { source: string | null; content: string | null; orders: number }[] } & Omit<
    SourceBreakdownRow,
    "source" | "content"
  >;
  const merged = new Map<string, Acc>();
  for (const g of groups) {
    const tagged = g.source !== null || g.content !== null;
    const source = tagged ? g.source : null;
    const content = tagged ? g.content : null;
    const key = keyOf(source, content);
    const acc = merged.get(key) ?? { spellings: [], orders: 0, tickets: 0, collectedPaise: 0 };
    acc.spellings.push({ source, content, orders: Number(g.orders) });
    acc.orders += Number(g.orders);
    acc.tickets += Number(g.tickets);
    acc.collectedPaise += Number(g.collected);
    merged.set(key, acc);
  }

  const all: SourceBreakdownRow[] = [...merged.values()].map((acc) => {
    const best = [...acc.spellings].sort(
      (a, b) =>
        b.orders - a.orders ||
        (a.source ?? "").localeCompare(b.source ?? "") ||
        (a.content ?? "").localeCompare(b.content ?? "")
    )[0]!;
    return {
      source: best.source,
      content: best.content,
      orders: acc.orders,
      tickets: acc.tickets,
      collectedPaise: acc.collectedPaise,
    };
  });

  const isUntagged = (r: SourceBreakdownRow) => r.source === null && r.content === null;
  const rows = [
    ...all
      .filter((r) => !isUntagged(r))
      .sort(
        (a, b) =>
          b.orders - a.orders ||
          (a.source ?? "").toLowerCase().localeCompare((b.source ?? "").toLowerCase()) ||
          (a.content ?? "").toLowerCase().localeCompare((b.content ?? "").toLowerCase())
      ),
    ...all.filter(isUntagged),
  ];

  const totals = rows.reduce(
    (t, r) => ({
      orders: t.orders + r.orders,
      tickets: t.tickets + r.tickets,
      collectedPaise: t.collectedPaise + r.collectedPaise,
    }),
    { orders: 0, tickets: 0, collectedPaise: 0 }
  );
  return { rows, totals };
}
