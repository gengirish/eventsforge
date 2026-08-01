import type { PrismaClient } from "@prisma/client";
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
