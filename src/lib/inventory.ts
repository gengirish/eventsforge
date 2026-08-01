import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { HOLD_TTL_MINUTES } from "@/lib/constants";

/**
 * Inventory. The only module in this codebase that writes `TicketType.quantityHeld` or
 * `TicketType.quantitySold`.
 *
 * BLUEPRINT.md §4.1, CLAUDE.md "Inventory — read this before touching TicketType".
 *
 * ── The concurrency story, in full ────────────────────────────────────────────
 *
 * There are exactly three primitives here, and all three are **one SQL statement**. Postgres
 * serializes concurrent writers on the row, and in READ COMMITTED it re-evaluates the `WHERE`
 * clause against the *updated* row version once the blocking transaction commits
 * (EvalPlanQual). That single fact is the whole design:
 *
 *   1. **Take** — `SET "quantityHeld" = "quantityHeld" + q WHERE ... - "quantityHeld" >= q`.
 *      Two concurrent takers on the last seat: the loser's predicate is re-checked against the
 *      winner's committed row, fails, and affects 0 rows. Zero rows = sold out.
 *
 *   2. **Claim-then-move** — every *decrement* is gated on a one-shot state transition of the
 *      `Hold` row (`WHERE "status" = 'ACTIVE'`) inside the same statement as the decrement.
 *      Two concurrent reapers, or a reaper racing a release, or a release racing a consume:
 *      exactly one flips the hold out of `ACTIVE` and therefore exactly one decrements.
 *      A double decrement would understate `quantityHeld` and silently oversell — this is the
 *      guard BLUEPRINT.md §4.1 calls out as "worse than the bug it fixes".
 *
 *   3. **Convert** — hold → sold is `held -= q, sold += q` in one `UPDATE`, so `held + sold` is
 *      invariant across it and the CHECK constraint cannot be transiently violated.
 *
 * There are no advisory locks, no `SERIALIZABLE` retry loop, no read-then-write on a counter,
 * and no application-level mutex. A mutex dies with the serverless instance; a read-then-write
 * races. Do not add one.
 *
 * The `TicketType_quantity_check` CHECK constraint (migration 0001) backs all of it. If a bug
 * ever gets past these statements the write fails loudly instead of quietly issuing a ticket
 * for a seat that does not exist.
 *
 * ── Release-on-read ───────────────────────────────────────────────────────────
 *
 * Sub-daily Vercel crons need a Pro plan, so correctness must not depend on
 * `/api/cron/release-holds` firing. `reapExpiredHolds()` runs inline at the start of every
 * availability read and every hold attempt. The cron is a backstop.
 *
 * ── Why raw SQL ───────────────────────────────────────────────────────────────
 *
 * Prisma's fluent API cannot express "update conditional on a predicate over the row's own
 * columns" — `update({ where })` accepts only unique fields, and `updateMany` cannot return the
 * affected ids. Every statement below is a single parameterized statement; nothing is
 * interpolated by hand.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A caller-supplied transaction. Phase 5's `markOrderPaid()` mints tickets, flips
 * `Order.status` and consumes the hold in **one** transaction, so `consumeHold` has to be able
 * to run on the caller's client rather than opening its own.
 */
export type InventoryTx = Prisma.TransactionClient;

export type HoldRequestItem = {
  ticketTypeId: string;
  /** Positive integer. Duplicated tier ids in one request are summed, not rejected. */
  quantity: number;
};

export type TakeHoldInput = {
  eventId: string;
  items: HoldRequestItem[];
  /** Defaults to `HOLD_TTL_MINUTES`. Only tests and admin tooling should override it. */
  ttlMinutes?: number;
  /** Usually attached later, when the order row exists. `Hold.orderId` is unique. */
  orderId?: string | null;
};

export type HoldFailureReason =
  | "EMPTY_REQUEST"
  | "INVALID_QUANTITY"
  | "EVENT_NOT_FOUND"
  | "EVENT_NOT_PUBLISHED"
  | "EVENT_ENDED"
  | "TIER_NOT_FOUND"
  | "TIER_ARCHIVED"
  | "SALES_NOT_STARTED"
  | "SALES_ENDED"
  | "BELOW_MIN_PER_ORDER"
  | "ABOVE_MAX_PER_ORDER"
  | "SOLD_OUT";

