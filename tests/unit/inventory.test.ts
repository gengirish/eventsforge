import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Inventory concurrency tests. Phase 3's actual deliverable.
 *
 * These run against a **real Postgres** with real `Promise.all` writes. A mocked inventory test
 * proves that the mock behaves — the thing under test here is Postgres' row-level serialization
 * of a conditional UPDATE, which no mock reproduces. BUILD-PLAN.md §4 phase 3: "Mocked
 * inventory tests prove nothing. Reject them."
 *
 * No `DATABASE_URL` → the whole suite skips (CLAUDE.md: "Tests that need a real dependency are
 * skipped, not failed, when it is absent"). CI runs with every secret unset, so this is the
 * only behaviour that keeps a fresh clone green. Run them for real with:
 *
 *   npx dotenv -e .env.local -- vitest run tests/unit/inventory.test.ts
 *
 * ── The invariant every test asserts ──────────────────────────────────────────
 *
 *   quantityHeld === Σ quantity over HoldItems whose Hold is ACTIVE
 *   quantitySold === Σ quantity over HoldItems whose Hold is CONSUMED
 *   quantityHeld + quantitySold <= quantityTotal
 *
 * Counting the ledger and comparing it to the counters catches every failure mode this phase
 * exists to prevent — a double decrement, a missed decrement, a hold whose seats were never
 * taken — and it catches them whether or not the specific race the test was written for fired.
 *
 * ── On the two kinds of fault injection below ─────────────────────────────────
 *
 * Sections 8-10 cover liveness rather than arithmetic: what happens when the *reap* fails.
 * Corrupt data can be produced for real (section 8 lowers `quantityHeld` below its own ledger
 * with a raw UPDATE, which the CHECK constraint permits), but "the database round trip itself
 * failed" and "Postgres reported 40P01" cannot be produced on demand against a healthy Neon
 * instance without making the suite timing-dependent.
 *
 * Those two are injected by spying on `prisma.$queryRaw` for exactly one call. Everything
 * around the injected call is still real Postgres with real rows: the fixtures, the counters,
 * the retry, the ledger assertions. The mock replaces the *failure*, not the thing under test —
 * which is the difference between this and the mocked inventory tests BUILD-PLAN.md §4 rejects.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `inv-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * 50 concurrent `takeHold` calls are 50 concurrent interactive transactions, each needing its
 * own pooled connection. Prisma's default pool is `num_cpus * 2 + 1`, so without this the test
 * measures `pool_timeout`, not the conditional UPDATE.
 *
 * It has to be applied to `process.env` *before* `src/lib/prisma.ts` is evaluated, because that
 * module constructs `PrismaClient` at import time. Static imports are hoisted and run before
 * any test body, so both modules are pulled in dynamically from `beforeAll` instead — the same
 * reason `src/components/public/data.ts` imports Prisma lazily.
 */
function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "25");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

let prisma: PrismaClient;
let inv: typeof import("@/lib/inventory");
let orgId: string;

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

type TierSpec = {
  quantityTotal: number;
  minPerOrder?: number;
  maxPerOrder?: number;
  salesStartAt?: Date | null;
  salesEndAt?: Date | null;
  archivedAt?: Date | null;
  pricePaise?: number;
};

/** A published event with N tiers, isolated from every other test in the file. */
async function makeEvent(
  tiers: TierSpec[],
  opts: { status?: "DRAFT" | "PUBLISHED"; endsAt?: Date } = {}
) {
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Concurrency fixture ${slug}`,
      status: opts.status ?? "PUBLISHED",
      publishedAt: (opts.status ?? "PUBLISHED") === "PUBLISHED" ? new Date() : null,
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: opts.endsAt ?? new Date(Date.now() + 8 * 86_400_000),
    },
    select: { id: true },
  });

  const created = [];
  for (const [i, spec] of tiers.entries()) {
    created.push(
      await prisma.ticketType.create({
        data: {
          eventId: event.id,
          name: `Tier ${i + 1}`,
          pricePaise: spec.pricePaise ?? 50_000,
          sortOrder: i,
          quantityTotal: spec.quantityTotal,
          minPerOrder: spec.minPerOrder ?? 1,
          maxPerOrder: spec.maxPerOrder ?? 10,
          salesStartAt: spec.salesStartAt ?? null,
          salesEndAt: spec.salesEndAt ?? null,
          archivedAt: spec.archivedAt ?? null,
        },
        select: { id: true },
      })
    );
  }

  return { eventId: event.id, tierIds: created.map((t) => t.id) };
}

/**
 * Backdate every ACTIVE hold on an event so the next reap claims all of them at once.
 *
 * `takeHold({ ttlMinutes: -1 })` cannot be used to build a *set* of expired holds: `takeHold`
 * reaps inline before it does anything else, so each call in a loop returns the previous
 * call's seats and only the last hold survives. That is the release-on-read design working —
 * it just means a multi-hold expiry fixture has to be built by moving `expiresAt`, which
 * touches no counter.
 */
