import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { HOLD_TTL_MINUTES } from "@/lib/constants";
import { TIER_ORDER_BY } from "@/lib/tier-order";

/**
 * Inventory. The only module in this codebase that writes `TicketType.quantityHeld` or
 * `TicketType.quantitySold`.
 *
 * BLUEPRINT.md §4.1, CLAUDE.md "Inventory — read this before touching TicketType".
 *
 * ── The concurrency story, in full ────────────────────────────────────────────
 *
 * There are exactly four primitives here, and all four are **one SQL statement**. Postgres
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
 *   4. **Void** — sold → back on sale (`releaseSoldSeats`, the refund path). Same shape as (2)
 *      with a different latch: the decrement of `quantitySold` is gated on the **ticket's**
 *      one-shot `ISSUED → REFUNDED` transition, inside the same statement as the decrement.
 *      A `Refund` row can be retried, can fail at the gateway and can be re-created, so it is
 *      not a latch; a ticket is voided exactly once, so it is. That is what makes a replayed
 *      refund decrement `quantitySold` exactly once.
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
 * **A backstop must never take the primary path down with it.** The inline reap is wrapped
 * (`reapInline`) so any failure degrades to *staleness* — the caller proceeds against the
 * counters as they stand, which can only ever under-report availability, never oversell.
 * A buyer must not get a 500 because somebody else's tier is corrupt.
 *
 * ── Blast radius ──────────────────────────────────────────────────────────────
 *
 * A reap batch spans many holds and (for the cron) many events, so any statement-level abort
 * inside it is shared by every innocent hold in the batch. Two mechanisms bound that:
 *
 *   - The decrement is **clamped** (`GREATEST(0, …)`). A decrement can only *lower*
 *     `quantityHeld`, so the only clause of `TicketType_quantity_check` it can violate is
 *     `>= 0`, and the clamp makes that unreachable. Clamping cannot oversell: it returns
 *     *fewer* seats than the ledger claims, never more. The clamp is counted and reported
 *     (`ReapResult.tiersClamped`) so pre-existing corruption surfaces as a metric instead of
 *     being silently healed.
 *   - The cron sweeps **one event per statement** (`sweepExpiredHolds`), so an error on one
 *     event cannot stop another event's holds from being reaped.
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
  /**
   * Opt-in relaxation of gates that exist to stop *the public* buying a seat. Never set by a
   * public route: `inviteAttendee()` is the only caller, behind `requireRole("MANAGER")`.
   *
   * The three flags are separate rather than one boolean because they are three different
   * decisions, and a caller should have to name the one it means. Crew are invited before an
   * event is published and after its sales deadline has passed — both are properties of when
   * the *public* may buy, and neither says anything about whether a seat exists.
   *
   * **What it deliberately cannot relax**, and why each stays:
   *
   *   - The counter predicate. It is the whole concurrency guard; an invite that oversells is
   *     an attendee turned away at a door, which is exactly what a comp is meant to avoid.
   *   - `Event.endsAt`. Issuing admission to an event that has finished is not a thing an
   *     organizer is trying to do, and honouring it would mint against a tier the reaper and
   *     every dashboard number have already written off.
   *   - `TicketType.archivedAt`, `salesStartAt`, `salesEndAt`, `minPerOrder`, `maxPerOrder`.
   *     An invite tier is created for this purpose and carries none of them. Relaxing a
   *     per-tier window here would widen the override from "the public may not buy yet" to
   *     "this tier's own rules do not apply", which is a different and much larger claim.
   */
  salesGateOverride?: {
    /**
     * Hold on an event still in `DRAFT` — and **only** `DRAFT`.
     *
     * `EventStatus` has four members, so "not PUBLISHED" is not a synonym for "not yet
     * published": it also covers `CANCELLED` and `COMPLETED`. Issuing admission to an event
     * that was called off is the opposite of what a comp is for, and the organizer who
     * cancelled it is the very person this flag is handed to. So the relaxation names the one
     * status it means, in the pre-check and in the statement both.
     */
    allowUnpublished?: boolean;
    /** Hold past `Event.registrationClosesAt`. */
    allowClosedRegistration?: boolean;
    /** Hold on a tier flagged `inviteOnly`. */
    allowInviteOnly?: boolean;
  };
};

export type HoldFailureReason =
  | "EMPTY_REQUEST"
  | "INVALID_QUANTITY"
  | "EVENT_NOT_FOUND"
  | "EVENT_NOT_PUBLISHED"
  | "EVENT_ENDED"
  /**
   * `Event.registrationClosesAt` has passed. Deliberately distinct from `EVENT_ENDED` and from
   * `SALES_ENDED`: the event has not happened yet and the tier's own window may still be open,
   * so both of those would be false statements to a buyer standing in front of a live event
   * page. Telling somebody "this event has already ended" three weeks before it does is the
   * kind of message that generates a support mail rather than resolving one.
   */
  | "REGISTRATION_CLOSED"
  | "TIER_NOT_FOUND"
  | "TIER_ARCHIVED"
  /**
   * `TicketType.inviteOnly` — a comp tier, and this caller did not pass the override.
   *
   * Distinct from `TIER_NOT_FOUND` on purpose even though both mean "you cannot have this".
   * A public buyer never sees either (an invite tier is not listed), so the audience for this
   * reason is an organizer who pointed a normal checkout at their crew tier, and "not found"
   * would send them looking for a deleted row.
   */
  | "TIER_INVITE_ONLY"
  | "SALES_NOT_STARTED"
  | "SALES_ENDED"
  | "BELOW_MIN_PER_ORDER"
  | "ABOVE_MAX_PER_ORDER"
  | "SOLD_OUT"
  /** `Hold.orderId` is unique and this order already has one. A double-submit or a retry. */
  | "DUPLICATE_ORDER";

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
  | "HOLD_RELEASED"
  /**
   * The hold is `ACTIVE` but has no `HoldItem` rows, so converting it would mint nothing.
   * Unreachable in a healthy database (only a `TicketType` hard delete cascades `HoldItem`
   * away; nothing in `src/` hard-deletes a tier — the tiers route archives). Phase 5 must
   * treat it exactly like `HOLD_EXPIRED`: a paid order with no inventory behind it, needing
   * a refund or manual intervention. **Never a silent mint.**
   */
  | "HOLD_EMPTY";

export type ConsumeHoldResult =
  | {
      ok: true;
      /** False when this call did the conversion; true when it had already happened. */
      alreadyConsumed: boolean;
      items: HoldItemRecord[];
    }
  | { ok: false; reason: ConsumeFailureReason; message: string };

/**
 * Why `releaseSoldSeats` did not void a ticket it was asked to void. Every id passed in that
 * does not appear in `ReleaseSoldSeatsResult.voidedTicketIds` carries exactly one of these, so
 * the API layer can say *which* tickets it refused and *why* instead of returning a count and
 * a shrug.
 *
 * - `CHECKED_IN`    — the attendee walked through the door. Product decision, BLUEPRINT §4.4 /
 *                     PLAN-REFUNDS-SCANNER DECISION 2: a used ticket is not voidable. The money
 *                     may still be returned as a goodwill refund (`ticketIds: []`), which never
 *                     reaches this function.
 * - `ALREADY_VOIDED`— already `REFUNDED` or `VOIDED`. A replay, not an error: the seat was
 *                     returned by whoever won the latch, and this call moved no counter.
 * - `NOT_FOUND`     — no such ticket. The caller is expected to have checked the ids against
 *                     the order first (R4), so this means a stale client or a deleted order.
 * - `UNRESOLVED`    — the ticket is still `ISSUED` and un-checked-in *after* the claim
 *                     statement committed, i.e. it satisfied the predicate and was still not
 *                     claimed. Unreachable; reported rather than swallowed, and logged at
 *                     error level, because the alternatives are to lie about it or to crash a
 *                     refund over it.
 */