export type HoldItemRecord = { ticketTypeId: string; quantity: number };

export type HoldRecord = {
  id: string;
  eventId: string;
  expiresAt: Date;
  items: HoldItemRecord[];
};

export type TakeHoldResult =
  | { ok: true; hold: HoldRecord }
  | {
      ok: false;
      reason: HoldFailureReason;
      message: string;
      /** The tier that caused it, when a single tier is responsible. */
      ticketTypeId?: string;
      /** Fresh availability for the requested tiers, so a 409 can tell the buyer what is left. */
      availability: TierAvailability[];
    };

export type ReleaseHoldResult = {
  /** True when *this* call performed the release. False = already released/consumed/expired. */
  released: boolean;
  /** Absent hold ids are a no-op, same as an already-released one. */
  found: boolean;
  status: "ACTIVE" | "CONSUMED" | "RELEASED" | "EXPIRED" | "MISSING";
  seatsReturned: number;
};

export type ConsumeFailureReason =
  | "HOLD_NOT_FOUND"
  | "HOLD_EXPIRED"
  | "HOLD_RELEASED";

export type ConsumeHoldResult =
  | {
      ok: true;
      /** False when this call did the conversion; true when it had already happened. */
      alreadyConsumed: boolean;
      items: HoldItemRecord[];
    }
  | { ok: false; reason: ConsumeFailureReason; message: string };

export type ReapScope = {
  /** Restrict the reap to these events. Omit for a global sweep (the cron). */
  eventIds?: string[];
  /** Safety valve on the cron's batch size. */
  limit?: number;
};

export type ReapResult = {
  /** Holds moved ACTIVE → EXPIRED by *this* call. */
  holdsReleased: number;
  /** Distinct tiers whose `quantityHeld` was decremented. */
  tiersTouched: number;
};

export type TierAvailability = {
  ticketTypeId: string;
  eventId: string;
  name: string;
  pricePaise: number;
  quantityTotal: number;
  quantityHeld: number;
  quantitySold: number;
  /** `total - held - sold`, floored at 0 — the same definition as `toTierDto`. */
  quantityAvailable: number;
  minPerOrder: number;
  maxPerOrder: number;
  salesStartAt: Date | null;
  salesEndAt: Date | null;
  archivedAt: Date | null;
  /** Whether a hold could be taken on this tier right now. */
  onSale: boolean;
};

export type AvailabilityResult = {
  eventId: string;
  eventStatus: string;
  tiers: TierAvailability[];
  reaped: ReapResult;
};

// ─────────────────────────────────────────────────────────────────────────────
// Tunables
// ─────────────────────────────────────────────────────────────────────────────

/** Cap on one reap sweep. Bounds the statement's lock footprint under a backlog. */
export const REAP_BATCH_LIMIT = 500;

/**
 * `takeHold` opens an interactive transaction. Prisma's defaults (2s wait for a pooled
 * connection, 5s statement budget) are tuned for a quiet app, not for the first minute of a
 * sale when hundreds of buyers contend on one row. The row lock itself is held for a single
 * round trip, so a generous budget costs nothing when uncontended and prevents a spurious
 * "sold out" when it is.
 */
const HOLD_TX_OPTIONS = { maxWait: 15_000, timeout: 20_000 } as const;