async function expireHolds(eventId: string, holdIds?: string[]) {
  await prisma.hold.updateMany({
    where: {
      eventId,
      status: "ACTIVE",
      ...(holdIds ? { id: { in: holdIds } } : {}),
    },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
}

async function counters(ticketTypeId: string) {
  return prisma.ticketType.findUniqueOrThrow({
    where: { id: ticketTypeId },
    select: { quantityTotal: true, quantityHeld: true, quantitySold: true },
  });
}

/**
 * The ledger check. Compares the counters against the sum of the hold rows that justify them,
 * which is a strictly stronger assertion than "the number looks right".
 */
async function expectConsistent(ticketTypeId: string) {
  const tier = await counters(ticketTypeId);

  const active = await prisma.holdItem.aggregate({
    where: { ticketTypeId, hold: { status: "ACTIVE" } },
    _sum: { quantity: true },
  });
  const consumed = await prisma.holdItem.aggregate({
    where: { ticketTypeId, hold: { status: "CONSUMED" } },
    _sum: { quantity: true },
  });

  expect(tier.quantityHeld, "quantityHeld must equal the sum of ACTIVE holds").toBe(
    active._sum.quantity ?? 0
  );
  expect(tier.quantitySold, "quantitySold must equal the sum of CONSUMED holds").toBe(
    consumed._sum.quantity ?? 0
  );
  expect(
    tier.quantityHeld + tier.quantitySold,
    "held + sold must never exceed total — this is the oversell condition"
  ).toBeLessThanOrEqual(tier.quantityTotal);
  expect(tier.quantityHeld).toBeGreaterThanOrEqual(0);
  expect(tier.quantitySold).toBeGreaterThanOrEqual(0);
  return tier;
}

/** A promise plus its resolver, for pinning a transaction open from outside it. */
function gate() {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
}

/**
 * Run `body` with the *next* `prisma.$queryRaw` call — and only that one — failing, then
 * restore. Every reap statement goes through `$queryRaw`; nothing else in `takeHold` or
 * `getAvailability` does, so this targets the reap precisely and leaves the rest of the call
 * running against the real database.
 */
async function withFailingReap<T>(error: Error, body: () => Promise<T>): Promise<T> {
  return withOneShotFailure("$queryRaw", error, body);
}

/** Same idea one level up: the next interactive transaction fails, the retry does not. */
async function withFailingTransaction<T>(error: Error, body: () => Promise<T>): Promise<T> {
  return withOneShotFailure("$transaction", error, body);
}

/**
 * Swap one client method for a version that fails its first call and then delegates to the
 * real one, for the duration of `body`.
 *
 * Hand-rolled rather than `vi.spyOn`: the Prisma client is a Proxy, and `mockRestore()` leaves
 * the method undefined on it rather than putting the original back.
 */
async function withOneShotFailure<T>(
  method: "$queryRaw" | "$transaction",
  error: Error,
  body: () => Promise<T>
): Promise<T> {
  type Callable = (...args: unknown[]) => unknown;
  const patchable = prisma as unknown as Record<string, Callable>;
  const original = patchable[method];
  let armed = true;

  patchable[method] = (...args: unknown[]) => {
    if (armed) {
      armed = false;
      throw error;
    }
    return original.apply(prisma, args);
  };

  try {
    return await body();
  } finally {
    patchable[method] = original;
  }
}

/** A Postgres deadlock as Prisma surfaces it for a raw query: P2010 carrying 40P01 in meta. */
function deadlockError() {
  return new Prisma.PrismaClientKnownRequestError("Raw query failed", {
    code: "P2010",
    clientVersion: "test",
    meta: { code: "40P01", message: "deadlock detected" },
  });
}

/**
 * Bulk-create `count` already-expired one-seat holds on a tier, with matching counters.
 *
 * Written as three raw statements rather than a `takeHold` loop because the point of the test
 * that uses it is a backlog *larger than* `REAP_BATCH_LIMIT`, and `takeHold` reaps inline —
 * a loop would release each hold as it created the next one, and 600 round trips would dominate
 * the suite's runtime anyway.
 */
async function seedExpiredBacklog(
  eventId: string,
  ticketTypeId: string,
  count: number,
  expiredMinutesAgo: number
) {
  const marker = `${TAG}-bulk-${Math.random().toString(36).slice(2, 10)}`;
  await prisma.$executeRaw`
    INSERT INTO "Hold" ("id", "eventId", "status", "expiresAt", "createdAt")
    SELECT ${marker}::text || '-' || gs::text,
           ${eventId}::text,
           'ACTIVE'::"HoldStatus",
           now() - (${expiredMinutesAgo}::int * interval '1 minute'),
           now()
    FROM generate_series(1, ${count}::int) AS gs
  `;
  await prisma.$executeRaw`
    INSERT INTO "HoldItem" ("id", "holdId", "ticketTypeId", "quantity")
    SELECT h."id" || '-item', h."id", ${ticketTypeId}::text, 1
    FROM "Hold" h
    WHERE h."id" LIKE ${`${marker}-%`}::text
  `;
  // The counter has to move with the ledger or the fixture is itself the corruption the other
  // tests are about. This is a test file, so it may write the counter directly; the structural
  // test that forbids it only walks `src/`.
  await prisma.$executeRaw`
    UPDATE "TicketType" SET "quantityHeld" = "quantityHeld" + ${count}::int
    WHERE "id" = ${ticketTypeId}::text
  `;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures for the void path (`releaseSoldSeats`)
// ─────────────────────────────────────────────────────────────────────────────

type VoidResult = Awaited<ReturnType<typeof import("@/lib/inventory").releaseSoldSeats>>;

type TicketSpec = {
  /** Index into the created tiers. Defaults to tier 0. */
  tier?: number;
  status?: "ISSUED" | "REFUNDED" | "VOIDED";
  checkedIn?: boolean;
};

function uniqueRef() {
  return `EF-${TAG.slice(-6).toUpperCase()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

/**
 * A paid order with minted tickets, and tier counters that agree with them.
 *
 * Tickets are written directly rather than through `takeHold` → `consumeHold` because the
 * subject here is the *void* statement, and building 10 sold seats through the hold path would
 * make every test depend on two other primitives to reach its own precondition.
 *
 * **The counter is set to match the tickets that were actually minted.** A fixture that mints a
 * non-`ISSUED` ticket without moving `quantitySold` to match *is itself* the corruption these
 * tests exist to detect, and would fail the ledger assertion for the wrong reason — the trap
 * `tests/e2e/ticket-wallet.spec.ts:126` (which mints a `REFUNDED` ticket) has to avoid too.
 * `quantitySold` counts every seat still sold, i.e. every ticket that is not `REFUNDED`, which
 * is exactly the quantity `releaseSoldSeats` decrements against.
 */
async function makeSoldEvent(
  specs: TicketSpec[],
  opts: { tiers?: number; quantityTotal?: number } = {}
) {
  const tierCount = opts.tiers ?? 1;
  const total = opts.quantityTotal ?? Math.max(50, specs.length * 2);
  const { eventId, tierIds } = await makeEvent(
    Array.from({ length: tierCount }, () => ({ quantityTotal: total, maxPerOrder: 100 }))
  );

  const order = await prisma.order.create({
    data: {
      orgId,
      eventId,
      reference: uniqueRef(),
      status: "PAID",
      buyerName: "Refund Buyer",
      buyerEmail: "refund@example.com",
      subtotalPaise: 50_000,
      totalPaise: 50_000,
      paidAt: new Date(),
    },
    select: { id: true },
  });

  const ticketIds: string[] = [];
  for (const [i, spec] of specs.entries()) {
    const suffix = `${Math.random().toString(36).slice(2, 10)}${i}`;
    const created = await prisma.ticket.create({
      data: {
        orgId,
        eventId,
        orderId: order.id,
        ticketTypeId: tierIds[spec.tier ?? 0],
        token: `${TAG}-tok-${suffix}`,
        code: `${TAG}-${suffix}`.toUpperCase(),
        attendeeName: `Attendee ${i + 1}`,
        status: spec.status ?? "ISSUED",
        checkedInAt: spec.checkedIn ? new Date() : null,
        checkInSource: spec.checkedIn ? "scanner" : null,
      },
      select: { id: true },
    });
    ticketIds.push(created.id);
  }

  for (const [i, tierId] of tierIds.entries()) {
    const sold = specs.filter(
      (s) => (s.tier ?? 0) === i && (s.status ?? "ISSUED") !== "REFUNDED"
    ).length;
    await prisma.$executeRaw`
      UPDATE "TicketType" SET "quantitySold" = ${sold}::int WHERE "id" = ${tierId}::text
    `;
  }

  return { eventId, tierIds, tierId: tierIds[0], orderId: order.id, ticketIds };
}

/**
 * The ledger check for the void path, and the assertion that actually matters.
 *
 * `expectConsistent` cannot be reused here: it defines `quantitySold` as the sum of CONSUMED
 * holds, and a refund deliberately drives `quantitySold` *below* that — the hold stays CONSUMED
 * for ever, the ticket is what became void. So the sold ledger is recounted from the tickets
 * themselves.
 *
 * This is the check that catches a counter which drifted while the return value still looked
 * right, which is precisely the class of bug a double or missing decrement produces.
 */
async function expectSoldLedger(ticketTypeId: string) {
  const tier = await counters(ticketTypeId);
  const stillSold = await prisma.ticket.count({
    where: { ticketTypeId, status: { not: "REFUNDED" } },
  });

  expect(
    tier.quantitySold,
    "quantitySold must equal the number of tickets that are still sold"
  ).toBe(stillSold);
  expect(tier.quantitySold, "quantitySold must never go negative").toBeGreaterThanOrEqual(0);
  expect(
    tier.quantityHeld + tier.quantitySold,
    "held + sold must never exceed total — this is the oversell condition"
  ).toBeLessThanOrEqual(tier.quantityTotal);
  return tier;
}

/**
 * The invariants `releaseSoldSeats` promises about its own return value, on a healthy fixture.
 * Asserted on every result of every call rather than only on the interesting one, because a
 * loser's return value is exactly where a miscount would hide.
 */
function expectVoidCoherent(r: VoidResult) {
  expect(r.ticketsVoided, "voidedTicketIds is authoritative for ticketsVoided").toBe(
    r.voidedTicketIds.length
  );
  expect(r.seatsReturned, "one ticket is one seat").toBe(r.ticketsVoided);
  expect(
    r.tiersClamped,
    "a clamp on a healthy fixture is a corruption alarm, not an acceptable outcome"
  ).toBe(0);
  expect(new Set(r.voidedTicketIds).size, "no id may be reported voided twice").toBe(
    r.voidedTicketIds.length
  );
  expect(r.skipped.filter((s) => s.reason === "UNRESOLVED"), "UNRESOLVED is unreachable").toEqual(
    []
  );
}

/**
 * Fail the whole body if anything reaches `$queryRaw`. Used to prove the empty-list path issues
 * no statement at all — "no rows changed" alone would also be satisfied by a query that ran and
 * happened to match nothing, and the failure mode being guarded here (an empty `IN ()` widening
 * to "void everything") is one where the statement running at all is the bug.
 */
async function withQueryRawBanned<T>(body: () => Promise<T>): Promise<T> {
  type Callable = (...args: unknown[]) => unknown;
  const patchable = prisma as unknown as Record<string, Callable>;
  const original = patchable.$queryRaw;
  patchable.$queryRaw = () => {
    throw new Error("BANNED: releaseSoldSeats issued a statement for an empty request");
  };
  try {
    return await body();
  } finally {
    patchable.$queryRaw = original;
  }
}

/**
 * Open the Prisma connection pool before a concurrency test fires.
 *
 * Without this the 50 callers contend for *connections* before they ever contend for a row:
 * Prisma opens pool connections lazily, so the first caller can finish its whole statement
 * while the fiftieth is still waiting to be handed a socket, and the test then passes because
 * the calls quietly serialised rather than because the latch worked.
 *
 * Measured against this cluster with a read-then-write stand-in for `releaseSoldSeats`:
 * unwarmed, 1 caller won and the counter landed on the correct value by luck; warmed and
 * released from a barrier, 16 callers won and the counter reached -150. The race is real, and
 * this is what makes the test face it.
 */
async function warmPool(connections = 25) {
  // `pg_sleep` returns `void`, which Prisma cannot deserialize — cast it. The sleep is what
  // forces the pool to actually open N sockets instead of serving N queries down one.
  await Promise.all(
    Array.from(
      { length: connections },
      () => prisma.$queryRaw<{ warm: string }[]>`SELECT pg_sleep(0.05)::text AS warm`
    )
  );
}

/**
 * The check-in conditional UPDATE exactly as CLAUDE.md and BLUEPRINT §4.3 specify it.
 *
 * `POST /api/tickets/[id]/checkin` is phase S2 and does not exist yet, but the *predicate* is
 * what `releaseSoldSeats` races against, and the race is real today: `voidTicketsSql` carries
 * `checkedInAt IS NULL` specifically so a scan landing mid-refund wins. Returns whether the
 * check-in took effect.
 */
async function checkInTicket(ticketId: string): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE "Ticket"
    SET "checkedInAt" = now(), "checkInSource" = 'scanner', "updatedAt" = now()
    WHERE "id" = ${ticketId}
      AND "checkedInAt" IS NULL
      AND "status" = 'ISSUED'::"TicketStatus"
  `;
  return affected === 1;
}

// ─────────────────────────────────────────────────────────────────────────────

describe.skipIf(!RAW_DATABASE_URL)("inventory (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    inv = await import("@/lib/inventory");

    // Neon suspends idle compute; the first statement of a run can take ~25s or fail outright.
    // Retried explicitly rather than hidden behind a longer timeout, so a genuinely unreachable
    // database still fails loudly.
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
  }, 120_000);

  afterAll(async () => {
    // One delete; every fixture row hangs off the org by an ON DELETE CASCADE FK.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 1. The headline test
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "50 concurrent holds on a 10-seat tier: exactly 10 succeed, 40 are refused",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      // The 50 callers must contend on the tier row, not on connection acquisition — see
      // `warmPool`. Unwarmed, the pool holds 1 backend when the burst starts and the early
      // callers finish before the late ones are handed a socket.
      await warmPool();
      const results = await Promise.all(
        Array.from({ length: 50 }, () =>
          inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 1 }] })
        )
      );

      const ok = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);

      expect(ok).toHaveLength(10);
      expect(failed).toHaveLength(40);
      for (const f of failed) {
        if (f.ok) continue;
        expect(f.reason).toBe("SOLD_OUT");
      }

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(10);
      expect(tier.quantitySold).toBe(0);

      // Ten distinct holds, not one hold counted ten times.
      const holds = await prisma.hold.count({ where: { eventId, status: "ACTIVE" } });
      expect(holds).toBe(10);
    },
    180_000
  );

  it(
    "50 concurrent multi-seat holds cannot round past the boundary",
    async () => {
      // 10 seats, 3 per hold. 3 must win, 47 must lose, and the 10th seat must stay unsold
      // rather than being shaved off by a partial hold.
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      await warmPool();
      const results = await Promise.all(
        Array.from({ length: 50 }, () =>
          inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 3 }] })
        )
      );

      expect(results.filter((r) => r.ok)).toHaveLength(3);
      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(9);
    },
    180_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Expiry restores availability exactly once
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "an expired hold is reaped exactly once, even by two concurrent reapers",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 4 }],
        ttlMinutes: -1, // already expired
      });
      expect(held.ok).toBe(true);
      expect((await counters(tierId)).quantityHeld).toBe(4);

      // Two reapers at once. If both decremented, quantityHeld would be -4 and the CHECK
      // constraint would have aborted one of them; if the guard were merely "read then write"
      // it would land on 0 by luck sometimes and on -4 the rest of the time.
      await warmPool(2);
      const [a, b] = await Promise.all([
        inv.reapExpiredHolds({ eventIds: [eventId] }),
        inv.reapExpiredHolds({ eventIds: [eventId] }),
      ]);

      expect(
        a.holdsReleased + b.holdsReleased,
        "the hold must be claimed by exactly one of the two reapers"
      ).toBe(1);

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(0);

      // A third and fourth sweep must be a pure no-op.
      const again = await inv.reapExpiredHolds({ eventIds: [eventId] });
      expect(again.holdsReleased).toBe(0);
      expect((await counters(tierId)).quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "eight concurrent reapers over many expired holds release each one exactly once",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 60 }]);
      const [tierId] = tierIds;

      for (let i = 0; i < 12; i++) {
        const r = await inv.takeHold({
          eventId,
          items: [{ ticketTypeId: tierId, quantity: 2 }],
        });
        expect(r.ok).toBe(true);
      }
      expect((await counters(tierId)).quantityHeld).toBe(24);
      await expireHolds(eventId);

      await warmPool(8);
      const sweeps = await Promise.all(
        Array.from({ length: 8 }, () => inv.reapExpiredHolds({ eventIds: [eventId] }))
      );
      const total = sweeps.reduce((n, s) => n + s.holdsReleased, 0);
      expect(total, "12 holds, released once each across 8 racing sweeps").toBe(12);

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(0);
    },
    180_000
  );

  it(
    "getAvailability reaps inline — release-on-read, not release-on-cron",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 10 }],
        ttlMinutes: -1,
      });
      // The raw row still says sold out; nothing has run the cron.
      expect((await counters(tierId)).quantityHeld).toBe(10);

      const availability = await inv.getAvailability({ eventId });
      expect(availability?.reaped.holdsReleased).toBe(1);
      expect(availability?.tiers[0].quantityAvailable).toBe(10);
      expect(availability?.tiers[0].onSale).toBe(true);
      await expectConsistent(tierId);
    },
    120_000
  );

  it(
    "takeHold reaps inline, so an expired hold never causes a false sold-out",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 5 }]);
      const [tierId] = tierIds;

      await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 5 }],
        ttlMinutes: -1,
      });

      const second = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 5 }],
      });
      expect(second.ok, "the expired hold's seats must be reclaimed by the hold attempt").toBe(
        true
      );

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(5);
    },
    120_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 3. consumeHold idempotency
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "consumeHold twice converts once",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 3 }],
      });
      expect(held.ok).toBe(true);
      if (!held.ok) return;

      const first = await inv.consumeHold(held.hold.id);
      expect(first.ok).toBe(true);
      if (first.ok) expect(first.alreadyConsumed).toBe(false);

      const second = await inv.consumeHold(held.hold.id);
      expect(second.ok).toBe(true);
      if (second.ok) expect(second.alreadyConsumed).toBe(true);

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(0);
      expect(tier.quantitySold).toBe(3);
    },
    120_000
  );

  it(
    "two concurrent consumeHold calls convert once — the duplicate-webhook case",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 4 }],
      });
      if (!held.ok) throw new Error("fixture hold failed");

      await warmPool(2);
      const [a, b] = await Promise.all([
        inv.consumeHold(held.hold.id),
        inv.consumeHold(held.hold.id),
      ]);
      expect(a.ok && b.ok).toBe(true);

      const tier = await expectConsistent(tierId);
      expect(tier.quantitySold).toBe(4);
      expect(tier.quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "consumeHold runs inside a caller-supplied transaction and rolls back with it",
    async () => {
      // Phase 5's shape: markOrderPaid() mints tickets, flips the order and consumes the hold in
      // one transaction. If the mint throws, the conversion must not survive.
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
      });
      if (!held.ok) throw new Error("fixture hold failed");

      await expect(
        prisma.$transaction(async (tx) => {
          const r = await inv.consumeHold(held.hold.id, tx);
          expect(r.ok).toBe(true);
          throw new Error("simulated ticket-mint failure");
        })
      ).rejects.toThrow("simulated ticket-mint failure");

      const tier = await expectConsistent(tierId);
      expect(tier.quantitySold, "the conversion must have rolled back with the caller").toBe(0);
      expect(tier.quantityHeld).toBe(2);

      const hold = await prisma.hold.findUniqueOrThrow({ where: { id: held.hold.id } });
      expect(hold.status).toBe("ACTIVE");
    },
    120_000
  );

  it(
    "a reaped hold cannot be consumed — its seats already went back on sale",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
        ttlMinutes: -1,
      });
      if (!held.ok) throw new Error("fixture hold failed");

      await inv.reapExpiredHolds({ eventIds: [eventId] });

      const consumed = await inv.consumeHold(held.hold.id);
      expect(consumed.ok).toBe(false);
      if (!consumed.ok) expect(consumed.reason).toBe("HOLD_EXPIRED");

      const tier = await expectConsistent(tierId);
      expect(tier.quantitySold).toBe(0);
      expect(tier.quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "an expired-but-unreaped hold is still consumable — the seats were never returned",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
        ttlMinutes: -1,
      });
      if (!held.ok) throw new Error("fixture hold failed");

      // Payment lands a moment after the TTL but before any reader reaped it. quantityHeld
      // still counts those seats, so held → sold is exact and cannot oversell.
      const consumed = await inv.consumeHold(held.hold.id);
      expect(consumed.ok).toBe(true);

      const tier = await expectConsistent(tierId);
      expect(tier.quantitySold).toBe(2);
      expect(tier.quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "consume racing reap on the same expired hold resolves to exactly one outcome",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 6 }],
        ttlMinutes: -1,
      });
      if (!held.ok) throw new Error("fixture hold failed");

      await warmPool(2);
      const [consumed, reaped] = await Promise.all([
        inv.consumeHold(held.hold.id),
        inv.reapExpiredHolds({ eventIds: [eventId] }),
      ]);

      // Exactly one of the two transitions happened; both is the oversell.
      const consumeWon = consumed.ok && !consumed.alreadyConsumed;
      expect(consumeWon !== (reaped.holdsReleased === 1)).toBe(true);

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld + tier.quantitySold).toBe(consumeWon ? 6 : 0);
    },
    120_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 4. releaseHold idempotency
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "releaseHold is idempotent, sequentially and concurrently",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 5 }],
      });
      if (!held.ok) throw new Error("fixture hold failed");

      await warmPool(3);
      const [a, b, c] = await Promise.all([
        inv.releaseHold(held.hold.id),
        inv.releaseHold(held.hold.id),
        inv.releaseHold(held.hold.id),
      ]);
      expect(
        [a, b, c].filter((r) => r.released),
        "exactly one of three concurrent releases may decrement"
      ).toHaveLength(1);

      const fourth = await inv.releaseHold(held.hold.id);
      expect(fourth.released).toBe(false);
      expect(fourth.status).toBe("RELEASED");

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "releasing an unknown hold is a no-op, not an error",
    async () => {
      const result = await inv.releaseHold("does-not-exist");
      expect(result.released).toBe(false);
      expect(result.found).toBe(false);
      expect(result.status).toBe("MISSING");
    },
    60_000
  );

  it(
    "releaseHold refuses a CONSUMED hold — those seats are sold, not held",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 3 }],
      });
      if (!held.ok) throw new Error("fixture hold failed");
      await inv.consumeHold(held.hold.id);

      const released = await inv.releaseHold(held.hold.id);
      expect(released.released).toBe(false);
      expect(released.status).toBe("CONSUMED");

      const tier = await expectConsistent(tierId);
      expect(tier.quantitySold).toBe(3);
      expect(tier.quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "releaseHoldForOrder resolves through the unique orderId",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const order = await prisma.order.create({
        data: {
          orgId,
          eventId,
          reference: `EF-${TAG.slice(-6).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          buyerName: "Test Buyer",
          buyerEmail: "buyer@example.com",
          subtotalPaise: 50_000,
          totalPaise: 50_000,
        },
        select: { id: true },
      });

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
        orderId: order.id,
      });
      if (!held.ok) throw new Error("fixture hold failed");

      const released = await inv.releaseHoldForOrder(order.id);
      expect(released.released).toBe(true);
      expect(released.seatsReturned).toBe(2);

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(0);
    },
    120_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Multi-tier holds are all-or-nothing
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "multi-tier hold is all-or-nothing: the first tier's seats are not left held",
    async () => {
      // `takeHold` locks tiers in ascending id order, so exhausting whichever tier sorts second
      // guarantees the first tier's UPDATE succeeds before the second one fails. That is the
      // interleaving this test is about — the case a compensating decrement would have to clean
      // up, and where a missed compensation leaks seats until the TTL.
      //
      // Both tiers are created with 10 and 2 seats; which id sorts first is up to cuid, so the
      // fixture is chosen after sorting rather than assumed.
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 10, maxPerOrder: 10 },
        { quantityTotal: 10, maxPerOrder: 10 },
      ]);
      const [firstTier, secondTier] = [...tierIds].sort();
      await prisma.ticketType.update({
        where: { id: secondTier },
        data: { quantityTotal: 2 },
      });

      // Exhaust whichever tier sorts second, so the *second* statement in the loop fails.
      const filler = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: secondTier, quantity: 2 }],
      });
      expect(filler.ok).toBe(true);
      const secondBefore = await counters(secondTier);

      const attempt = await inv.takeHold({
        eventId,
        items: [
          { ticketTypeId: firstTier, quantity: 3 },
          { ticketTypeId: secondTier, quantity: 1 },
        ],
      });

      expect(attempt.ok).toBe(false);
      if (!attempt.ok) {
        expect(attempt.reason).toBe("SOLD_OUT");
        expect(attempt.ticketTypeId).toBe(secondTier);
      }

      const first = await expectConsistent(firstTier);
      expect(
        first.quantityHeld,
        "the first tier must not be left holding seats for a hold that failed"
      ).toBe(0);

      const second = await expectConsistent(secondTier);
      expect(second.quantityHeld).toBe(secondBefore.quantityHeld);

      // And no orphan Hold / HoldItem rows survived the rollback.
      const holds = await prisma.hold.count({ where: { eventId } });
      expect(holds, "only the filler hold may exist").toBe(1);
    },
    120_000
  );

  it(
    "a multi-tier hold that succeeds holds every tier",
    async () => {
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 10 },
        { quantityTotal: 10 },
      ]);

      const held = await inv.takeHold({
        eventId,
        items: [
          { ticketTypeId: tierIds[0], quantity: 2 },
          { ticketTypeId: tierIds[1], quantity: 3 },
        ],
      });
      expect(held.ok).toBe(true);

      expect((await expectConsistent(tierIds[0])).quantityHeld).toBe(2);
      expect((await expectConsistent(tierIds[1])).quantityHeld).toBe(3);
    },
    120_000
  );

  it(
    "duplicate tier lines are summed, so maxPerOrder applies to the total",
    async () => {
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 20, maxPerOrder: 4 },
      ]);
      const [tierId] = tierIds;

      const attempt = await inv.takeHold({
        eventId,
        items: [
          { ticketTypeId: tierId, quantity: 3 },
          { ticketTypeId: tierId, quantity: 3 },
        ],
      });
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) expect(attempt.reason).toBe("ABOVE_MAX_PER_ORDER");
      expect((await expectConsistent(tierId)).quantityHeld).toBe(0);
    },
    120_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 6. Policy rules
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "a hold cannot exceed maxPerOrder or fall below minPerOrder",
    async () => {
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 100, minPerOrder: 2, maxPerOrder: 4 },
      ]);
      const [tierId] = tierIds;

      const tooMany = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 5 }],
      });
      expect(tooMany.ok).toBe(false);
      if (!tooMany.ok) expect(tooMany.reason).toBe("ABOVE_MAX_PER_ORDER");

      const tooFew = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(tooFew.ok).toBe(false);
      if (!tooFew.ok) expect(tooFew.reason).toBe("BELOW_MIN_PER_ORDER");

      const zero = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 0 }],
      });
      expect(zero.ok).toBe(false);
      if (!zero.ok) expect(zero.reason).toBe("INVALID_QUANTITY");

      const negative = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: -3 }],
      });
      expect(negative.ok).toBe(false);

      const fractional = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1.5 }],
      });
      expect(fractional.ok).toBe(false);

      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld, "no refused hold may have touched the counter").toBe(0);
    },
    120_000
  );

  it(
    "a closed sale window cannot be held open, even with seats left",
    async () => {
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 100, salesEndAt: new Date(Date.now() - 60_000) },
      ]);
      const [tierId] = tierIds;

      const attempt = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) expect(attempt.reason).toBe("SALES_ENDED");
      expect((await expectConsistent(tierId)).quantityHeld).toBe(0);
    },
    120_000
  );

  it(
    "a sale window that has not opened, an archived tier and a draft event all refuse",
    async () => {
      const notYet = await makeEvent([
        { quantityTotal: 50, salesStartAt: new Date(Date.now() + 86_400_000) },
      ]);
      const a = await inv.takeHold({
        eventId: notYet.eventId,
        items: [{ ticketTypeId: notYet.tierIds[0], quantity: 1 }],
      });
      expect(a.ok).toBe(false);
      if (!a.ok) expect(a.reason).toBe("SALES_NOT_STARTED");

      const archived = await makeEvent([
        { quantityTotal: 50, archivedAt: new Date(Date.now() - 1000) },
      ]);
      const b = await inv.takeHold({
        eventId: archived.eventId,
        items: [{ ticketTypeId: archived.tierIds[0], quantity: 1 }],
      });
      expect(b.ok).toBe(false);
      if (!b.ok) expect(b.reason).toBe("TIER_ARCHIVED");

      const draft = await makeEvent([{ quantityTotal: 50 }], { status: "DRAFT" });
      const c = await inv.takeHold({
        eventId: draft.eventId,
        items: [{ ticketTypeId: draft.tierIds[0], quantity: 1 }],
      });
      expect(c.ok).toBe(false);
      if (!c.ok) expect(c.reason).toBe("EVENT_NOT_PUBLISHED");

      const over = await makeEvent([{ quantityTotal: 50 }], {
        endsAt: new Date(Date.now() - 86_400_000),
      });
      const d = await inv.takeHold({
        eventId: over.eventId,
        items: [{ ticketTypeId: over.tierIds[0], quantity: 1 }],
      });
      expect(d.ok).toBe(false);
      if (!d.ok) expect(d.reason).toBe("EVENT_ENDED");

      for (const t of [notYet, archived, draft, over]) {
        expect((await counters(t.tierIds[0])).quantityHeld).toBe(0);
      }
    },
    180_000
  );

  it(
    "a tier from another event cannot be held through this event",
    async () => {
      const a = await makeEvent([{ quantityTotal: 10 }]);
      const b = await makeEvent([{ quantityTotal: 10 }]);

      const attempt = await inv.takeHold({
        eventId: a.eventId,
        items: [{ ticketTypeId: b.tierIds[0], quantity: 1 }],
      });
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) expect(attempt.reason).toBe("TIER_NOT_FOUND");
      expect((await counters(b.tierIds[0])).quantityHeld).toBe(0);
    },
    120_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Reap racing hold — the interleaving that would oversell
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "reaping while holds are being taken never oversells",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      // Fill the tier with already-expired holds, so every reaper has something to return at
      // exactly the moment every buyer is trying to take it.
      for (let i = 0; i < 10; i++) {
        const r = await inv.takeHold({
          eventId,
          items: [{ ticketTypeId: tierId, quantity: 1 }],
        });
        expect(r.ok).toBe(true);
      }
      expect((await counters(tierId)).quantityHeld).toBe(10);
      await expireHolds(eventId);

      const work: Promise<unknown>[] = [];
      for (let i = 0; i < 30; i++) {
        work.push(
          inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 1 }] })
        );
        if (i % 3 === 0) work.push(inv.reapExpiredHolds({ eventIds: [eventId] }));
      }
      // 40 queued callers against a pool of 25 — warm the whole pool so the buyers and the
      // reapers interleave on the row instead of queueing for sockets.
      await warmPool();
      await Promise.all(work);

      // The ledger check is the assertion that matters: quantityHeld must equal the seats
      // actually held by ACTIVE holds, and the total must never exceed capacity. A double
      // release would show up as quantityHeld below the ledger and would already have let an
      // eleventh buyer in.
      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBeLessThanOrEqual(10);

      // Nothing expired is still counted as held.
      const staleActive = await prisma.hold.count({
        where: { eventId, status: "ACTIVE", expiresAt: { lt: new Date() } },
      });
      expect(staleActive).toBe(0);
    },
    240_000
  );

  it(
    "holds, releases, consumes and reaps all racing at once keep the ledger exact",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 40, maxPerOrder: 3 }]);
      const [tierId] = tierIds;

      const holdIds: string[] = [];
      for (let i = 0; i < 15; i++) {
        const r = await inv.takeHold({
          eventId,
          items: [{ ticketTypeId: tierId, quantity: 2 }],
        });
        if (r.ok) holdIds.push(r.hold.id);
      }
      // Half the holds are past their TTL, so reaps, releases and consumes all have live work
      // to contend over on the same rows at the same time.
      await expireHolds(
        eventId,
        holdIds.filter((_, i) => i % 2 === 0)
      );

      const work: Promise<unknown>[] = [];
      for (const [i, id] of holdIds.entries()) {
        if (i % 3 === 0) work.push(inv.consumeHold(id));
        if (i % 3 === 1) work.push(inv.releaseHold(id));
        work.push(inv.reapExpiredHolds({ eventIds: [eventId] }));
        work.push(
          inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 1 }] })
        );
      }
      await warmPool();
      await Promise.all(work);

      await expectConsistent(tierId);
    },
    240_000
  );

  it(
    "closing the sale window mid-rush stops holds without stranding seats",
    async () => {
      // The pre-check in `takeHold` reads the window, then the conditional UPDATE re-checks it.
      // Closing the window while 40 buyers are mid-flight exercises the gap between the two.
      // Whatever the interleaving, the ledger must be exact and nothing may be held after the
      // window is definitively shut.
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 200, maxPerOrder: 1, salesEndAt: new Date(Date.now() + 3600_000) },
      ]);
      const [tierId] = tierIds;

      const work: Promise<unknown>[] = Array.from({ length: 40 }, () =>
        inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 1 }] })
      );
      work.push(
        prisma.ticketType.update({
          where: { id: tierId },
          data: { salesEndAt: new Date(Date.now() - 1000) },
        })
      );
      // Unwarmed, the window-closing update lands while most buyers are still waiting for a
      // socket, so the gap between the pre-check and the conditional UPDATE never gets exercised.
      await warmPool();
      await Promise.all(work);

      await expectConsistent(tierId);

      // The window is unambiguously closed now; nothing further may be held.
      const after = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(after.ok).toBe(false);
      if (!after.ok) expect(after.reason).toBe("SALES_ENDED");
    },
    240_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 8. Blast radius — one corrupt tier must not wedge anything (finding 1)
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "a corrupt tier cannot wedge the reaper, its own event, or an unrelated event",
    async () => {
      // The corruption is real, not mocked: `TicketType_quantity_check` only forbids negative
      // and over-capacity counters, so *lowering* `quantityHeld` below the seats its own ACTIVE
      // holds account for is a write Postgres accepts. Before the clamp, the reap's unguarded
      // `quantityHeld - qty` then drove the row negative, the CHECK aborted the statement, and
      // because the statement carries up to REAP_BATCH_LIMIT holds the abort took every
      // unrelated hold in the batch with it — permanently, because the poisoned hold was never
      // claimed and so never left the candidate set.
      const poisoned = await makeEvent([{ quantityTotal: 10 }, { quantityTotal: 10 }]);
      const [badTier, goodTier] = poisoned.tierIds;
      const innocent = await makeEvent([{ quantityTotal: 10 }]);

      const bad = await inv.takeHold({
        eventId: poisoned.eventId,
        items: [{ ticketTypeId: badTier, quantity: 5 }],
        ttlMinutes: -1,
      });
      expect(bad.ok).toBe(true);
      const other = await inv.takeHold({
        eventId: innocent.eventId,
        items: [{ ticketTypeId: innocent.tierIds[0], quantity: 2 }],
        ttlMinutes: -1,
      });
      expect(other.ok).toBe(true);

      await prisma.$executeRaw`
        UPDATE "TicketType" SET "quantityHeld" = 2 WHERE "id" = ${badTier}
      `;

      // One batch spanning both events. This is the call that threw 23514 before the fix, and
      // kept throwing on every retry for ever after.
      const reaped = await inv.reapExpiredHolds({
        eventIds: [poisoned.eventId, innocent.eventId],
      });
      expect(reaped.holdsReleased, "both holds must leave ACTIVE").toBe(2);
      expect(
        reaped.tiersClamped,
        "the clamp must be reported, not silent — healing corruption quietly is its own bug"
      ).toBe(1);

      // Cross-event isolation: the innocent event's seats came back.
      const innocentTier = await expectConsistent(innocent.tierIds[0]);
      expect(innocentTier.quantityHeld).toBe(0);

      // The poisoned tier is clamped at 0 rather than negative. Clamping can only ever return
      // *fewer* seats than the ledger claims, so it cannot oversell.
      const bads = await expectConsistent(badTier);
      expect(bads.quantityHeld).toBe(0);

      // And the primary path on the poisoned event is alive: before the fix, `takeHold` and
      // `getAvailability` both re-ran the failing reap inline and 500'd on every request.
      const buy = await inv.takeHold({
        eventId: poisoned.eventId,
        items: [{ ticketTypeId: goodTier, quantity: 1 }],
      });
      expect(buy.ok, "a buyer on a healthy tier must not pay for another tier's corruption").toBe(
        true
      );
      const availability = await inv.getAvailability({ eventId: poisoned.eventId });
      expect(availability?.reaped.failed).toBe(false);
      await expectConsistent(goodTier);
    },
    180_000
  );

  it(
    "an inline reap failure degrades to staleness, never to a 500 for the buyer",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const stale = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 4 }],
        ttlMinutes: -1,
      });
      expect(stale.ok).toBe(true);

      // The read still answers. It answers with *stale* numbers — the expired hold's four
      // seats still read as held — which is the only safe direction to be wrong in.
      const availability = await withFailingReap(new Error("simulated reap failure"), () =>
        inv.getAvailability({ eventId })
      );
      expect(availability, "a failed backstop must not fail the read").not.toBeNull();
      expect(availability?.reaped.failed).toBe(true);
      expect(availability?.reaped.holdsReleased).toBe(0);
      expect(availability?.tiers[0].quantityHeld).toBe(4);
      expect(availability?.tiers[0].quantityAvailable).toBe(6);

      // Six seats are genuinely free even without the reap, so the hold must succeed rather
      // than throw. Staleness costs availability; it must never cost correctness.
      const buy = await withFailingReap(new Error("simulated reap failure"), () =>
        inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 6 }] })
      );
      expect(buy.ok, "a broken backstop must not take the primary path with it").toBe(true);

      // With the reap working again the stale seats come back, and the ledger is exact.
      const reaped = await inv.reapExpiredHolds({ eventIds: [eventId] });
      expect(reaped.holdsReleased).toBe(1);
      expect(reaped.failed).toBe(false);
      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(6);
    },
    180_000
  );

  it(
    "the cron sweep isolates one event's failure from another event's holds",
    async () => {
      const first = await makeEvent([{ quantityTotal: 10 }]);
      const second = await makeEvent([{ quantityTotal: 10 }]);

      const a = await inv.takeHold({
        eventId: first.eventId,
        items: [{ ticketTypeId: first.tierIds[0], quantity: 3 }],
        ttlMinutes: -1,
      });
      expect(a.ok).toBe(true);
      const b = await inv.takeHold({
        eventId: second.eventId,
        items: [{ ticketTypeId: second.tierIds[0], quantity: 4 }],
        ttlMinutes: -1,
      });
      expect(b.ok).toBe(true);

      // The sweep visits events oldest-expiry-first, so backdating `first` makes it the batch
      // the injected failure lands on.
      await prisma.hold.updateMany({
        where: { eventId: first.eventId, status: "ACTIVE" },
        data: { expiresAt: new Date(Date.now() - 3_600_000) },
      });

      const sweep = await withFailingReap(new Error("simulated batch failure"), () =>
        inv.sweepExpiredHolds({ eventIds: [first.eventId, second.eventId] })
      );

      expect(sweep.eventsSwept).toBe(2);
      expect(sweep.eventsFailed, "the first event's batch must fail on its own").toBe(1);
      expect(
        sweep.holdsReleased,
        "the second event's hold must be reaped despite the first event's failure"
      ).toBe(1);

      expect((await counters(first.tierIds[0])).quantityHeld).toBe(3);
      expect((await expectConsistent(second.tierIds[0])).quantityHeld).toBe(0);

      // Nothing permanent: the next sweep picks the failed event straight back up.
      const retry = await inv.sweepExpiredHolds({ eventIds: [first.eventId] });
      expect(retry.eventsFailed).toBe(0);
      expect(retry.holdsReleased).toBe(1);
      expect((await expectConsistent(first.tierIds[0])).quantityHeld).toBe(0);
    },
    180_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 9. Fairness — a sibling tier's backlog must not starve a tier (finding 3)
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "a sibling tier's backlog above REAP_BATCH_LIMIT cannot starve a tier's own reap",
    async () => {
      // Tier B has more expired holds than one batch can carry, and older ones, so an
      // event-wide `ORDER BY expiresAt ASC LIMIT REAP_BATCH_LIMIT` spends its entire budget on
      // B and never reaches A. Before the fix the buyer on A — a tier that is 100% free — got
      // a 409 "Not enough tickets left", with the attached availability payload reporting 0.
      const backlog = inv.REAP_BATCH_LIMIT + 100;
      const { eventId, tierIds } = await makeEvent([
        { quantityTotal: 10 },
        { quantityTotal: backlog },
      ]);
      const [tierA, tierB] = tierIds;

      await seedExpiredBacklog(eventId, tierB, backlog, 120);
      await seedExpiredBacklog(eventId, tierA, 10, 60);

      expect((await expectConsistent(tierA)).quantityHeld).toBe(10);
      expect((await expectConsistent(tierB)).quantityHeld).toBe(backlog);

      const attempt = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierA, quantity: 1 }],
      });
      expect(
        attempt.ok,
        "a backlog on a sibling tier must not produce a spurious SOLD_OUT"
      ).toBe(true);

      const a = await expectConsistent(tierA);
      expect(a.quantityHeld, "tier A's ten expired holds were reaped, then one seat taken").toBe(
        1
      );

      // The proof that the reap was *scoped* and not merely lucky: tier B's backlog is
      // untouched, so this attempt did not spend the batch on somebody else's tier.
      expect((await expectConsistent(tierB)).quantityHeld).toBe(backlog);

      // Single-tier availability reads are scoped the same way.
      const tierAvailability = await inv.getTierAvailability(tierA);
      expect(tierAvailability?.quantityAvailable).toBe(9);
      expect((await counters(tierB)).quantityHeld).toBe(backlog);
    },
    300_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 10. The bounded 40P01 retry (previously untested)
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "a deadlocked reap is retried once and succeeds, in both error shapes Prisma uses",
    async () => {
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const first = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 3 }],
        ttlMinutes: -1,
      });
      expect(first.ok).toBe(true);

      // Shape 1: the message carries the SQLSTATE.
      const reapedA = await withFailingReap(
        new Error("deadlock detected (SQLSTATE 40P01)"),
        () => inv.reapExpiredHolds({ eventIds: [eventId] })
      );
      expect(reapedA.holdsReleased, "the retry must have run the statement for real").toBe(1);
      expect((await expectConsistent(tierId)).quantityHeld).toBe(0);

      // Shape 2: P2010 with 40P01 in `meta`.
      const second = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
        ttlMinutes: -1,
      });
      expect(second.ok).toBe(true);
      const reapedB = await withFailingReap(deadlockError(), () =>
        inv.reapExpiredHolds({ eventIds: [eventId] })
      );
      expect(reapedB.holdsReleased).toBe(1);
      expect((await expectConsistent(tierId)).quantityHeld).toBe(0);

      // A non-deadlock error is *not* retried and *not* swallowed — `reapExpiredHolds` still
      // throws; only the inline wrapper degrades.
      const third = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
        ttlMinutes: -1,
      });
      expect(third.ok).toBe(true);
      await withFailingReap(new Error("not a deadlock"), async () => {
        await expect(inv.reapExpiredHolds({ eventIds: [eventId] })).rejects.toThrow(
          "not a deadlock"
        );
      });
      expect((await counters(tierId)).quantityHeld).toBe(1);
    },
    180_000
  );

  it(
    "a deadlocked takeHold is retried once rather than surfacing 40P01 to the buyer",
    async () => {
      // `takeHold` locks tiers in ascending id order across separate statements; the reap locks
      // them in scan order within one statement. Those coincide only because cuid ids are
      // timestamp-prefixed. The retry is insurance against the day that stops being true, and
      // it wraps the whole transaction, not the statement — a deadlock aborts the transaction,
      // so retrying one statement inside it would only earn "current transaction is aborted".
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await withFailingTransaction(deadlockError(), () =>
        inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 3 }] })
      );

      expect(held.ok, "a transient deadlock must not reach the buyer as a 500").toBe(true);
      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld, "the retry must take the seats exactly once").toBe(3);
    },
    180_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 11. consumeHold's lock window (finding 2) and its empty-hold hole (finding 4)
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "a caller transaction held open across a slow step blocks buyers but keeps the ledger exact",
    async () => {
      // Phase 5's hazard, reproduced: `consumeHold(holdId, tx)` takes the TicketType row lock
      // and the caller's transaction holds it until commit, so anything slow placed *after* the
      // conversion inside that transaction stalls every buyer on the tier. The doc at
      // `consumeHold` and BLUEPRINT.md §4.2 turn that into a constraint on phase 5; this test
      // pins the shape, which nothing else covered — the existing caller-tx test is
      // single-threaded and the chaos test calls `consumeHold` without a `tx`.
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 4 }],
      });
      if (!held.ok) throw new Error("fixture hold failed");

      // Warmed *before* the payment transaction opens, and deliberately not later: the stall
      // being measured has to be the tier row lock, not five buyers opening sockets. Warming
      // inside the measured window would inflate `elapsedMs` and turn the assertion below into
      // a tautology.
      await warmPool(6);

      // `locked` opens once the conversion has taken the tier row lock; `slowStep` stands in for
      // minting, PDF rendering or email — the work that must not sit inside the transaction.
      const locked = gate();
      const slowStep = gate();

      const payment = prisma.$transaction(
        async (tx) => {
          const converted = await inv.consumeHold(held.hold.id, tx);
          expect(converted.ok).toBe(true);
          locked.open();
          await slowStep.closed;
        },
        { maxWait: 20_000, timeout: 30_000 }
      );

      await locked.closed;
      const startedAt = Date.now();
      const buyers = Array.from({ length: 5 }, () =>
        inv.takeHold({ eventId, items: [{ ticketTypeId: tierId, quantity: 1 }] })
      );
      const timer = setTimeout(() => slowStep.open(), 1_500);

      const results = await Promise.all(buyers);
      const elapsedMs = Date.now() - startedAt;
      clearTimeout(timer);
      await payment;

      // The stall is the finding. Asserted so the constraint in the doc has a fact behind it:
      // if the lock window is ever genuinely reduced this fails, and the doc, BLUEPRINT.md §4.2
      // and this expectation should be revised together rather than one of them drifting.
      expect(
        elapsedMs,
        "concurrent takeHolds are blocked for the whole open caller transaction"
      ).toBeGreaterThan(750);

      // …and the ledger is exact anyway, which is the part that must never depend on timing.
      for (const r of results) expect(r.ok).toBe(true);
      const tier = await expectConsistent(tierId);
      expect(tier.quantitySold).toBe(4);
      expect(tier.quantityHeld).toBe(5);
      expect(tier.quantityHeld + tier.quantitySold).toBeLessThanOrEqual(tier.quantityTotal);
    },
    180_000
  );

  it(
    "consumeHold refuses a hold with no items instead of reporting a mint of nothing",
    async () => {
      // Reachable today only through a `TicketType` hard delete, which cascades `HoldItem`
      // away; nothing in `src/` hard-deletes a tier (the tiers route archives). Latent, but it
      // is the one hole in "exactly one caller decrements": exactly one *claims*, and before
      // this fix it could decrement zero and still return `{ ok: true }`. Phase 5 would have
      // minted zero tickets against a paid order and been told it succeeded.
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const held = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 5 }],
      });
      if (!held.ok) throw new Error("fixture hold failed");

      await prisma.holdItem.deleteMany({ where: { holdId: held.hold.id } });

      const consumed = await inv.consumeHold(held.hold.id);
      expect(consumed.ok, "a success return that converted nothing must be impossible").toBe(
        false
      );
      if (!consumed.ok) expect(consumed.reason).toBe("HOLD_EMPTY");

      // Nothing moved, and the hold is left where it was for an operator to look at.
      const after = await counters(tierId);
      expect(after.quantitySold).toBe(0);
      expect(after.quantityHeld).toBe(5);
      const hold = await prisma.hold.findUniqueOrThrow({ where: { id: held.hold.id } });
      expect(hold.status).toBe("ACTIVE");

      // The reap, by contrast, *must* still claim it — refusing would leave it ACTIVE in the
      // `ORDER BY expiresAt ASC LIMIT` candidate set for ever, which is finding 1 all over
      // again. It returns no seats, and says so.
      await expireHolds(eventId);
      const reaped = await inv.reapExpiredHolds({ eventIds: [eventId] });
      expect(reaped.holdsReleased).toBe(1);
      expect(reaped.seatsReturned).toBe(0);
      expect(
        reaped.holdsWithoutItems,
        "the condition must be counted, not silently absorbed"
      ).toBe(1);

      // The five seats stay stranded, because they were stranded before this call ran: the
      // corruption is the missing HoldItem rows, not anything the reap did.
      expect((await counters(tierId)).quantityHeld).toBe(5);
      const again = await inv.reapExpiredHolds({ eventIds: [eventId] });
      expect(again.holdsReleased).toBe(0);
    },
    180_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 12. Duplicate orderId is a refusal, not an exception (finding 5)
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "a duplicate orderId is refused with a reason, not thrown as P2002",
    async () => {
      // `Hold.orderId` is @unique, so a double-submit or a retry after a network timeout hits
      // it. Left to escape, `withApiErrors` maps P2002 to 409 "That value is already taken" —
      // true, and useless to a buyer. `takeHold` documents that it never throws for an ordinary
      // refusal, and this is one.
      const { eventId, tierIds } = await makeEvent([{ quantityTotal: 10 }]);
      const [tierId] = tierIds;

      const order = await prisma.order.create({
        data: {
          orgId,
          eventId,
          reference: `EF-${TAG.slice(-6).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          buyerName: "Test Buyer",
          buyerEmail: "buyer@example.com",
          subtotalPaise: 50_000,
          totalPaise: 50_000,
        },
        select: { id: true },
      });

      const first = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
        orderId: order.id,
      });
      expect(first.ok).toBe(true);

      const second = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
        orderId: order.id,
      });
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.reason).toBe("DUPLICATE_ORDER");
        expect(second.message).not.toMatch(/already taken/i);
        expect(second.availability.length).toBeGreaterThan(0);
      }

      // No seats leak: `hold.create` is the first statement in the transaction, so the conflict
      // aborts before any counter moves.
      const tier = await expectConsistent(tierId);
      expect(tier.quantityHeld).toBe(2);
      expect(await prisma.hold.count({ where: { eventId } })).toBe(1);
    },
    180_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // 13. releaseSoldSeats — the refund void path (R1 gate)
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "R1 GATE: 50 concurrent releaseSoldSeats over the same 10 tickets void exactly 10",
    async () => {
      // The gate condition from PLAN-REFUNDS-SCANNER.md R1, and the reason this file exists.
      // `quantitySold` had exactly one writer before this primitive landed; a second writer
      // that can double-decrement puts seats on sale that are still someone's ticket.
      const { tierId, ticketIds } = await makeSoldEvent(
        Array.from({ length: 10 }, () => ({})),
        { quantityTotal: 20 }
      );

      expect((await counters(tierId)).quantitySold, "fixture precondition").toBe(10);

      // The callers must contend on the ticket rows, not on connection setup — see `warmPool`.
      await warmPool();
      const results = await Promise.all(
        Array.from({ length: 50 }, () => inv.releaseSoldSeats(ticketIds))
      );

      for (const r of results) expectVoidCoherent(r);

      const totalVoided = results.reduce((n, r) => n + r.ticketsVoided, 0);
      const totalSeats = results.reduce((n, r) => n + r.seatsReturned, 0);
      expect(totalVoided, "exactly 10 tickets may be voided across 50 racing callers").toBe(10);
      expect(totalSeats, "exactly 10 seats may be returned").toBe(10);

      // Every id voided once and only once, across the whole set of callers.
      const claimed = results.flatMap((r) => r.voidedTicketIds);
      expect(claimed).toHaveLength(10);
      expect(new Set(claimed).size, "no ticket may be claimed by two callers").toBe(10);
      expect([...new Set(claimed)].sort()).toEqual([...ticketIds].sort());

      // The implementer's ASSUMPTION, asserted rather than trusted: the claim is one statement
      // over all 10 ids, so the first caller to take the row locks claims all of them and the
      // other 49 find every ticket already REFUNDED.
      const winners = results.filter((r) => r.ticketsVoided > 0);
      expect(winners, "one statement over all 10 ids means a single winner").toHaveLength(1);
      expect(winners[0].ticketsVoided).toBe(10);
      expect(winners[0].tiersTouched).toBe(1);

      const losers = results.filter((r) => r.ticketsVoided === 0);
      expect(losers).toHaveLength(49);
      for (const l of losers) {
        expect(l.alreadyVoided, "every loser reports all 10 as already voided").toBe(10);
        expect(l.seatsReturned, "a loser moves no counter").toBe(0);
        expect(l.tiersTouched).toBe(0);
        expect(l.checkedIn).toBe(0);
        expect(l.notFound).toBe(0);
        expect(l.voidedTicketIds).toEqual([]);
      }

      // THE LEDGER. The return value above can be exactly right while the counter has drifted;
      // this is the assertion that catches that, and it is the point of the whole test.
      const tier = await expectSoldLedger(tierId);
      expect(tier.quantitySold, "quantitySold must have moved by exactly 10").toBe(0);

      const refunded = await prisma.ticket.count({
        where: { id: { in: ticketIds }, status: "REFUNDED" },
      });
      expect(refunded, "all 10 tickets are void in the database, not just in the return").toBe(10);
    },
    240_000
  );

  it(
    "50 concurrent voids skip a checked-in ticket even while racing for the rest",
    async () => {
      // The same race, but the batch is not uniformly claimable. A checked-in attendee is
      // inside the venue; voiding their ticket returns a seat that is genuinely occupied, and
      // under concurrency is exactly where a predicate evaluated in a pre-read instead of in
      // the statement would leak.
      const { tierId, ticketIds } = await makeSoldEvent(
        [
          ...Array.from({ length: 7 }, () => ({})),
          { checkedIn: true },
          { checkedIn: true },
          { status: "REFUNDED" as const },
        ],
        { quantityTotal: 20 }
      );
      const [checkedA, checkedB] = [ticketIds[7], ticketIds[8]];
      const alreadyGone = ticketIds[9];

      // 9 tickets are not REFUNDED, so the fixture starts at 9 sold.
      expect((await counters(tierId)).quantitySold).toBe(9);

      await warmPool();
      const results = await Promise.all(
        Array.from({ length: 50 }, () => inv.releaseSoldSeats(ticketIds))
      );
      for (const r of results) expectVoidCoherent(r);

      expect(
        results.reduce((n, r) => n + r.ticketsVoided, 0),
        "only the 7 plain ISSUED tickets are voidable"
      ).toBe(7);

      for (const r of results) {
        // Whatever this caller won, the two checked-in tickets are always refused as
        // CHECKED_IN — never voided, and never reported as ALREADY_VOIDED.
        expect(r.voidedTicketIds).not.toContain(checkedA);
        expect(r.voidedTicketIds).not.toContain(checkedB);
        expect(r.checkedIn, "both checked-in tickets are reported every time").toBe(2);
        const reasons = new Map(r.skipped.map((s) => [s.ticketId, s.reason]));
        expect(reasons.get(checkedA)).toBe("CHECKED_IN");
        expect(reasons.get(checkedB)).toBe("CHECKED_IN");
        expect(reasons.get(alreadyGone)).toBe("ALREADY_VOIDED");
      }

      const survivors = await prisma.ticket.findMany({
        where: { id: { in: [checkedA, checkedB] } },
        select: { status: true, checkedInAt: true },
      });
      for (const s of survivors) {
        expect(s.status, "a checked-in ticket is never voided").toBe("ISSUED");
        expect(s.checkedInAt).not.toBeNull();
      }

      const tier = await expectSoldLedger(tierId);
      expect(tier.quantitySold, "9 sold minus the 7 voidable ones").toBe(2);
    },
    240_000
  );

  it(
    "a void racing a check-in on the same ticket resolves to exactly one winner",
    async () => {
      // The doc claims a scan landing between a caller's eligibility check and its refund loses
      // or wins cleanly, never both — because `checkedInAt IS NULL` is evaluated against the row
      // version Postgres locks rather than in a pre-read. Both outcomes are acceptable; "both
      // happened" is a person inside the venue whose seat was put back on sale.
      let voidWins = 0;
      let scanWins = 0;
      await warmPool(4);

      for (let round = 0; round < 12; round++) {
        const { tierId, ticketIds } = await makeSoldEvent([{}]);
        const [ticketId] = ticketIds;

        const [voided, scanned] = await Promise.all([
          inv.releaseSoldSeats([ticketId]),
          checkInTicket(ticketId),
        ]);

        const ticket = await prisma.ticket.findUniqueOrThrow({
          where: { id: ticketId },
          select: { status: true, checkedInAt: true },
        });

        expect(
          voided.ticketsVoided === 1 !== scanned,
          "exactly one of {void, check-in} may take effect on one ticket"
        ).toBe(true);

        if (voided.ticketsVoided === 1) {
          voidWins++;
          expect(ticket.status).toBe("REFUNDED");
          expect(ticket.checkedInAt, "a voided ticket was never checked in").toBeNull();
        } else {
          scanWins++;
          expect(ticket.status).toBe("ISSUED");
          expect(ticket.checkedInAt).not.toBeNull();
          expect(voided.checkedIn).toBe(1);
          expect(voided.skipped[0]?.reason).toBe("CHECKED_IN");
        }

        // The ledger holds under either outcome: a scanned ticket keeps its seat sold, a
        // voided one gives it back.
        await expectSoldLedger(tierId);
      }

      // Not an assertion about which side wins — only that the loop exercised the path at all.
      expect(voidWins + scanWins).toBe(12);
    },
    240_000
  );

  it(
    "classification is status-first: checked in AND already void reports ALREADY_VOIDED",
    async () => {
      // These are different product outcomes and the API depends on telling them apart.
      // Reporting a ticket that is already refunded as CHECKED_IN would tell the organizer to
      // retry something that is already done.
      const { tierId, ticketIds } = await makeSoldEvent([
        { status: "REFUNDED", checkedIn: true },
        { status: "VOIDED", checkedIn: true },
        { status: "VOIDED" },
        { checkedIn: true },
        {},
      ]);
      const [refundedAndScanned, voidedAndScanned, voidedOnly, scannedOnly, plain] = ticketIds;

      const result = await inv.releaseSoldSeats([...ticketIds, "no-such-ticket-id"]);
      expectVoidCoherent(result);

      expect(result.ticketsVoided, "only the plain ISSUED ticket is voidable").toBe(1);
      expect(result.voidedTicketIds).toEqual([plain]);

      const reasons = new Map(result.skipped.map((s) => [s.ticketId, s.reason]));
      expect(reasons.get(refundedAndScanned), "status wins over check-in").toBe("ALREADY_VOIDED");
      expect(reasons.get(voidedAndScanned), "status wins over check-in").toBe("ALREADY_VOIDED");
      expect(reasons.get(voidedOnly)).toBe("ALREADY_VOIDED");
      expect(reasons.get(scannedOnly)).toBe("CHECKED_IN");
      expect(reasons.get("no-such-ticket-id")).toBe("NOT_FOUND");

      expect(result.alreadyVoided).toBe(3);
      expect(result.checkedIn).toBe(1);
      expect(result.notFound).toBe(1);

      // A `VOIDED` ticket is not `REFUNDED`, so its seat stays sold — the fixture counted it
      // and the void left it alone.
      const tier = await expectSoldLedger(tierId);
      expect(tier.quantitySold, "4 sold at the start, minus the one plain ticket").toBe(3);
    },
    120_000
  );

  it(
    "a replayed void claims nothing and moves no counter",
    async () => {
      // Idempotency, sequentially: the retry endpoint, the double-clicked dashboard button and
      // the drain cron racing a webhook all land here.
      const { tierId, ticketIds } = await makeSoldEvent(
        Array.from({ length: 4 }, () => ({}))
      );
      const target = ticketIds.slice(0, 3);

      const first = await inv.releaseSoldSeats(target);
      expectVoidCoherent(first);
      expect(first.ticketsVoided).toBe(3);
      expect(first.seatsReturned).toBe(3);
      expect(first.tiersTouched).toBe(1);
      expect(first.alreadyVoided).toBe(0);
      expect([...first.voidedTicketIds].sort()).toEqual([...target].sort());
      expect((await expectSoldLedger(tierId)).quantitySold).toBe(1);

      for (let replay = 0; replay < 3; replay++) {
        const again = await inv.releaseSoldSeats(target);
        expectVoidCoherent(again);
        expect(again.ticketsVoided, "a replay claims nothing").toBe(0);
        expect(again.seatsReturned).toBe(0);
        expect(again.tiersTouched).toBe(0);
        expect(again.voidedTicketIds).toEqual([]);
        expect(again.alreadyVoided, "and reports the tickets as already voided").toBe(3);
        expect(
          (await expectSoldLedger(tierId)).quantitySold,
          "the counter moved once, not once per replay"
        ).toBe(1);
      }

      // Duplicated ids inside one request are deduplicated, not counted twice.
      const dupes = await inv.releaseSoldSeats([
        ticketIds[3],
        ticketIds[3],
        ticketIds[3],
      ]);
      expectVoidCoherent(dupes);
      expect(dupes.ticketsVoided).toBe(1);
      expect(dupes.voidedTicketIds).toEqual([ticketIds[3]]);
      expect((await expectSoldLedger(tierId)).quantitySold).toBe(0);
    },
    180_000
  );

  it(
    "an empty ticket list is a no-op that issues no statement — not 'void everything'",
    async () => {
      // The goodwill-refund path (`ticketIds: []`, money back but the ticket stays valid).
      // Getting this wrong would void an entire event, so it is asserted two ways: no statement
      // is issued at all, and nothing in the database moved.
      const { tierId, ticketIds } = await makeSoldEvent(
        Array.from({ length: 3 }, () => ({}))
      );

      for (const empty of [[], ["", ""], [""]]) {
        const result = await withQueryRawBanned(() => inv.releaseSoldSeats(empty));
        expectVoidCoherent(result);
        expect(result.ticketsVoided).toBe(0);
        expect(result.seatsReturned).toBe(0);
        expect(result.tiersTouched).toBe(0);
        expect(result.alreadyVoided).toBe(0);
        expect(result.checkedIn).toBe(0);
        expect(result.notFound).toBe(0);
        expect(result.voidedTicketIds).toEqual([]);
        expect(result.skipped).toEqual([]);
      }

      const stillIssued = await prisma.ticket.count({
        where: { id: { in: ticketIds }, status: "ISSUED" },
      });
      expect(stillIssued, "an empty request must not touch a single ticket").toBe(3);
      expect((await expectSoldLedger(tierId)).quantitySold).toBe(3);
    },
    120_000
  );

  it(
    "a batch above VOID_BATCH_LIMIT throws instead of taking an unbounded lock",
    async () => {
      expect(inv.VOID_BATCH_LIMIT).toBe(500);

      const overLimit = Array.from({ length: inv.VOID_BATCH_LIMIT + 1 }, (_, i) => `ghost-${i}`);
      await expect(inv.releaseSoldSeats(overLimit)).rejects.toThrow(/VOID_BATCH_LIMIT/);

      // The limit is on *deduplicated* ids, so a request that is only nominally over it is fine.
      const paddedWithDupes = [
        ...Array.from({ length: inv.VOID_BATCH_LIMIT }, (_, i) => `ghost-${i}`),
        "ghost-0",
        "ghost-1",
      ];
      const atLimit = await inv.releaseSoldSeats(paddedWithDupes);
      expect(atLimit.ticketsVoided).toBe(0);
      expect(atLimit.notFound).toBe(inv.VOID_BATCH_LIMIT);

      // And the throw is a refusal, not a partial write: a real ticket named in an over-limit
      // request must survive untouched.
      const { tierId, ticketIds } = await makeSoldEvent([{}]);
      await expect(
        inv.releaseSoldSeats([...overLimit, ticketIds[0]])
      ).rejects.toThrow(/VOID_BATCH_LIMIT/);
      expect(
        (await prisma.ticket.findUniqueOrThrow({ where: { id: ticketIds[0] } })).status
      ).toBe("ISSUED");
      expect((await expectSoldLedger(tierId)).quantitySold).toBe(1);
    },
    180_000
  );

  it(
    "a void spanning two tiers decrements each by its own count",
    async () => {
      const { tierIds, ticketIds } = await makeSoldEvent(
        [
          { tier: 0 },
          { tier: 0 },
          { tier: 0 },
          { tier: 1 },
          { tier: 1 },
        ],
        { tiers: 2 }
      );
      const [tierA, tierB] = tierIds;
      expect((await counters(tierA)).quantitySold).toBe(3);
      expect((await counters(tierB)).quantitySold).toBe(2);

      // Two from tier A, one from tier B.
      const result = await inv.releaseSoldSeats([ticketIds[0], ticketIds[1], ticketIds[3]]);
      expectVoidCoherent(result);
      expect(result.ticketsVoided).toBe(3);
      expect(result.seatsReturned).toBe(3);
      expect(result.tiersTouched, "both tiers were decremented").toBe(2);

      expect((await expectSoldLedger(tierA)).quantitySold).toBe(1);
      expect((await expectSoldLedger(tierB)).quantitySold).toBe(1);
    },
    120_000
  );

  it(
    "releaseSoldSeats inside a caller transaction rolls back with it",
    async () => {
      // `voidAndQueueRefund()` commits the void, the `Order.refundedPaise` bump and the PENDING
      // `Refund` row in one transaction. If the refund insert fails, the tickets must come back
      // — otherwise the seat is void with no refund row to drive the money.
      const { tierId, ticketIds } = await makeSoldEvent(
        Array.from({ length: 3 }, () => ({}))
      );

      await expect(
        prisma.$transaction(async (tx) => {
          const r = await inv.releaseSoldSeats(ticketIds, tx);
          expect(r.ticketsVoided).toBe(3);
          throw new Error("simulated Refund insert failure");
        })
      ).rejects.toThrow("simulated Refund insert failure");

      const tier = await expectSoldLedger(tierId);
      expect(tier.quantitySold, "the void must have rolled back with the caller").toBe(3);
      expect(
        await prisma.ticket.count({ where: { id: { in: ticketIds }, status: "ISSUED" } })
      ).toBe(3);

      // …and the tickets are still voidable afterwards, so the rollback left no latch stuck.
      const retry = await inv.releaseSoldSeats(ticketIds);
      expectVoidCoherent(retry);
      expect(retry.ticketsVoided).toBe(3);
      expect((await expectSoldLedger(tierId)).quantitySold).toBe(0);
    },
    180_000
  );

  it(
    "overlapping concurrent voids across many tickets keep the ledger exact",
    async () => {
      // Adversarial shape: 20 tickets, 50 callers, each naming a different overlapping subset,
      // so callers contend on some rows and not others rather than all racing for one batch.
      // Whatever the interleaving, each ticket may be voided by exactly one caller.
      const { tierId, ticketIds } = await makeSoldEvent(
        Array.from({ length: 20 }, () => ({})),
        { quantityTotal: 40 }
      );

      const requests = Array.from({ length: 50 }, (_, i) => {
        const start = (i * 3) % ticketIds.length;
        return ticketIds.slice(start, start + 7);
      });

      await warmPool();
      const results = await Promise.all(requests.map((ids) => inv.releaseSoldSeats(ids)));
      for (const r of results) expectVoidCoherent(r);

      const claimed = results.flatMap((r) => r.voidedTicketIds);
      const requested = new Set(requests.flat());
      expect(
        new Set(claimed).size,
        "every id claimed at most once across all 50 callers"
      ).toBe(claimed.length);
      expect(
        new Set(claimed),
        "and every requested id was claimed exactly once by somebody"
      ).toEqual(requested);

      const totalSeats = results.reduce((n, r) => n + r.seatsReturned, 0);
      expect(totalSeats).toBe(claimed.length);

      const tier = await expectSoldLedger(tierId);
      expect(tier.quantitySold).toBe(ticketIds.length - claimed.length);
    },
    240_000
  );

  it(
    "a tier whose quantitySold is already corrupt clamps at zero and reports it",
    async () => {
      // The counterpart to section 8's reap test, and the reason `tiersClamped` is not dead
      // code. The corruption is real, not mocked: `TicketType_quantity_check` permits lowering
      // `quantitySold`, so a tier can be driven below the ISSUED tickets it owns. Without the
      // clamp the decrement drives the row negative, the CHECK aborts the statement, and the
      // whole refund batch — including unrelated tickets — is refused permanently.
      const { tierIds, ticketIds } = await makeSoldEvent(
        [{ tier: 0 }, { tier: 0 }, { tier: 0 }, { tier: 1 }, { tier: 1 }],
        { tiers: 2 }
      );
      const [badTier, goodTier] = tierIds;

      await prisma.$executeRaw`
        UPDATE "TicketType" SET "quantitySold" = 1 WHERE "id" = ${badTier}
      `;

      // One batch spanning both tiers: the corrupt one must not refuse the healthy one's void.
      const result = await inv.releaseSoldSeats(ticketIds);

      expect(result.ticketsVoided, "every ticket is still voided").toBe(5);
      expect(result.seatsReturned).toBe(5);
      expect(result.tiersTouched).toBe(2);
      expect(
        result.tiersClamped,
        "the clamp must be counted — silently healing corruption is its own failure mode"
      ).toBe(1);

      // Clamped at 0 rather than driven to -2. Clamping returns *fewer* seats than the ledger
      // claims, never more, so it cannot oversell.
      const bad = await counters(badTier);
      expect(bad.quantitySold).toBe(0);
      expect(bad.quantitySold).toBeGreaterThanOrEqual(0);

      // The healthy tier in the same batch was decremented normally.
      expect((await expectSoldLedger(goodTier)).quantitySold).toBe(0);
    },
    180_000
  );

  it(
    "voided seats go back on sale and can be bought again",
    async () => {
      // The end-to-end point of the primitive: a refund is only a refund if the seat is
      // actually sellable afterwards. Asserted through `takeHold`, not by reading the counter.
      const { eventId, tierId, ticketIds } = await makeSoldEvent(
        Array.from({ length: 5 }, () => ({})),
        { quantityTotal: 5 }
      );

      const soldOut = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(soldOut.ok, "the fixture starts genuinely sold out").toBe(false);
      if (!soldOut.ok) expect(soldOut.reason).toBe("SOLD_OUT");

      const voided = await inv.releaseSoldSeats(ticketIds.slice(0, 2));
      expectVoidCoherent(voided);
      expect(voided.ticketsVoided).toBe(2);

      const available = await inv.getTierAvailability(tierId);
      expect(available?.quantityAvailable).toBe(2);
      expect(available?.onSale).toBe(true);

      const rebought = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 2 }],
      });
      expect(rebought.ok, "the returned seats must be genuinely sellable").toBe(true);

      const third = await inv.takeHold({
        eventId,
        items: [{ ticketTypeId: tierId, quantity: 1 }],
      });
      expect(third.ok, "and only the returned seats — not one more").toBe(false);

      const tier = await expectSoldLedger(tierId);
      expect(tier.quantitySold).toBe(3);
      expect(tier.quantityHeld).toBe(2);
      expect(tier.quantityHeld + tier.quantitySold).toBe(5);
    },
    180_000
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Structural guarantees — no database required, so these also run in CI
// ─────────────────────────────────────────────────────────────────────────────