export type VoidSkipReason = "CHECKED_IN" | "ALREADY_VOIDED" | "NOT_FOUND" | "UNRESOLVED";

export type TicketVoidSkip = { ticketId: string; reason: VoidSkipReason };

export type ReleaseSoldSeatsResult = {
  /** Tickets moved `ISSUED → REFUNDED` by **this** call. The authoritative "what happened". */
  ticketsVoided: number;
  /**
   * Seats subtracted from `quantitySold` on behalf of this call, summed across tiers.
   *
   * One ticket is one seat, so this equals `ticketsVoided` in every healthy case. It is
   * counted separately (from the per-tier totals rather than from the claim) so that a claimed
   * ticket whose tier row did not join — structurally impossible, `Ticket.ticketTypeId` is
   * `NOT NULL` with `onDelete: Restrict` — shows up as a divergence instead of nothing.
   *
   * Note this is the amount *owed* back, not the amount a clamped tier could actually give;
   * see `tiersClamped`. Same definition as `ReapResult.seatsReturned`.
   */
  seatsReturned: number;
  /** Distinct tiers whose `quantitySold` was decremented. */
  tiersTouched: number;
  /**
   * Tiers where the `GREATEST(0, …)` clamp engaged — `quantitySold` was already **below** the
   * number of `ISSUED` tickets this call voided on that tier.
   *
   * Non-zero is a data-corruption alarm, not a normal condition, and carries exactly the
   * meaning `ReapResult.tiersClamped` does: the clamp keeps one corrupt tier from aborting a
   * batch shared with unrelated tickets, and this counter is what stops the clamp from
   * silently *healing* the corruption.
   */
  tiersClamped: number;
  /** Ids skipped with `ALREADY_VOIDED`. A replayed refund reports these and moves no counter. */
  alreadyVoided: number;
  /** Ids skipped with `CHECKED_IN`. The API layer must name these to the organizer. */
  checkedIn: number;
  /** Ids skipped with `NOT_FOUND`. */
  notFound: number;
  /**
   * Exactly the tickets this call voided, ascending. `refunds.ts` should persist *this*, not
   * the requested list, as `Refund.ticketIds` — they differ whenever anything was skipped.
   */
  voidedTicketIds: string[];
  /** Per-id reasons for everything in the request that is not in `voidedTicketIds`. */
  skipped: TicketVoidSkip[];
};

export type ReapScope = {
  /** Restrict the reap to these events. Omit for a global sweep (the cron). */
  eventIds?: string[];
  /**
   * Restrict the reap to holds that touch **these tiers**.
   *
   * This is what stops a sibling tier's backlog from starving the tier a buyer is actually
   * looking at: candidates are `ORDER BY expiresAt ASC LIMIT ${limit}`, so 600 older expired
   * holds on tier B would otherwise consume the whole batch and leave tier A's ten expired
   * holds unreaped — a spurious `SOLD_OUT` on a tier that is 100% free. Every reap taken *on
   * behalf of* a specific hold attempt or tier read passes this.
   */
  ticketTypeIds?: string[];
  /** Safety valve on the batch size. */
  limit?: number;
};

export type ReapResult = {
  /** Holds moved ACTIVE → EXPIRED by *this* call. */
  holdsReleased: number;
  /** Distinct tiers whose `quantityHeld` was decremented. */
  tiersTouched: number;
  /** Seats returned to sale by *this* call. */
  seatsReturned: number;
  /**
   * Tiers where the `GREATEST(0, …)` clamp actually engaged — i.e. `quantityHeld` was already
   * **below** the seats owed by its own ACTIVE holds before this reap ran.
   *
   * Non-zero is a data-corruption alarm, not a normal condition: in a healthy database the
   * claimed holds' seats are by definition part of `quantityHeld`, so the subtraction can
   * never go negative. The clamp keeps one corrupt tier from aborting the batch; this counter
   * is what stops the clamp from *hiding* the corruption.
   */
  tiersClamped: number;
  /**
   * Claimed holds that carried no `HoldItem` rows and therefore returned no seats. Always 0
   * in a healthy database — see `ConsumeFailureReason["HOLD_EMPTY"]`.
   */
  holdsWithoutItems: number;
  /**
   * True when the reap itself failed and the caller carried on with the counters as they
   * stood. Only ever set by the inline reap in `takeHold` / `getAvailability`, which must
   * degrade to staleness rather than fail the buyer. `reapExpiredHolds` itself throws.
   */
  failed: boolean;
};