/** Thrown inside the `takeHold` transaction to force a rollback. Never escapes this module. */
class HoldRollback extends Error {
  constructor(
    readonly reason: HoldFailureReason,
    readonly ticketTypeId: string
  ) {
    super(reason);
    this.name = "HoldRollback";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The claim-then-decrement statement
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The heart of every seat *return* (reap and release both).
 *
 * One statement, therefore one implicit transaction, therefore atomic:
 *
 *   claimed     — flips ACTIVE → `nextStatus` for the candidate holds. The `status = 'ACTIVE'`
 *                 predicate is repeated in the outer WHERE on purpose: the candidate subquery
 *                 ran against this transaction's snapshot and may name a hold another
 *                 transaction has since flipped. Postgres re-checks the outer predicate against
 *                 the freshly committed row version before updating, so that hold is skipped
 *                 and only *one* caller ever sees it in RETURNING. This is the guard that makes
 *                 concurrent release-on-read safe.
 *   totals      — sums the claimed holds' items per tier. `HoldItem` rows are never mutated
 *                 after creation, so this sum is stable.
 *   decremented — returns the seats.
 *
 * Because `claimed` and `decremented` are in the same statement, there is no interleaving in
 * which a hold is marked released but its seats are not returned, or the reverse.
 *
 * The decrement is unguarded on purpose: `quantityHeld - qty < 0` means an invariant is already
 * broken, and `TicketType_quantity_check` aborting the statement is the correct outcome. A
 * `WHERE quantityHeld >= qty` guard would turn a detectable corruption into a silent one.
 *
 * Tiers are scanned by primary key (`t."id" IN (...)`), so two concurrent sweeps touching the
 * same tiers take row locks in the same order and cannot deadlock against each other.
 */
function claimAndReleaseSql(
  candidates: Prisma.Sql,
  nextStatus: "EXPIRED" | "RELEASED"
): Prisma.Sql {
  // `Prisma.raw` over a two-member literal union, not over anything a caller can supply — a
  // bound parameter would arrive as `text` and Postgres refuses `text` where `"HoldStatus"` is
  // expected.
  const status = Prisma.raw(nextStatus === "EXPIRED" ? `'EXPIRED'` : `'RELEASED'`);
  return Prisma.sql`
    WITH claimed AS (
      UPDATE "Hold" h
      SET "status" = ${status}::"HoldStatus", "releasedAt" = now()
      WHERE h."id" IN (${candidates})
        AND h."status" = 'ACTIVE'::"HoldStatus"
      RETURNING h."id"
    ),
    totals AS (
      SELECT hi."ticketTypeId" AS tid, SUM(hi."quantity")::int AS qty
      FROM "HoldItem" hi
      JOIN claimed c ON c."id" = hi."holdId"
      GROUP BY hi."ticketTypeId"
    ),
    decremented AS (
      UPDATE "TicketType" t
      SET "quantityHeld" = t."quantityHeld" - (SELECT qty FROM totals WHERE totals.tid = t."id"),
          "updatedAt" = now()
      WHERE t."id" IN (SELECT tid FROM totals)
      RETURNING t."id"
    )
    SELECT
      (SELECT count(*) FROM claimed)::int      AS holds,
      (SELECT count(*) FROM decremented)::int  AS tiers,
      COALESCE((SELECT SUM(qty) FROM totals), 0)::int AS seats
  `;
}

type ClaimRow = { holds: number; tiers: number; seats: number };

/**
 * Runs a claim-and-release statement, retrying **once** on a Postgres deadlock (40P01).
 *
 * This is not a `SERIALIZABLE` retry loop and not a lock. The statement is atomic, so a
 * deadlock leaves nothing half-applied — the holds simply stay `ACTIVE` for the next sweep.
 * The single retry exists so an inline reap does not surface a transient error to a buyer who
 * only asked what was still available. Any other error propagates; nothing is swallowed.
 */
async function runClaim(sql: Prisma.Sql): Promise<ClaimRow> {
  try {
    const [row] = await prisma.$queryRaw<ClaimRow[]>(sql);
    return row ?? { holds: 0, tiers: 0, seats: 0 };
  } catch (err) {
    if (!isDeadlock(err)) throw err;
    const [row] = await prisma.$queryRaw<ClaimRow[]>(sql);
    return row ?? { holds: 0, tiers: 0, seats: 0 };
  }
}

/** Postgres SQLSTATE 40P01. Prisma surfaces raw-query failures as P2010 with the code in meta. */
function isDeadlock(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/40P01|deadlock detected/i.test(err.message)) return true;
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2010" &&
    String((err.meta as { code?: string } | undefined)?.code ?? "") === "40P01"
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// reapExpiredHolds — release-on-read
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the seats of every hold whose TTL has passed.
 *
 * Called inline by `takeHold` and `getAvailability` (BLUEPRINT.md §4.1 "Release-on-read"), and
 * unscoped by `/api/cron/release-holds`. Idempotent and concurrency-safe by construction: two
 * callers reaping the same hold race on its `ACTIVE → EXPIRED` transition and exactly one wins,
 * so `quantityHeld` is decremented exactly once.
 *
 * `expiresAt < now()` uses the *database* clock, not the app's — several serverless instances
 * with skewed clocks must agree on whether a hold has expired.
 */
export async function reapExpiredHolds(scope: ReapScope = {}): Promise<ReapResult> {
  const limit = scope.limit ?? REAP_BATCH_LIMIT;

  // An explicitly empty event list means "nothing in scope" — not "sweep everything".
  if (scope.eventIds && scope.eventIds.length === 0) {
    return { holdsReleased: 0, tiersTouched: 0 };
  }

  const eventFilter =
    scope.eventIds && scope.eventIds.length > 0
      ? Prisma.sql`AND "eventId" IN (${Prisma.join(scope.eventIds)})`
      : Prisma.empty;

  const candidates = Prisma.sql`
    SELECT "id" FROM "Hold"
    WHERE "status" = 'ACTIVE'::"HoldStatus"
      AND "expiresAt" < now()
      ${eventFilter}
    ORDER BY "expiresAt" ASC
    LIMIT ${limit}
  `;

  const row = await runClaim(claimAndReleaseSql(candidates, "EXPIRED"));
  return { holdsReleased: row.holds, tiersTouched: row.tiers };
}

// ─────────────────────────────────────────────────────────────────────────────
// Availability
// ─────────────────────────────────────────────────────────────────────────────

function toTierAvailability(
  tier: {
    id: string;
    eventId: string;
    name: string;
    pricePaise: number;
    quantityTotal: number;
    quantityHeld: number;
    quantitySold: number;
    minPerOrder: number;
    maxPerOrder: number;
    salesStartAt: Date | null;
    salesEndAt: Date | null;
    archivedAt: Date | null;
  },
  now: Date,
  eventOpen: boolean
): TierAvailability {
  const quantityAvailable = Math.max(
    0,
    tier.quantityTotal - tier.quantityHeld - tier.quantitySold
  );
  return {
    ticketTypeId: tier.id,
    eventId: tier.eventId,
    name: tier.name,
    pricePaise: tier.pricePaise,
    quantityTotal: tier.quantityTotal,
    quantityHeld: tier.quantityHeld,
    quantitySold: tier.quantitySold,
    quantityAvailable,
    minPerOrder: tier.minPerOrder,
    maxPerOrder: tier.maxPerOrder,
    salesStartAt: tier.salesStartAt,
    salesEndAt: tier.salesEndAt,
    archivedAt: tier.archivedAt,
    onSale:
      eventOpen &&
      tier.archivedAt === null &&
      (tier.salesStartAt === null || tier.salesStartAt <= now) &&
      (tier.salesEndAt === null || tier.salesEndAt > now) &&
      quantityAvailable > 0,
  };
}

const TIER_FIELDS = {
  id: true,
  eventId: true,
  name: true,
  pricePaise: true,
  quantityTotal: true,
  quantityHeld: true,
  quantitySold: true,
  minPerOrder: true,
  maxPerOrder: true,
  salesStartAt: true,
  salesEndAt: true,
  archivedAt: true,
} satisfies Prisma.TicketTypeSelect;

/**
 * Authoritative availability for one event, **after** reaping its expired holds.
 *
 * This is the read every public surface should use. `src/components/public/data.ts` still
 * reads `TicketType` rows directly (phase 2, `ef-ui`'s file) and therefore reports availability
 * that can lag by up to one hold TTL — see ASSUMPTIONS in the phase 3 handoff.
 */
export async function getAvailability(
  scope: { eventId: string } | { ticketTypeId: string }
): Promise<AvailabilityResult | null> {
  const eventId =
    "eventId" in scope ? scope.eventId : await eventIdOfTier(scope.ticketTypeId);
  if (!eventId) return null;

  // Release-on-read. Must complete before the counters are read, or the read reports seats
  // that have already been returned as still held.
  const reaped = await reapExpiredHolds({ eventIds: [eventId] });

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      status: true,
      endsAt: true,
      ticketTypes: {
        where: "ticketTypeId" in scope ? { id: scope.ticketTypeId } : {},
        select: TIER_FIELDS,
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      },
    },
  });
  if (!event) return null;

  const now = new Date();
  const eventOpen = event.status === "PUBLISHED" && event.endsAt > now;
  return {
    eventId: event.id,
    eventStatus: event.status,
    tiers: event.ticketTypes.map((t) => toTierAvailability(t, now, eventOpen)),
    reaped,
  };
}