describe("inventory — structural guarantees", () => {
  /**
   * BUILD-PLAN.md §4 phase 3, gate condition 3: the three counters are written in exactly one
   * file. Automated here rather than left to a grep somebody has to remember to run, because
   * this is the invariant every later phase is most likely to break by accident — a route
   * handler "just" nudging `quantitySold` after a refund is the obvious next mistake.
   */
  it("quantityHeld and quantitySold are assigned only in src/lib/inventory.ts", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join, relative, sep } = await import("node:path");

    const root = join(process.cwd(), "src");
    const files: string[] = [];
    (function walk(dir: string) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
    })(root);

    // Writes, not reads. Two vectors, because they look nothing alike:
    //
    //   SQL      `SET "quantityHeld" = …`     — an `=` that is not a comparison. `>=` and `<=`
    //                                           are excluded, which is what lets the tiers
    //                                           route's WHERE-clause capacity guard through.
    //   Prisma   `data: { quantitySold: { increment: n } }` or `: 0`
    //                                         — the likelier accidental vector, and invisible
    //                                           to the `=` rule. Object-literal *reads* in the
    //                                           DTO mappers (`quantitySold: tier.quantitySold`)
    //                                           and `select: { quantitySold: true }` do not
    //                                           match either pattern.
    const writes = [
      /"?(quantityHeld|quantitySold)"?\s*(?<![<>!=])=(?!=)/,
      // The lookbehind keeps a ternary out of it: `tier.quantityHeld : 0` is a read.
      /(?<![.\w])(quantityHeld|quantitySold)\s*:\s*(\{|\d)/,
    ];
    const offenders = files.filter((file) => {
      const rel = relative(root, file).split(sep).join("/");
      if (rel === "lib/inventory.ts") return false;
      return readFileSync(file, "utf8")
        .split("\n")
        .some(
          (line) =>
            !line.trimStart().startsWith("//") &&
            !line.trimStart().startsWith("*") &&
            writes.some((re) => re.test(line))
        );
    });

    expect(
      offenders.map((f) => relative(root, f).split(sep).join("/")),
      "only src/lib/inventory.ts may write the inventory counters"
    ).toEqual([]);
  });

  /**
   * The conditional UPDATE is the whole concurrency design, so its predicates are asserted
   * directly. A future edit that drops the availability check, or "simplifies" the sale-window
   * guard back onto the pre-check alone, fails here instead of on sale day.
   */
  it("the hold statement carries every guard on the write, not only in the pre-check", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(process.cwd(), "src/lib/inventory.ts"), "utf8");

    expect(source).toContain(
      `t."quantityTotal" - t."quantitySold" - t."quantityHeld" >= `
    );
    expect(source).toContain(`t."archivedAt" IS NULL`);
    expect(source).toContain(`t."salesStartAt" IS NULL OR t."salesStartAt" <= now()`);
    expect(source).toContain(`t."salesEndAt" IS NULL OR t."salesEndAt" > now()`);
    expect(source).toContain(`e."status" = 'PUBLISHED'::"EventStatus"`);

    // Every seat return is gated on a one-shot Hold transition in the same statement.
    expect(source).toContain(`h."status" = 'ACTIVE'::"HoldStatus"`);

    // The void path's latch is the Ticket row, and both of its predicates must live in the
    // claim statement rather than in a pre-read. Behaviour proves they are enforced; only this
    // proves they are enforced *in the same statement as the decrement*, which is what makes
    // them hold under concurrency rather than merely under a sequential test.
    expect(source).toContain(`t."status" = 'ISSUED'::"TicketStatus"`);
    expect(source).toContain(`t."checkedInAt" IS NULL`);
    expect(source).toContain(`GREATEST(0, t."quantitySold"`);

    // The patterns BLUEPRINT.md §4.1 forbids. Comments are stripped first — the file
    // *describes* these mechanisms at length in order to explain why it does not use them.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/pg_advisory/i);
    expect(code).not.toMatch(/SERIALIZABLE/i);
    expect(code).not.toMatch(/FOR\s+UPDATE\b/i);
    expect(code).not.toMatch(/FOR\s+SHARE\b/i);
    expect(code).not.toMatch(/LOCK\s+TABLE/i);
  });

  it("the hold TTL comes from constants.ts and is not redeclared", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const source = readFileSync(join(process.cwd(), "src/lib/inventory.ts"), "utf8");

    expect(source).toContain(`import { HOLD_TTL_MINUTES } from "@/lib/constants"`);
    expect(source).not.toMatch(/^\s*(const|let|export const)\s+HOLD_TTL_MINUTES/m);
  });
});