export type SweepResult = ReapResult & {
  /** Events whose batch ran (successfully or not). */
  eventsSwept: number;
  /** Events whose batch threw. Their holds stay ACTIVE for the next sweep. */
  eventsFailed: number;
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

/**
 * Cap on one reap statement. Bounds the statement's lock footprint under a backlog.
 *
 * A cap plus `ORDER BY expiresAt ASC` means a *large* candidate set is served oldest-first,
 * which starves whatever sorts late. That is why every reap taken on behalf of a buyer is
 * scoped to the tiers that buyer is actually asking about (`ReapScope.ticketTypeIds`), and why
 * the cron sweeps event-by-event rather than one global batch (`sweepExpiredHolds`).
 */
export const REAP_BATCH_LIMIT = 500;

/**
 * How many distinct events one cron invocation will sweep. Bounds a cron run at
 * `MAX_EVENTS_PER_SWEEP × REAP_BATCH_LIMIT` holds and, more importantly, at
 * `MAX_EVENTS_PER_SWEEP` round trips inside a Vercel function's wall clock.
 *
 * Events are taken oldest-expiry-first, so a backlog is drained across invocations rather
 * than pinned to whichever events happen to sort first.
 */
export const MAX_EVENTS_PER_SWEEP = 25;

/**
 * Cap on one `releaseSoldSeats` batch, for the same reason `REAP_BATCH_LIMIT` exists: the
 * claim statement takes a row lock on every ticket *and* every tier it touches, and
 * `refunds.ts` calls it inside a transaction that also writes the `Order` and the `Refund`.
 * An unbounded id list would hold the tier lock — the one every concurrent buyer needs — for
 * as long as the statement runs.
 *
 * Exported so `src/lib/validations.ts` can bound the request with the same number rather than
 * inventing a second one; the throw inside `releaseSoldSeats` is then a backstop for a caller
 * that skipped validation, not a user-facing path. `releaseSoldSeats` is idempotent, so a
 * genuinely larger refund is chunked across calls with no risk of double-decrementing.
 */
export const VOID_BATCH_LIMIT = 500;

const NO_REAP: ReapResult = {
  holdsReleased: 0,
  tiersTouched: 0,
  seatsReturned: 0,
  tiersClamped: 0,
  holdsWithoutItems: 0,
  failed: false,
};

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
 *   totals      — sums the claimed holds' items per tier, and carries each tier's *pre-image*
 *                 `quantityHeld` along for the clamp counter (see below). `HoldItem` rows are
 *                 never mutated after creation, so this sum is stable.
 *   decremented — returns the seats.
 *
 * Because `claimed` and `decremented` are in the same statement, there is no interleaving in
 * which a hold is marked released but its seats are not returned, or the reverse.
 *
 * ── The clamp ─────────────────────────────────────────────────────────────────
 *
 * The decrement is `GREATEST(0, held - qty)`, and the earlier version of this comment was
 * wrong about why it should not be. The argument was that `held - qty < 0` means an invariant
 * is already broken and letting `TicketType_quantity_check` abort the statement is the correct,
 * loud outcome. It is not, for two reasons found under a live database:
 *
 *   1. **Blast radius.** The abort is per *statement*, and one statement carries up to
 *      `REAP_BATCH_LIMIT` unrelated holds. One corrupt tier therefore refuses to return the
 *      seats of up to 499 innocent holds, across every event in the same batch.
 *   2. **Permanence.** The poisoned hold is never claimed, so it stays `ACTIVE`, stays in the
 *      `ORDER BY expiresAt ASC` candidate set, and drifts to the *front* of it. The reaper is
 *      not degraded, it is dead — and with the inline reap on the primary path, so is every
 *      hold attempt and availability read on that event.
 *
 * A decrement can only *lower* `quantityHeld`, so `>= 0` is the only clause of the CHECK it can
 * reach; `held + sold <= total` and `sold >= 0` are untouched. The clamp therefore removes the
 * only way this statement can abort, and it cannot oversell — it returns *fewer* seats than the
 * ledger claims, never more. Loudness moves from "abort the batch" to `tiersClamped`, which the
 * caller returns and the cron logs at error level. Silently healing corruption would be its own
 * failure mode; this is the reason the counter exists.
 *
 * `held_before` is read under this statement's snapshot rather than the locked row version,
 * which sounds racy and is not: in a healthy database the claimed holds are ACTIVE at that
 * snapshot, so their `qty` is by construction part of `held_before`, and `held_before < qty` is
 * therefore false. It can only be true if the ledger was already broken. (`held` under the lock
 * can differ from `held_before` under concurrency, but only by *other* holds' seats, and both
 * comparisons answer the same yes/no question.)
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
    totals AS MATERIALIZED (
      SELECT hi."ticketTypeId" AS tid,
             SUM(hi."quantity")::int AS qty,
             MAX(t."quantityHeld")::int AS held_before
      FROM "HoldItem" hi
      JOIN claimed c ON c."id" = hi."holdId"
      JOIN "TicketType" t ON t."id" = hi."ticketTypeId"
      GROUP BY hi."ticketTypeId"
    ),
    decremented AS (
      UPDATE "TicketType" t
      SET "quantityHeld" =
            GREATEST(0, t."quantityHeld" - (SELECT qty FROM totals WHERE totals.tid = t."id")),
          "updatedAt" = now()
      WHERE t."id" IN (SELECT tid FROM totals)
      RETURNING
        t."id",
        (SELECT tot.held_before < tot.qty FROM totals tot WHERE tot.tid = t."id") AS clamped
    )
    SELECT
      (SELECT count(*) FROM claimed)::int      AS holds,
      (SELECT count(*) FROM decremented)::int  AS tiers,
      (SELECT count(*) FROM decremented WHERE clamped)::int AS clamped,
      (
        SELECT count(*) FROM claimed c
        WHERE NOT EXISTS (SELECT 1 FROM "HoldItem" hi WHERE hi."holdId" = c."id")
      )::int AS empty,
      COALESCE((SELECT SUM(qty) FROM totals), 0)::int AS seats
  `;
}

type ClaimRow = {
  holds: number;
  tiers: number;
  clamped: number;
  empty: number;
  seats: number;
};

const NO_CLAIM: ClaimRow = { holds: 0, tiers: 0, clamped: 0, empty: 0, seats: 0 };

function toReapResult(row: ClaimRow): ReapResult {
  return {
    holdsReleased: row.holds,
    tiersTouched: row.tiers,
    seatsReturned: row.seats,
    tiersClamped: row.clamped,
    holdsWithoutItems: row.empty,
    failed: false,
  };
}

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
    return row ?? NO_CLAIM;
  } catch (err) {
    if (!isDeadlock(err)) throw err;
    const [row] = await prisma.$queryRaw<ClaimRow[]>(sql);
    return row ?? NO_CLAIM;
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
 * Returns the seats of every hold whose TTL has passed, in **one statement**.
 *
 * Reached through `reapInline` by `takeHold` and `getAvailability` (BLUEPRINT.md §4.1
 * "Release-on-read") and per event by `sweepExpiredHolds`. Idempotent and concurrency-safe by
 * construction: two callers reaping the same hold race on its `ACTIVE → EXPIRED` transition and
 * exactly one wins, so `quantityHeld` is decremented exactly once.
 *
 * **Scope it.** Every caller here passes a scope, and the cron reaches this through
 * `sweepExpiredHolds` rather than calling it unscoped, because one statement over every event in
 * the database shares one failure and one `LIMIT` between all of them. Calling it with no scope
 * at all is supported but is not what any caller in this codebase wants.
 *
 * `expiresAt < now()` uses the *database* clock, not the app's — several serverless instances
 * with skewed clocks must agree on whether a hold has expired.
 */
export async function reapExpiredHolds(scope: ReapScope = {}): Promise<ReapResult> {
  const limit = scope.limit ?? REAP_BATCH_LIMIT;

  // An explicitly empty id list means "nothing in scope" — not "sweep everything".
  if (scope.eventIds && scope.eventIds.length === 0) return { ...NO_REAP };
  if (scope.ticketTypeIds && scope.ticketTypeIds.length === 0) return { ...NO_REAP };

  const eventFilter =
    scope.eventIds && scope.eventIds.length > 0
      ? Prisma.sql`AND c."eventId" IN (${Prisma.join(scope.eventIds)})`
      : Prisma.empty;

  // Narrowing to the requested tiers is what makes the `LIMIT` fair: without it the batch is
  // spent oldest-first across the whole event and a sibling tier's backlog starves the tier the
  // buyer is looking at. `EXISTS` rather than a join so a multi-tier hold is counted once.
  const tierFilter =
    scope.ticketTypeIds && scope.ticketTypeIds.length > 0
      ? Prisma.sql`
        AND EXISTS (
          SELECT 1 FROM "HoldItem" hi
          WHERE hi."holdId" = c."id"
            AND hi."ticketTypeId" IN (${Prisma.join(scope.ticketTypeIds)})
        )`
      : Prisma.empty;

  /*
   * **A hold whose order carries an unverified UPI claim is never reaped.** That buyer has told us
   * they paid the organizer's own VPA and is waiting for a human to check a bank app — which can
   * take longer than any hold TTL. `consumeHold()` accepts an expired-but-unreaped hold on
   * purpose, so verifying it late still mints; reaping it first turns "Verify" into
   * `HOLD_EXPIRED`, an escalation and a refund for money that really arrived. That is the
   * 2026-08-18 incident, and `upiHoldTtlMinutes()` only made it rarer.
   *
   * The protection ends the moment the claim does: `rejectUpiClaim()` clears `paymentClaimedAt`
   * (the order stays PENDING) and the next reap takes the seats back; `verifyUpiPayment()`
   * consumes the hold. The cost is seats held while a claim waits on the organizer — bounded by
   * the organizer acting, and surfaced by `auditUpiClaims()` after 6h — which is the right side
   * of the trade: an under-reported "available" against a paid buyer with no ticket.
   *
   * Same rule `releaseAbandonedPromos()` already applies to the promo redemption on that order.
   * `sweepExpiredHolds()` mirrors it when choosing events, so protected holds cannot starve it.
   */
  const candidates = Prisma.sql`
    SELECT c."id" FROM "Hold" c
    WHERE c."status" = 'ACTIVE'::"HoldStatus"
      AND c."expiresAt" < now()
      AND NOT EXISTS (
        SELECT 1 FROM "Order" o
        WHERE o."id" = c."orderId"
          AND o."status" = 'PENDING'::"OrderStatus"
          AND o."paymentClaimedAt" IS NOT NULL
      )
      ${eventFilter}
      ${tierFilter}
    ORDER BY c."expiresAt" ASC
    LIMIT ${limit}
  `;

  const result = toReapResult(await runClaim(claimAndReleaseSql(candidates, "EXPIRED")));

  // Logged here rather than only at the cron, so an *inline* reap that absorbs corruption is
  // just as loud as a swept one. Both counters are 0 in a healthy database; neither can be
  // produced by any write in this application.
  if (result.tiersClamped > 0 || result.holdsWithoutItems > 0) {
    console.error(
      "[inventory] INVENTORY CORRUPTION absorbed by the reap: " +
        `${result.tiersClamped} tier(s) had quantityHeld below their own ACTIVE ledger ` +
        `(decrement clamped at 0), ${result.holdsWithoutItems} claimed hold(s) had no ` +
        "HoldItem rows",
      { scope }
    );
  }

  return result;
}

/**
 * The inline reap. **Never throws.**
 *
 * `takeHold` and `getAvailability` call this, not `reapExpiredHolds` directly. The reap is a
 * backstop for a cron that may never fire; a broken backstop must not take the primary path
 * with it. A failure here degrades to *staleness* — the caller proceeds against the counters as
 * they stand, which can only under-report availability (a hold that should have been released
 * still counts as held). It can never oversell, because nothing was decremented.
 *
 * The alternative, which this replaces, was that a single corrupt tier turned every hold
 * attempt and availability read on its event into a permanent 500 — for buyers of *other*
 * tiers, over data they never touched.
 */
async function reapInline(scope: ReapScope): Promise<ReapResult> {
  try {
    return await reapExpiredHolds(scope);
  } catch (err) {
    console.error(
      "[inventory] inline reap failed; serving current counters (availability may be stale)",
      { scope, err }
    );
    return { ...NO_REAP, failed: true };
  }
}

/**
 * The cron's sweep: bounded, global, and **isolated per event**.
 *
 * `reapExpiredHolds()` with no scope is one statement over every event in the database, so any
 * statement-level failure — a corrupt tier, a lock timeout, a cancelled query — is shared by
 * every innocent hold in the batch, and a permanent failure is permanent for all of them. This
 * picks the events with the oldest expired holds and gives each its own statement, so one
 * event's bad data costs exactly that event.
 *
 * Ordering by oldest expiry means a backlog drains across invocations instead of the same
 * events winning every time.
 */
export async function sweepExpiredHolds(
  scope: { eventIds?: string[]; limit?: number; maxEvents?: number } = {}
): Promise<SweepResult> {
  const maxEvents = scope.maxEvents ?? MAX_EVENTS_PER_SWEEP;
  const total: SweepResult = { ...NO_REAP, eventsSwept: 0, eventsFailed: 0 };

  if (scope.eventIds && scope.eventIds.length === 0) return total;

  // Which events have work. The app clock is only used to *choose candidate events*; the
  // authoritative `expiresAt < now()` predicate inside each batch is still the database's, so
  // a skewed serverless clock can make this list slightly conservative but never wrong.
  const groups = await prisma.hold.groupBy({
    by: ["eventId"],
    where: {
      status: "ACTIVE",
      expiresAt: { lt: new Date() },
      // Holds `reapExpiredHolds()` will refuse (an unverified UPI claim on the order). Without
      // this, events whose only expired holds are protected keep winning the oldest-first slots
      // and every other event's backlog waits behind them for ever.
      NOT: { order: { is: { status: "PENDING", paymentClaimedAt: { not: null } } } },
      ...(scope.eventIds ? { eventId: { in: scope.eventIds } } : {}),
    },
    _min: { expiresAt: true },
    orderBy: { _min: { expiresAt: "asc" } },
    take: maxEvents,
  });

  for (const group of groups) {
    total.eventsSwept += 1;
    try {
      const reaped = await reapExpiredHolds({
        eventIds: [group.eventId],
        limit: scope.limit,
      });
      total.holdsReleased += reaped.holdsReleased;
      total.tiersTouched += reaped.tiersTouched;
      total.seatsReturned += reaped.seatsReturned;
      total.tiersClamped += reaped.tiersClamped;
      total.holdsWithoutItems += reaped.holdsWithoutItems;
    } catch (err) {
      // Isolated on purpose: the next event still gets its batch, and these holds stay ACTIVE
      // for the next sweep or the next inline reap.
      total.eventsFailed += 1;
      console.error(`[inventory] sweep failed for event ${group.eventId}`, err);
    }
  }

  return total;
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
    inviteOnly: boolean;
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
      // `onSale` answers "may somebody buy this", and nobody may buy an invite tier — the
      // organizer issuing a comp is not buying, they are bypassing this flag by name. Reporting
      // true would put a live buy button on any surface that renders availability.
      tier.inviteOnly === false &&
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
  inviteOnly: true,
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
  //
  // Scoped to the single tier when the caller asked about a single tier, so a sibling tier's
  // backlog cannot spend the batch (`ReapScope.ticketTypeIds`). A whole-event read has the
  // whole event in scope by definition; with a backlog above `REAP_BATCH_LIMIT` it reaps the
  // oldest batch and reports the rest as still held — stale-low, never stale-high, and the
  // authoritative refusal path (`takeHold`) is tier-scoped and therefore not starved.
  //
  // `reapInline`, not `reapExpiredHolds`: a failed backstop must not fail the read.
  const reaped = await reapInline({
    eventIds: [eventId],
    ...("ticketTypeId" in scope ? { ticketTypeIds: [scope.ticketTypeId] } : {}),
  });

  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      status: true,
      endsAt: true,
      ticketTypes: {
        where: "ticketTypeId" in scope ? { id: scope.ticketTypeId } : {},
        select: TIER_FIELDS,
        orderBy: TIER_ORDER_BY,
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
  REGISTRATION_CLOSED: "Registration for this event has closed",
  TIER_NOT_FOUND: "Ticket type not found",
  TIER_ARCHIVED: "That ticket type is no longer available",
  SALES_NOT_STARTED: "Sales for that ticket type have not opened yet",
  SALES_ENDED: "Sales for that ticket type have closed",
  TIER_INVITE_ONLY: "That ticket type is issued by invitation only",
  BELOW_MIN_PER_ORDER: "Fewer tickets than this ticket type allows per order",
  ABOVE_MAX_PER_ORDER: "More tickets than this ticket type allows per order",
  SOLD_OUT: "Not enough tickets left",
  DUPLICATE_ORDER: "This order already has a reservation",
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
 * Never throws for an ordinary refusal: a route maps `reason` to 400/404/409. That promise
 * covers three things that are *not* refusals in the domain sense and used to escape as 500s:
 * a failed inline reap (degraded to staleness by `reapInline`), a duplicate `Hold.orderId`
 * (`P2002` → `DUPLICATE_ORDER`), and a transient deadlock (retried once).
 */
export async function takeHold(input: TakeHoldInput): Promise<TakeHoldResult> {
  const items = normalizeItems(input.items ?? []);
  if (items.length === 0) return holdFailure("EMPTY_REQUEST", []);

  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      return holdFailure("INVALID_QUANTITY", [], item.ticketTypeId);
    }
  }

  const tierIds = items.map((i) => i.ticketTypeId);

  // 1. Release-on-read, before anything decides whether seats exist.
  //
  // Scoped to the tiers this attempt is actually about. An event-wide reap is `ORDER BY
  // expiresAt ASC LIMIT REAP_BATCH_LIMIT`, so a backlog on a sibling tier spends the entire
  // batch and this buyer is refused `SOLD_OUT` on a tier that is completely free — with the
  // `availability` payload attached to the refusal reporting 0, because it re-reads the same
  // unreaped counters. Narrowing the candidate set is what makes the cap fair.
  await reapInline({ eventIds: [input.eventId], ticketTypeIds: tierIds });

  // 2. Policy validation, for the error message.
  const event = await prisma.event.findUnique({
    where: { id: input.eventId },
    select: {
      id: true,
      status: true,
      endsAt: true,
      registrationClosesAt: true,
      ticketTypes: { where: { id: { in: tierIds } }, select: TIER_FIELDS },
    },
  });
  if (!event) return holdFailure("EVENT_NOT_FOUND", []);

  const now = new Date();

  // The override, read once. Absent for every public caller, which is all of them but
  // `inviteAttendee()`. Nothing below branches on *who* asked — only on these three flags.
  const override = input.salesGateOverride ?? {};
  const allowUnpublished = override.allowUnpublished === true;
  const allowClosedRegistration = override.allowClosedRegistration === true;
  const allowInviteOnly = override.allowInviteOnly === true;

  /*
   * `registrationClosesAt` joins `status` and `endsAt` as a precondition for the *whole* event,
   * so it belongs in `eventOpen` — that flag is what `toTierAvailability()` uses to decide
   * whether a tier reports as on sale, and a tier showing "12 left" under a closed registration
   * is a buy button that cannot work.
   *
   * **The override does not move `eventOpen`.** It describes whether the public may buy, and it
   * is reported back on every refusal for a dashboard to render. An invite that succeeds
   * against a DRAFT event must not make that event's availability payload claim it is on sale.
   * The overridden gates are applied to *this attempt*, immediately below, and nowhere else.
   */
  const eventOpen =
    event.status === "PUBLISHED" &&
    event.endsAt > now &&
    (event.registrationClosesAt === null || event.registrationClosesAt > now);
  const availability = event.ticketTypes.map((t) =>
    toTierAvailability(t, now, eventOpen)
  );
  const byId = new Map(availability.map((t) => [t.ticketTypeId, t]));
  const inviteOnlyById = new Map(event.ticketTypes.map((t) => [t.id, t.inviteOnly]));

  // `allowUnpublished` admits DRAFT and nothing else — never CANCELLED, never COMPLETED.
  if (event.status !== "PUBLISHED" && !(allowUnpublished && event.status === "DRAFT")) {
    return holdFailure("EVENT_NOT_PUBLISHED", availability);
  }
  // `endsAt` is never overridable — see `TakeHoldInput.salesGateOverride`.
  if (event.endsAt <= now) return holdFailure("EVENT_ENDED", availability);
  if (
    event.registrationClosesAt !== null &&
    event.registrationClosesAt <= now &&
    !allowClosedRegistration
  ) {
    return holdFailure("REGISTRATION_CLOSED", availability);
  }

  for (const item of items) {
    const tier = byId.get(item.ticketTypeId);
    if (!tier) return holdFailure("TIER_NOT_FOUND", availability, item.ticketTypeId);
    if (inviteOnlyById.get(item.ticketTypeId) === true && !allowInviteOnly) {
      return holdFailure("TIER_INVITE_ONLY", availability, item.ticketTypeId);
    }
    const fail = validateTier(tier, item.quantity, now);
    if (fail) return holdFailure(fail, availability, item.ticketTypeId);
  }

  // 3 + 4. The authoritative writes.
  const ttlMinutes = input.ttlMinutes ?? HOLD_TTL_MINUTES;
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);

  /*
   * The three overridable conjuncts, composed here rather than inside the transaction, for the
   * same reason `markOrderPaid()`'s claim guard is: the body below holds a `TicketType` row lock
   * on every tier in the cart, and every concurrent buyer on those tiers is blocked for its
   * duration. Building a template string is not I/O, but it belongs outside on principle — the
   * rule that keeps that window four statements long is what stops it drifting to five.
   *
   * Each collapses to `Prisma.empty` only when a caller explicitly asked. With no override the
   * statement is what it has always been, plus the invite-only conjunct — which is new for
   * everybody, and is the point: an `inviteOnly` tier is unreachable from public checkout in
   * the write itself, not merely absent from the list it was never rendered on.
   */
  const publishedGate = allowUnpublished
    ? // Widened by exactly one status, not dropped. An empty fragment here would let a
      // CANCELLED event mint a ticket in the window between the pre-check above and this write.
      Prisma.sql`AND e."status" IN ('PUBLISHED'::"EventStatus", 'DRAFT'::"EventStatus")`
    : Prisma.sql`AND e."status" = 'PUBLISHED'::"EventStatus"`;
  const registrationGate = allowClosedRegistration
    ? Prisma.empty
    : Prisma.sql`AND (e."registrationClosesAt" IS NULL OR e."registrationClosesAt" > now())`;
  const inviteGate = allowInviteOnly ? Prisma.empty : Prisma.sql`AND t."inviteOnly" = false`;

  const runHoldTransaction = () =>
    prisma.$transaction(async (tx) => {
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
        const affected = await tx.$executeRaw(Prisma.sql`
          UPDATE "TicketType" t
          SET "quantityHeld" = t."quantityHeld" + ${item.quantity},
              "updatedAt" = now()
          WHERE t."id" = ${item.ticketTypeId}
            AND t."quantityTotal" - t."quantitySold" - t."quantityHeld" >= ${item.quantity}
            AND t."archivedAt" IS NULL
            ${inviteGate}
            AND (t."salesStartAt" IS NULL OR t."salesStartAt" <= now())
            AND (t."salesEndAt" IS NULL OR t."salesEndAt" > now())
            AND EXISTS (
              SELECT 1 FROM "Event" e
              WHERE e."id" = t."eventId"
                AND e."id" = ${event.id}
                ${publishedGate}
                AND e."endsAt" > now()
                ${registrationGate}
            )
        `);

        // Zero rows affected means sold out — or a window that closed, or an event that was
        // unpublished, in the last few milliseconds. Throwing rolls the transaction back, which
        // releases every tier already incremented in this loop and deletes the Hold.
        if (affected === 0) {
          throw new HoldRollback("SOLD_OUT", item.ticketTypeId);
        }
      }

      return created;
    }, HOLD_TX_OPTIONS);

  try {
    let hold: { id: string; eventId: string; expiresAt: Date };
    try {
      hold = await runHoldTransaction();
    } catch (err) {
      // Bounded, single retry on a Postgres deadlock (40P01) — the same policy `runClaim`
      // applies to the reap, and cheap insurance rather than a fix for a reproduced bug.
      //
      // The per-tier UPDATEs lock tiers in ascending id order; the reap locks them in scan
      // order within one statement. Those two orders coincide today only because cuid ids are
      // timestamp-prefixed and therefore creation-ordered. A data import, a restored table or a
      // different id strategy would break that coincidence, and the resulting deadlock would be
      // rare, load-dependent and extremely hard to diagnose in production.
      //
      // The retry is around the **whole transaction**, not the statement: a deadlock aborts the
      // entire transaction, so retrying one statement inside it only earns
      // "current transaction is aborted". The transaction rolled back, so nothing is
      // half-applied and a fresh attempt is exactly equivalent to a first attempt.
      if (!isDeadlock(err)) throw err;
      console.warn("[inventory] takeHold deadlocked (40P01); retrying once", {
        eventId: input.eventId,
      });
      hold = await runHoldTransaction();
    }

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

    // `Hold.orderId` is `@unique`, so a client double-submit or a retry after a network
    // timeout lands here. That is an ordinary refusal — the order already has its seats — and
    // the doc above promises this function does not throw for one. Left to escape, it reaches
    // `withApiErrors`, which maps P2002 to 409 "That value is already taken": true, useless to
    // a buyer, and a 500-shaped incident in the logs. No seats leak either way: `hold.create`
    // is the first statement in the transaction, so the conflict aborts before any counter
    // moves.
    if (isDuplicateOrderConflict(err, input.orderId)) {
      const fresh = await freshAvailability(event.id, tierIds);
      return holdFailure("DUPLICATE_ORDER", fresh.tiers);
    }

    throw err;
  }
}