/** Single-tier convenience wrapper. Reaps the tier's event first, same as `getAvailability`. */
export async function getTierAvailability(
  ticketTypeId: string
): Promise<TierAvailability | null> {
  const result = await getAvailability({ ticketTypeId });
  return result?.tiers.find((t) => t.ticketTypeId === ticketTypeId) ?? null;
}

async function eventIdOfTier(ticketTypeId: string): Promise<string | null> {
  const tier = await prisma.ticketType.findUnique({
    where: { id: ticketTypeId },
    select: { eventId: true },
  });
  return tier?.eventId ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// takeHold
// ─────────────────────────────────────────────────────────────────────────────

/** Sums duplicate tier ids so `maxPerOrder` applies to the total, not to each line. */
function normalizeItems(items: HoldRequestItem[]): HoldRequestItem[] {
  const merged = new Map<string, number>();
  for (const item of items) {
    merged.set(item.ticketTypeId, (merged.get(item.ticketTypeId) ?? 0) + item.quantity);
  }
  // Sorted by tier id so every concurrent multi-tier hold takes its row locks in the same
  // order. Two holds over the same pair of tiers in opposite orders would deadlock.
  return [...merged.entries()]
    .map(([ticketTypeId, quantity]) => ({ ticketTypeId, quantity }))
    .sort((a, b) => (a.ticketTypeId < b.ticketTypeId ? -1 : 1));
}

const FAILURE_MESSAGES: Record<HoldFailureReason, string> = {
  EMPTY_REQUEST: "Select at least one ticket",
  INVALID_QUANTITY: "Ticket quantity must be a whole number greater than zero",
  EVENT_NOT_FOUND: "Event not found",
  EVENT_NOT_PUBLISHED: "Tickets for this event are not on sale",
  EVENT_ENDED: "This event has already ended",
  TIER_NOT_FOUND: "Ticket type not found",
  TIER_ARCHIVED: "That ticket type is no longer available",
  SALES_NOT_STARTED: "Sales for that ticket type have not opened yet",
  SALES_ENDED: "Sales for that ticket type have closed",
  BELOW_MIN_PER_ORDER: "Fewer tickets than this ticket type allows per order",
  ABOVE_MAX_PER_ORDER: "More tickets than this ticket type allows per order",
  SOLD_OUT: "Not enough tickets left",
};

function holdFailure(
  reason: HoldFailureReason,
  availability: TierAvailability[],
  ticketTypeId?: string
): TakeHoldResult {
  return {
    ok: false,
    reason,
    message: FAILURE_MESSAGES[reason],
    ...(ticketTypeId ? { ticketTypeId } : {}),
    availability,
  };
}

/**
 * Reserve seats across one or more tiers of a single event.
 *
 * Sequence:
 *   1. Reap this event's expired holds, so a buyer is never told "sold out" because of seats
 *      nobody is holding any more.
 *   2. Read the event and tiers and validate the *policy* rules — published, on sale, min/max,
 *      not archived. These fields change only when an organizer edits them, so a stale read is
 *      not a race; it is at worst a slightly wrong error message, because…
 *   3. …every one of those rules is **also** a predicate on the conditional UPDATE. The
 *      statement is authoritative: a sale window that closed, an event that was unpublished,
 *      or a tier archived between step 2 and step 3 all produce 0 affected rows. Step 2 exists
 *      only to turn "0 rows" into a sentence a buyer can act on.
 *   4. One conditional UPDATE per tier, in ascending tier-id order, inside one transaction.
 *
 * **All-or-nothing.** If the second tier is sold out, the whole transaction rolls back, which
 * returns the first tier's seats *and* removes the `Hold` row atomically. There is no window in
 * which tier 1 is held and tier 2 has failed — rollback is strictly stronger than a
 * compensating decrement, which could itself fail and leak seats.
 *
 * Never throws for an ordinary refusal: a route maps `reason` to 400/404/409.
 */
export async function takeHold(input: TakeHoldInput): Promise<TakeHoldResult> {
  const items = normalizeItems(input.items ?? []);
  if (items.length === 0) return holdFailure("EMPTY_REQUEST", []);

  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      return holdFailure("INVALID_QUANTITY", [], item.ticketTypeId);
    }
  }

  // 1. Release-on-read, before anything decides whether seats exist.
  await reapExpiredHolds({ eventIds: [input.eventId] });

  // 2. Policy validation, for the error message.
  const tierIds = items.map((i) => i.ticketTypeId);
  const event = await prisma.event.findUnique({
    where: { id: input.eventId },
    select: {
      id: true,
      status: true,
      endsAt: true,
      ticketTypes: { where: { id: { in: tierIds } }, select: TIER_FIELDS },
    },
  });
  if (!event) return holdFailure("EVENT_NOT_FOUND", []);

  const now = new Date();
  const eventOpen = event.status === "PUBLISHED" && event.endsAt > now;
  const availability = event.ticketTypes.map((t) =>
    toTierAvailability(t, now, eventOpen)
  );
  const byId = new Map(availability.map((t) => [t.ticketTypeId, t]));

  if (event.status !== "PUBLISHED") {
    return holdFailure("EVENT_NOT_PUBLISHED", availability);
  }
  if (event.endsAt <= now) return holdFailure("EVENT_ENDED", availability);

  for (const item of items) {
    const tier = byId.get(item.ticketTypeId);
    if (!tier) return holdFailure("TIER_NOT_FOUND", availability, item.ticketTypeId);
    const fail = validateTier(tier, item.quantity, now);
    if (fail) return holdFailure(fail, availability, item.ticketTypeId);
  }

  // 3 + 4. The authoritative writes.
  const ttlMinutes = input.ttlMinutes ?? HOLD_TTL_MINUTES;
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);

  try {
    const hold = await prisma.$transaction(async (tx) => {
      // Created before the counter updates so the TicketType row locks are held for as short a
      // time as possible — one round trip each, then COMMIT.
      const created = await tx.hold.create({
        data: {
          eventId: event.id,
          expiresAt,
          orderId: input.orderId ?? null,
          items: {
            create: items.map((i) => ({
              ticketTypeId: i.ticketTypeId,
              quantity: i.quantity,
            })),
          },
        },
        select: { id: true, eventId: true, expiresAt: true },
      });

      for (const item of items) {
        // THE conditional UPDATE. BLUEPRINT.md §4.1, CLAUDE.md "Inventory".
        //
        // The counter predicate is the concurrency guard; the rest are the same policy rules
        // validated above, restated so no edit can slip between the read and this write. All
        // of them are evaluated by Postgres against the row version it just locked.
        const affected = await tx.$executeRaw`
          UPDATE "TicketType" t
          SET "quantityHeld" = t."quantityHeld" + ${item.quantity},
              "updatedAt" = now()
          WHERE t."id" = ${item.ticketTypeId}
            AND t."quantityTotal" - t."quantitySold" - t."quantityHeld" >= ${item.quantity}
            AND t."archivedAt" IS NULL
            AND (t."salesStartAt" IS NULL OR t."salesStartAt" <= now())
            AND (t."salesEndAt" IS NULL OR t."salesEndAt" > now())
            AND EXISTS (
              SELECT 1 FROM "Event" e
              WHERE e."id" = t."eventId"
                AND e."id" = ${event.id}
                AND e."status" = 'PUBLISHED'::"EventStatus"
                AND e."endsAt" > now()
            )
        `;

        // Zero rows affected means sold out — or a window that closed, or an event that was
        // unpublished, in the last few milliseconds. Throwing rolls the transaction back, which
        // releases every tier already incremented in this loop and deletes the Hold.
        if (affected === 0) {
          throw new HoldRollback("SOLD_OUT", item.ticketTypeId);
        }
      }

      return created;
    }, HOLD_TX_OPTIONS);

    return {
      ok: true,
      hold: {
        id: hold.id,
        eventId: hold.eventId,
        expiresAt: hold.expiresAt,
        items,
      },
    };
  } catch (err) {
    if (err instanceof HoldRollback) {
      // Re-read so the caller reports what is actually left rather than the pre-transaction
      // snapshot, and so an event unpublished or a window closed mid-transaction is named for
      // what it was instead of being reported as "sold out".
      const fresh = await freshAvailability(event.id, tierIds);
      return holdFailure(
        refineRollbackReason(err, fresh, items),
        fresh.tiers,
        err.ticketTypeId
      );
    }
    throw err;
  }
}

