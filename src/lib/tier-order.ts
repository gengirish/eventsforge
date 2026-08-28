import type { Prisma } from "@prisma/client";

/**
 * The one order ticket types are listed in, everywhere.
 *
 * Group first, then position within the group, then a stable tiebreaker. Five call sites read
 * `TicketType` for display — the public event page, the checkout data loader, the dashboard event
 * page, `GET`/`PATCH /api/events/[id]`, and the availability read in `src/lib/inventory.ts` — and
 * until tier groups shipped they all agreed by accident, because `sortOrder` was the only key
 * that existed.
 *
 * They stopped agreeing the moment a group did. `sortOrder` numbers a tier **within its group**,
 * so on a real 19-tier event every group's first tier sorts together, then every group's second,
 * and the organizer's own list interleaves into a jumble while the public page reads correctly.
 * That is what this constant exists to prevent, and it was found by looking at the screen rather
 * than by any test — none of them assert an order across groups.
 *
 * `createdAt` is deliberately not the tiebreaker: two tiers created in the same `createMany` share
 * a timestamp to the millisecond, which is exactly what a nineteen-row import does. `id` is
 * unique, so the order is total and two loads of unchanged data cannot disagree.
 */
export const TIER_ORDER_BY = [
  { groupSortOrder: "asc" },
  { groupName: "asc" },
  { sortOrder: "asc" },
  { id: "asc" },
] as const satisfies Prisma.TicketTypeOrderByWithRelationInput[];