/** P2002 on `Hold.orderId` — the only unique this function can collide on in practice. */
function isDuplicateOrderConflict(err: unknown, orderId?: string | null): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") {
    return false;
  }
  const target = (err.meta as { target?: unknown } | undefined)?.target;
  const namesOrderId = Array.isArray(target)
    ? target.includes("orderId")
    : typeof target === "string" && target.includes("orderId");
  // Prisma does not always populate `meta.target`; when it does not, an `orderId` on the
  // request is the only unique in play. With no `orderId`, a P2002 means something this
  // function does not understand — let it escape rather than mislabel it.
  return namesOrderId || (target === undefined && orderId != null);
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
 *
 * **Why this path has no `EXISTS ("HoldItem")` guard, unlike `consumeHold`.** A hold with no
 * items *is* claimed here, and reports `seatsReturned: 0`, which is the truth: nothing was
 * attached to it, so nothing came back. Refusing to claim it instead would leave it `ACTIVE`
 * for ever — and for the reap that is the wedge of finding 1 all over again, because it would
 * sit in the `ORDER BY expiresAt ASC LIMIT` candidate set permanently and drift to the front of
 * it. Releasing is safe (it mints nothing and moves no counter); *converting* is not, which is
 * why the guard belongs on `consumeHold` alone. `ReapResult.holdsWithoutItems` counts them so
 * the condition is still visible.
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
 * ── ⚠ THIS TAKES A TIER ROW LOCK THAT THE CALLER'S TRANSACTION HOLDS UNTIL IT COMMITS ⚠ ────
 *
 * The `converted` CTE below `UPDATE`s the `TicketType` rows, which takes their row locks. When
 * `tx` is supplied those locks are **not** released when this function returns — they are held
 * until the caller's transaction commits or rolls back. That is Postgres, not a choice this
 * module can make, and it cannot be reduced from inside `consumeHold`: the caller asked for the
 * conversion to share its transaction's fate, and sharing its fate means sharing its locks.
 *
 * The `TicketType` row lock is the same lock every `takeHold` on those tiers needs. So for as
 * long as the caller's transaction stays open, **every buyer on those tiers is blocked**.
 * Measured, with a 6s stand-in for ticket minting placed after `consumeHold` inside the payment
 * transaction: five concurrent `takeHold` calls each returned at ~6.4s. If an expired-but-
 * unreaped hold is in play the reap's `claimed` CTE blocks on the `Hold` row too, which widens
 * the stall to `getAvailability` and the cron.
 *
 * `HOLD_TX_OPTIONS` allows 15s maxWait / 20s timeout and a Vercel function has a ~10-15s wall
 * clock, so a slow post-conversion step in one payment turns into an event-wide 504 storm, with
 * every blocked buyer pinning a pool connection while it waits.
 *
 * **Therefore, the caller MUST:**
 *   - call `consumeHold` as **late as possible** in its transaction — everything that can be
 *     done before the conversion, do before it;
 *   - do **nothing slow afterwards, inside that transaction**. No QR generation, no PDF render,
 *     no HTTP call, no email, no blob upload, no payment-provider round trip. Mint the rows,
 *     flip `Order.status`, commit. Side effects belong after the commit.
 *
 * BLUEPRINT.md §4.2 carries this as a constraint on phase 5, not merely as advice.
 *
 * Without `tx` this runs the claim as a single implicit-transaction statement rather than
 * opening an interactive one, so the lock lives for one round trip. The pre-read of `HoldItem`
 * and the post-read of `Hold.status` sit outside it. Idempotency does not depend on the
 * enclosing transaction — it is the one-shot `ACTIVE → CONSUMED` transition inside the
 * statement — so this is strictly shorter with identical semantics.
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
  // `prisma` satisfies `InventoryTx`; without a caller transaction each statement below is its
  // own implicit transaction, which is what keeps the tier lock down to one round trip.
  const db: InventoryTx = tx ?? prisma;

  // `HoldItem` rows are immutable once written, so reading them outside the claim is safe and
  // gives phase 5 the per-tier quantities it needs to mint tickets.
  const items = await db.holdItem.findMany({
    where: { holdId },
    select: { ticketTypeId: true, quantity: true },
    orderBy: { ticketTypeId: "asc" },
  });

  // One statement: claim the hold, then move held → sold for its tiers. `held` down and `sold`
  // up in the same UPDATE keeps `held + sold` invariant, so `TicketType_quantity_check` is
  // never transiently violated.
  //
  // The `EXISTS` guard is the difference between "exactly one caller claims" and "exactly one
  // caller decrements". Without it, a hold with no `HoldItem` rows is claimed, `totals` is
  // empty, the conversion updates nothing, and this returns `{ ok: true, items: [] }` — phase 5
  // would mint zero tickets against a paid order and be told it succeeded. With it, such a hold
  // is never claimed and the caller gets `HOLD_EMPTY`, which is a refusal it must handle.
  const [row] = await db.$queryRaw<{ holds: number; tiers: number }[]>(Prisma.sql`
    WITH claimed AS (
      UPDATE "Hold" h
      SET "status" = 'CONSUMED'::"HoldStatus", "releasedAt" = now()
      WHERE h."id" = ${holdId}
        AND h."status" = 'ACTIVE'::"HoldStatus"
        AND EXISTS (SELECT 1 FROM "HoldItem" hi WHERE hi."holdId" = h."id")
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

  const holds = row?.holds ?? 0;
  const tiers = row?.tiers ?? 0;

  // Claimed the hold but converted no tier. The `EXISTS` guard above makes this unreachable —
  // which is exactly why it is worth asserting rather than assuming. Throwing rolls the
  // caller's transaction back, so a paid order can never be marked paid against a conversion
  // that moved nothing. A wrong 500 beats a wrong `ok: true` here by a wide margin.
  if (holds > 0 && tiers === 0) {
    throw new Error(
      `consumeHold(${holdId}): claimed the hold but converted no tier — refusing to report ` +
        `success for a conversion that moved no seats`
    );
  }

  if (holds > 0) {
    return { ok: true, alreadyConsumed: false, items };
  }

  const hold = await db.hold.findUnique({
    where: { id: holdId },
    select: { status: true },
  });
  if (!hold) {
    return { ok: false, reason: "HOLD_NOT_FOUND", message: "Hold not found" };
  }
  if (hold.status === "CONSUMED") {
    return { ok: true, alreadyConsumed: true, items };
  }
  if (hold.status === "ACTIVE") {
    // Still ACTIVE after a claim that affected nothing: the only predicate left is the
    // `EXISTS ("HoldItem")` guard, so this hold has no items. (A concurrent consume, release or
    // reap would have moved `status` off ACTIVE, so those cases land below, not here.)
    return {
      ok: false,
      reason: "HOLD_EMPTY",
      message: "This reservation has no tickets attached to it",
    };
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

// ─────────────────────────────────────────────────────────────────────────────
// releaseSoldSeats — sold → back on sale (refunds)
// ─────────────────────────────────────────────────────────────────────────────

const NO_VOID: ReleaseSoldSeatsResult = {
  ticketsVoided: 0,
  seatsReturned: 0,
  tiersTouched: 0,
  tiersClamped: 0,
  alreadyVoided: 0,
  checkedIn: 0,
  notFound: 0,
  voidedTicketIds: [],
  skipped: [],
};

type VoidRow = {
  tickets: number;
  tiers: number;
  clamped: number;
  seats: number;
  voided_ids: string[] | null;
};

const NO_VOID_ROW: VoidRow = {
  tickets: 0,
  tiers: 0,
  clamped: 0,
  seats: 0,
  voided_ids: [],
};

/**
 * Deduplicated and sorted ascending, for the reason `normalizeItems` sorts tier ids: two
 * concurrent callers over the same tickets must present the same ids in the same order, so
 * they take the row locks in the same order and cannot deadlock against each other. A repeated
 * id is summed nowhere here — a ticket is one seat and the claim is `IN (…)`, so a duplicate is
 * simply redundant — but it would otherwise inflate `ids.length` and make an id look "skipped"
 * against `voidedTicketIds`.
 */
function normalizeTicketIds(ticketIds: string[]): string[] {
  return [...new Set(ticketIds ?? [])].filter((id) => id.length > 0).sort();
}

/**
 * The claim-then-decrement statement for the void path. Structurally identical to
 * `claimAndReleaseSql`, with the `Ticket` row as the latch instead of the `Hold` row.
 *
 *   claimed     — flips `ISSUED → REFUNDED` for the requested tickets. The `status = 'ISSUED'`
 *                 predicate is the one-shot transition: two concurrent callers over the same
 *                 ticket both name it, Postgres re-checks the predicate against the winner's
 *                 committed row version (EvalPlanQual), and the loser's `RETURNING` does not
 *                 contain it. Exactly one caller therefore decrements.
 *   totals      — one row per tier: how many seats this call is returning, and the tier's
 *                 pre-image `quantitySold` for the clamp counter.
 *   decremented — returns the seats.
 *
 * `checkedInAt IS NULL` sits in the claim rather than in a pre-read, so it is enforced against
 * the row version Postgres locks: a scan that lands between a caller's eligibility check and
 * its refund loses the race and the ticket stays valid, instead of being voided out from under
 * someone already inside the venue.
 *
 * The decrement is clamped for the same reason the reap's is. `quantitySold` only goes *down*
 * here, so the only clause of `TicketType_quantity_check` this statement can reach is
 * `quantitySold >= 0` (`held + sold <= total` gets strictly easier), and `GREATEST(0, …)` makes
 * it unreachable — removing the only way the statement can abort. That matters because the
 * batch is shared: without the clamp, one tier whose `quantitySold` is already corrupt would
 * refuse the refund of every unrelated ticket in the same request, permanently. Clamping cannot
 * oversell; it returns *fewer* seats than the ledger claims, never more. `tiersClamped` is what
 * keeps that from being a silent repair.
 *
 * `sold_before` is read under this statement's snapshot rather than the locked row version, and
 * as in `claimAndReleaseSql` that is not racy: the claimed tickets were `ISSUED` at that
 * snapshot, so their seats are by construction part of `sold_before`, and `sold_before < qty`
 * can only be true if the ledger was already broken.
 */
function voidTicketsSql(ids: string[]): Prisma.Sql {
  return Prisma.sql`
    WITH claimed AS (
      UPDATE "Ticket" t
      SET "status" = 'REFUNDED'::"TicketStatus", "updatedAt" = now()
      WHERE t."id" IN (${Prisma.join(ids)})
        AND t."status" = 'ISSUED'::"TicketStatus"
        AND t."checkedInAt" IS NULL
      RETURNING t."id", t."ticketTypeId"
    ),
    totals AS MATERIALIZED (
      SELECT c."ticketTypeId" AS tid,
             count(*)::int AS qty,
             MAX(tt."quantitySold")::int AS sold_before
      FROM claimed c
      JOIN "TicketType" tt ON tt."id" = c."ticketTypeId"
      GROUP BY c."ticketTypeId"
    ),
    decremented AS (
      UPDATE "TicketType" t
      SET "quantitySold" =
            GREATEST(0, t."quantitySold" - (SELECT qty FROM totals WHERE totals.tid = t."id")),
          "updatedAt" = now()
      WHERE t."id" IN (SELECT tid FROM totals)
      RETURNING
        t."id",
        (SELECT tot.sold_before < tot.qty FROM totals tot WHERE tot.tid = t."id") AS clamped
    )
    SELECT
      (SELECT count(*) FROM claimed)::int     AS tickets,
      (SELECT count(*) FROM decremented)::int AS tiers,
      (SELECT count(*) FROM decremented WHERE clamped)::int AS clamped,
      COALESCE((SELECT SUM(qty) FROM totals), 0)::int AS seats,
      COALESCE((SELECT array_agg(c."id" ORDER BY c."id") FROM claimed c), ARRAY[]::text[])
        AS voided_ids
  `;
}

/**
 * Void issued tickets and return their seats to sale. The fourth inventory primitive, and the
 * only writer of `quantitySold` other than `consumeHold`.
 *
 * Called by `voidAndQueueRefund()` in `src/lib/refunds.ts`, inside the transaction that also
 * bumps `Order.refundedPaise` and inserts the `PENDING` `Refund` row — void first, pay second,
 * because money is recoverable by retry and a seat handed to two people is not.
 *
 * ── ⚠ THIS TAKES A TIER ROW LOCK THAT THE CALLER'S TRANSACTION HOLDS UNTIL IT COMMITS ⚠ ────
 *
 * Identical to `consumeHold`'s warning and for the identical reason: the `decremented` CTE
 * `UPDATE`s `TicketType`, and when `tx` is supplied those row locks are held until the
 * caller's transaction commits or rolls back. That is the same lock every `takeHold()` on
 * those tiers needs, so for as long as the caller's transaction stays open **every buyer on
 * those tiers is blocked** — measured at 6s of stall for a 6s transaction body.
 *
 * **Therefore the caller MUST NOT make a gateway call inside a transaction that has called
 * this.** No Razorpay round trip, no email, no PDF, no blob upload. `processRefund()` runs
 * after the commit, against the durable `PENDING` `Refund` row; that split is the whole reason
 * R2 has three functions instead of one. Call this as late as possible in the transaction and
 * commit immediately after.
 *
 * Without `tx` the statement runs as its own implicit transaction, so the lock lives for one
 * round trip. Idempotency does not depend on the enclosing transaction either way — it is the
 * one-shot `ISSUED → REFUNDED` transition inside the statement.
 *
 * ── What it will not do ───────────────────────────────────────────────────────
 *
 * **A checked-in ticket is never voided.** Someone who walked through the door got the goods
 * (BLUEPRINT §4.4, PLAN-REFUNDS-SCANNER DECISION 2). It comes back as `CHECKED_IN` in
 * `skipped`, *distinct* from `ALREADY_VOIDED`, so the API can answer "2 of these were already
 * refunded, 1 was scanned at 19:42" rather than a bare count. A money-only goodwill refund
 * (`ticketIds: []`) is `refunds.ts`'s business and never reaches here — an empty list is a
 * no-op that touches no counter, not "void everything".
 *
 * **It does not look at the `Order`, the `Refund` or the money.** Eligibility, amounts and
 * order-status transitions are `refunds.ts`; that this ticket belongs to the order being
 * refunded is checked at the API layer. This function's entire contract is: given ticket ids,
 * void the ones that can be voided and return exactly that many seats.
 *
 * ── Idempotency ───────────────────────────────────────────────────────────────
 *
 * A replayed refund — retry endpoint, double-clicked dashboard button, drain cron racing a
 * webhook — finds the tickets already `REFUNDED`, claims nothing, decrements nothing, and
 * reports them under `alreadyVoided`. n concurrent calls over the same ticket void it once.
 *
 * @throws if `ticketIds` exceeds `VOID_BATCH_LIMIT` (validate at the API layer; the throw is a
 *   backstop, and this function being idempotent means chunking is always safe).
 */
export async function releaseSoldSeats(
  ticketIds: string[],
  tx?: InventoryTx
): Promise<ReleaseSoldSeatsResult> {
  // `prisma` satisfies `InventoryTx`; without a caller transaction each statement below is its
  // own implicit transaction, which is what keeps the tier lock down to one round trip.
  const db: InventoryTx = tx ?? prisma;

  const ids = normalizeTicketIds(ticketIds);
  // An empty request is a no-op, not "everything". `Prisma.join([])` would also be invalid SQL.
  if (ids.length === 0) return { ...NO_VOID };

  if (ids.length > VOID_BATCH_LIMIT) {
    throw new Error(
      `releaseSoldSeats: ${ids.length} ticket ids exceeds VOID_BATCH_LIMIT (${VOID_BATCH_LIMIT}). ` +
        "Chunk the refund — this function is idempotent, so chunks cannot double-decrement."
    );
  }

  const sql = voidTicketsSql(ids);

  let row: VoidRow;
  try {
    const [first] = await db.$queryRaw<VoidRow[]>(sql);
    row = first ?? NO_VOID_ROW;
  } catch (err) {
    // The single bounded deadlock retry `runClaim` applies to the reap, with one difference
    // that matters: it is only correct **standalone**. A deadlock aborts the whole transaction,
    // so retrying the statement inside a caller's transaction earns "current transaction is
    // aborted" and nothing else — the caller has to retry its own transaction. (`takeHold`
    // makes the same distinction by retrying around the transaction rather than inside it.)
    // Nothing is half-applied either way: the statement is atomic, so a deadlocked void voids
    // no ticket and moves no counter.
    if (tx !== undefined || !isDeadlock(err)) throw err;
    console.warn("[inventory] releaseSoldSeats deadlocked (40P01); retrying once", {
      tickets: ids.length,
    });
    const [second] = await db.$queryRaw<VoidRow[]>(sql);
    row = second ?? NO_VOID_ROW;
  }

  const voidedTicketIds = Array.isArray(row.voided_ids) ? row.voided_ids : [];
  const skipped = await classifySkipped(db, ids, voidedTicketIds);

  const result: ReleaseSoldSeatsResult = {
    ticketsVoided: row.tickets,
    seatsReturned: row.seats,
    tiersTouched: row.tiers,
    tiersClamped: row.clamped,
    alreadyVoided: skipped.filter((s) => s.reason === "ALREADY_VOIDED").length,
    checkedIn: skipped.filter((s) => s.reason === "CHECKED_IN").length,
    notFound: skipped.filter((s) => s.reason === "NOT_FOUND").length,
    voidedTicketIds,
    skipped,
  };

  // Loud, and deliberately not fatal. Throwing here would roll back the caller's transaction
  // and refuse the whole refund over a condition no write in this application can produce —
  // and the failure direction is the safe one: a voided ticket whose seat was not returned
  // under-reports availability, which can never oversell. `consumeHold` throws on its
  // equivalent assertion because *its* failure direction is a paid order with no seats behind
  // it; this one is not that.
  if (result.tiersClamped > 0 || result.seatsReturned !== result.ticketsVoided) {
    console.error(
      "[inventory] INVENTORY CORRUPTION absorbed by a refund void: " +
        `${result.tiersClamped} tier(s) had quantitySold below the ISSUED tickets being voided ` +
        `(decrement clamped at 0); voided ${result.ticketsVoided} ticket(s) but returned ` +
        `${result.seatsReturned} seat(s)`,
      { ticketIds: ids }
    );
  }

  const unresolved = skipped.filter((s) => s.reason === "UNRESOLVED");
  if (unresolved.length > 0) {
    console.error(
      "[inventory] releaseSoldSeats: ticket(s) matched the claim predicate after the statement " +
        "committed and were still not claimed — reporting them as skipped rather than voided",
      { ticketIds: unresolved.map((s) => s.ticketId) }
    );
  }

  return result;
}

/**
 * Says *why* each requested ticket was not voided.
 *
 * A second round trip, taken only when something was skipped, and the same shape `releaseHold`
 * and `consumeHold` use: the claim is authoritative and happens first, the explanation is a
 * read afterwards. Folding the classification into the claim statement would be worse, not
 * better — every CTE in one statement sees the same snapshot, so it would classify a ticket
 * from the *pre-image* row and report a concurrent winner's ticket as "still ISSUED". Reading
 * after the statement commits is what makes `ALREADY_VOIDED` true under concurrency.
 *
 * Reporting only; the refusal has already happened, so a further race here changes the wording
 * of an error, never whether a seat moved.
 */
async function classifySkipped(
  db: InventoryTx,
  requested: string[],
  voided: string[]
): Promise<TicketVoidSkip[]> {
  const won = new Set(voided);
  const leftover = requested.filter((id) => !won.has(id));
  if (leftover.length === 0) return [];

  const rows = await db.ticket.findMany({
    where: { id: { in: leftover } },
    select: { id: true, status: true, checkedInAt: true },
  });
  const byId = new Map(rows.map((t) => [t.id, t]));

  return leftover.map((ticketId) => {
    const ticket = byId.get(ticketId);
    if (!ticket) return { ticketId, reason: "NOT_FOUND" as const };
    // Status first: a ticket that is both checked in and already void is *void*, and reporting
    // it as `CHECKED_IN` would tell the organizer to retry something that is already done.
    if (ticket.status !== "ISSUED") return { ticketId, reason: "ALREADY_VOIDED" as const };
    if (ticket.checkedInAt !== null) return { ticketId, reason: "CHECKED_IN" as const };
    return { ticketId, reason: "UNRESOLVED" as const };
  });
}