function validateTier(
  tier: TierAvailability,
  quantity: number,
  now: Date
): HoldFailureReason | null {
  if (tier.archivedAt !== null) return "TIER_ARCHIVED";
  if (tier.salesStartAt !== null && tier.salesStartAt > now) return "SALES_NOT_STARTED";
  if (tier.salesEndAt !== null && tier.salesEndAt <= now) return "SALES_ENDED";
  if (quantity < tier.minPerOrder) return "BELOW_MIN_PER_ORDER";
  if (quantity > tier.maxPerOrder) return "ABOVE_MAX_PER_ORDER";
  return null;
}

type FreshAvailability = {
  tiers: TierAvailability[];
  eventPublished: boolean;
  eventEnded: boolean;
};

async function freshAvailability(
  eventId: string,
  tierIds: string[]
): Promise<FreshAvailability> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      status: true,
      endsAt: true,
      ticketTypes: { where: { id: { in: tierIds } }, select: TIER_FIELDS },
    },
  });
  if (!event) return { tiers: [], eventPublished: false, eventEnded: false };

  const now = new Date();
  const eventPublished = event.status === "PUBLISHED";
  const eventEnded = event.endsAt <= now;
  return {
    tiers: event.ticketTypes.map((t) =>
      toTierAvailability(t, now, eventPublished && !eventEnded)
    ),
    eventPublished,
    eventEnded,
  };
}

/**
 * Turns "0 rows affected" into the specific rule that refused the write.
 *
 * The conditional UPDATE carries five predicates, and a zero-row result does not say which one
 * failed. This re-reads and asks each rule in turn. It is *reporting only* — the refusal has
 * already happened and the transaction has already rolled back, so a further race here changes
 * the wording of an error, never whether a seat was taken.
 */
function refineRollbackReason(
  err: HoldRollback,
  fresh: FreshAvailability,
  items: HoldRequestItem[]
): HoldFailureReason {
  if (!fresh.eventPublished) return "EVENT_NOT_PUBLISHED";
  if (fresh.eventEnded) return "EVENT_ENDED";

  const tier = fresh.tiers.find((t) => t.ticketTypeId === err.ticketTypeId);
  if (!tier) return "TIER_NOT_FOUND";

  const quantity = items.find((i) => i.ticketTypeId === err.ticketTypeId)?.quantity ?? 1;
  return validateTier(tier, quantity, new Date()) ?? err.reason;
}

// ─────────────────────────────────────────────────────────────────────────────
// releaseHold
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return a hold's seats early — the buyer cancelled, the payment failed, the order was
 * abandoned. CLAUDE.md: "a hold is also released the moment its order is cancelled or fails".
 *
 * **Idempotent.** The release is gated on `status = 'ACTIVE'` inside the same statement as the
 * decrement, so releasing an already-released, already-consumed, already-expired or entirely
 * absent hold returns `{ released: false }` and touches no counter. Calling it twice
 * concurrently decrements once.
 *
 * A `CONSUMED` hold is deliberately *not* released: its seats are `quantitySold` now, and
 * decrementing `quantityHeld` for them would understate the held count and oversell.
 */
export async function releaseHold(holdId: string): Promise<ReleaseHoldResult> {
  const candidates = Prisma.sql`SELECT "id" FROM "Hold" WHERE "id" = ${holdId}`;
  const row = await runClaim(claimAndReleaseSql(candidates, "RELEASED"));

  if (row.holds > 0) {
    return { released: true, found: true, status: "RELEASED", seatsReturned: row.seats };
  }

  // Only on the no-op path: say *why* nothing happened, so a caller can distinguish "already
  // handled" from "wrong id".
  const hold = await prisma.hold.findUnique({
    where: { id: holdId },
    select: { status: true },
  });
  return {
    released: false,
    found: hold !== null,
    status: hold?.status ?? "MISSING",
    seatsReturned: 0,
  };
}

/**
 * Release whatever hold is attached to an order. `Hold.orderId` is unique, so there is at most
 * one. Same idempotency guarantees as `releaseHold`.
 */
export async function releaseHoldForOrder(orderId: string): Promise<ReleaseHoldResult> {
  const hold = await prisma.hold.findUnique({
    where: { orderId },
    select: { id: true },
  });
  if (!hold) {
    return { released: false, found: false, status: "MISSING", seatsReturned: 0 };
  }
  return releaseHold(hold.id);
}

// ─────────────────────────────────────────────────────────────────────────────
// consumeHold
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Hold → sold. Called by phase 5's `markOrderPaid()`.
 *
 * `tx` is the caller's transaction. Ticket minting, the `Order.status` flip and this conversion
 * must commit or roll back together (BLUEPRINT.md §5.1), so when phase 5 calls it the statement
 * below runs on the caller's client and shares its fate. Omit `tx` and it opens its own — for
 * scripts and tests, never for the payment path.
 *
 * **Idempotent.** `ACTIVE → CONSUMED` is a one-shot transition in the same statement as the
 * counter move, so a duplicate webhook converts nothing the second time and reports
 * `alreadyConsumed: true`.
 *
 * **It does not check `expiresAt`, and must not.** A hold past its TTL whose seats have not yet
 * been reaped still owns those seats — `quantityHeld` still counts them — so converting them to
 * `quantitySold` leaves `held + sold` unchanged and cannot oversell. Reaping first would be
 * actively wrong: it would hand a paying buyer's seats to someone else. If the reap *has*
 * already run, the hold is `EXPIRED`, this returns `HOLD_EXPIRED`, and phase 5 must treat that
 * as a paid order with no inventory — refund or manual intervention, never a silent mint.
 */
export async function consumeHold(
  holdId: string,
  tx?: InventoryTx
): Promise<ConsumeHoldResult> {
  if (!tx) {
    return prisma.$transaction((inner) => consumeHold(holdId, inner), HOLD_TX_OPTIONS);
  }

  // `HoldItem` rows are immutable once written, so reading them outside the claim is safe and
  // gives phase 5 the per-tier quantities it needs to mint tickets.
  const items = await tx.holdItem.findMany({
    where: { holdId },
    select: { ticketTypeId: true, quantity: true },
    orderBy: { ticketTypeId: "asc" },
  });

  // One statement: claim the hold, then move held → sold for its tiers. `held` down and `sold`
  // up in the same UPDATE keeps `held + sold` invariant, so `TicketType_quantity_check` is
  // never transiently violated.
  const [row] = await tx.$queryRaw<{ holds: number; tiers: number }[]>(Prisma.sql`
    WITH claimed AS (
      UPDATE "Hold" h
      SET "status" = 'CONSUMED'::"HoldStatus", "releasedAt" = now()
      WHERE h."id" = ${holdId}
        AND h."status" = 'ACTIVE'::"HoldStatus"
      RETURNING h."id"
    ),
    totals AS (
      SELECT hi."ticketTypeId" AS tid, SUM(hi."quantity")::int AS qty
      FROM "HoldItem" hi
      JOIN claimed c ON c."id" = hi."holdId"
      GROUP BY hi."ticketTypeId"
    ),
    converted AS (
      UPDATE "TicketType" t
      SET "quantityHeld" = t."quantityHeld" - (SELECT qty FROM totals WHERE totals.tid = t."id"),
          "quantitySold" = t."quantitySold" + (SELECT qty FROM totals WHERE totals.tid = t."id"),
          "updatedAt" = now()
      WHERE t."id" IN (SELECT tid FROM totals)
      RETURNING t."id"
    )
    SELECT
      (SELECT count(*) FROM claimed)::int   AS holds,
      (SELECT count(*) FROM converted)::int AS tiers
  `);

  if ((row?.holds ?? 0) > 0) {
    return { ok: true, alreadyConsumed: false, items };
  }

  const hold = await tx.hold.findUnique({
    where: { id: holdId },
    select: { status: true },
  });
  if (!hold) {
    return { ok: false, reason: "HOLD_NOT_FOUND", message: "Hold not found" };
  }
  if (hold.status === "CONSUMED") {
    return { ok: true, alreadyConsumed: true, items };
  }
  if (hold.status === "EXPIRED") {
    return {
      ok: false,
      reason: "HOLD_EXPIRED",
      message: "This reservation expired and its tickets were returned to sale",
    };
  }
  return {
    ok: false,
    reason: "HOLD_RELEASED",
    message: "This reservation was already released",
  };
}
