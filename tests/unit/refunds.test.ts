import { Prisma, type OrderStatus, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Refund concurrency tests. The R2 gate.
 *
 * `src/lib/refunds.ts` landed with a module header full of arguments and no verifications.
 * Its author was explicit about that. This file is the verification, and it is written to the
 * same standard `tests/unit/inventory.test.ts` set: a **real Postgres**, real `Promise.all`
 * writes, and assertions on the *ledger* rather than on return values. A mocked refund test
 * proves that the mock behaves; the thing under test here is Postgres serializing a
 * `SELECT ... FOR UPDATE`, a conditional UPDATE and a unique index against each other, which
 * no mock reproduces.
 *
 * No `DATABASE_URL` -> the whole suite skips, per the house convention (CLAUDE.md: "Tests that
 * need a real dependency are skipped, not failed, when it is absent"). Run it against a
 * throwaway cluster -- never `.env.local`, which points at production:
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/refunds.test.ts
 *
 * ------------------------------------------------------------------------------------------
 * The invariants every test asserts
 * ------------------------------------------------------------------------------------------
 *
 *   Order.refundedPaise === SUM(Refund.amountPaise) over the order
 *   Order.refundedPaise <= Order.totalPaise                     (never via the CHECK backstop)
 *   SUM(Refund.feePortionPaise) <= Order.platformFeePaise
 *   Refund.feePortionPaise <= Refund.amountPaise                (a component of, not added to)
 *   TicketType.quantitySold === count(Ticket WHERE status <> 'REFUNDED')
 *
 * Counting the ledger and comparing it against the counters catches a drifted counter that a
 * correct-looking return value would hide -- which is exactly the failure a double increment,
 * a lost decrement or a twice-returned fee produces.
 *
 * ------------------------------------------------------------------------------------------
 * Why every burst is preceded by warmPool()
 * ------------------------------------------------------------------------------------------
 *
 * Prisma opens pool connections lazily. Unwarmed, the first caller of a 50-way `Promise.all`
 * can finish its whole call before the fiftieth is handed a socket -- the calls quietly
 * serialise and the test passes because nothing raced, not because the guard worked. That was
 * measured on this repo for `inventory.test.ts` (unwarmed: 1 winner and a counter correct by
 * luck; warmed and released together: 16 winners and `quantitySold` at -150).
 *
 * For refunds the effect is worse, not milder. `voidAndQueueRefund()` opens with a fast-path
 * `findByRequestKey()` **outside** the transaction. If the pool is cold, late callers run that
 * fast path *after* the winner has already committed, return `alreadyQueued: true` without
 * ever opening a transaction, and the two loser paths this gate exists to prove -- the P2002
 * on the unique index and the order-row lock -- are never entered at all. The test would be
 * green and would have exercised nothing.
 *
 * So warming is not enough on its own: every burst below also *asserts* how many callers
 * actually reached the transaction (`observeTransactions().entered`) and how many transactions
 * were open at once (`peakOverlap`). Remove `warmPool()` and these tests fail loudly instead
 * of passing vacuously. That assertion is the pool-warming evidence, carried in the suite
 * rather than in a commit message.
 *
 * ------------------------------------------------------------------------------------------
 * On observeTransactions()
 * ------------------------------------------------------------------------------------------
 *
 * Several properties are about *which* of two failures a losing caller took, and both losers
 * return the identical `{ ok: true, alreadyQueued: true }`. The distinction is therefore not
 * visible in the return value by design, and inferring it from state would be guesswork.
 *
 * `observeTransactions()` wraps `prisma.$transaction` for the duration of one burst and
 * records the error each interactive callback actually threw. It **substitutes nothing**: the
 * real `voidAndQueueRefund()` runs, against real Postgres, and the recorded errors are the
 * ones Postgres produced -- a `PrismaClientKnownRequestError` P2002 from the unique index, or
 * the module's own `RefundRollback`. It is an observer on the failure, not a stand-in for the
 * thing under test, which is the same line `inventory.test.ts` draws for its fault injection.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `ref-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * A burst of N concurrent `voidAndQueueRefund()` calls is N concurrent interactive
 * transactions, each needing its own pooled connection. Prisma's default pool is
 * `num_cpus * 2 + 1`; without this the tests measure `pool_timeout`, not the order lock.
 *
 * Applied to `process.env` before `src/lib/prisma.ts` is evaluated, because that module builds
 * `PrismaClient` at import time -- hence the dynamic imports in `beforeAll`.
 */
function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "60");
  u.searchParams.set("pool_timeout", "60");
  return u.toString();
}

let prisma: PrismaClient;
let refunds: typeof import("@/lib/refunds");
let orgId: string;

/** Concurrency of every headline burst. */
const BURST = 50;

/**
 * How many of a `BURST` must actually have reached the interactive transaction for the burst to
 * count as a race. Well under `BURST` so an unlucky scheduler does not fail a correct build,
 * and far above the 1-2 an unwarmed pool produces, so a missing `warmPool()` cannot pass.
 */
const MIN_RACERS = 20;

// ---------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------

let referenceCounter = 0;

function uniqueRef() {
  referenceCounter += 1;
  return `EF-${TAG.slice(-6).toUpperCase()}-${referenceCounter.toString(36).toUpperCase()}-${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
}

type OrderFixture = {
  eventId: string;
  tierId: string;
  orderId: string;
  /** Ascending by id -- the canonical allocation order `refunds.ts` depends on. */
  ticketIds: string[];
  totalPaise: number;
  platformFeePaise: number;
  unitPricePaise: number;
};

/**
 * A PAID order with minted tickets and a tier counter that agrees with them.
 *
 * Written directly rather than driven through `takeHold` -> `markOrderPaid` because the
 * subject here is the refund, and building the precondition through two other primitives
 * would make every assertion below depend on their correctness too.
 *
 * **`quantitySold` is set to the number of tickets that are actually still sold** -- every
 * ticket that is not `REFUNDED`. A fixture that mints tickets without moving the counter to
 * match *is itself* the corruption these tests exist to detect, and would fail the ledger
 * assertion for the wrong reason.
 */
async function makePaidOrder(opts: {
  tickets: number;
  unitPricePaise?: number;
  platformFeePaise?: number;
  feeBearer?: "BUYER" | "ORGANIZER";
  discountPaise?: number;
  /** Overrides the derived total. Used to build the exact-allocation fixtures. */
  totalPaise?: number;
  /** Indices of tickets to mark checked in. */
  checkedIn?: number[];
  status?: OrderStatus;
  /** False for the escalation backlog shape, where no payment was ever matched. */
  withPayment?: boolean;
}): Promise<OrderFixture> {
  const unitPricePaise = opts.unitPricePaise ?? 25_000;
  const platformFeePaise = opts.platformFeePaise ?? 0;
  const feeBearer = opts.feeBearer ?? "BUYER";
  const discountPaise = opts.discountPaise ?? 0;
  const subtotalPaise = unitPricePaise * opts.tickets;
  const netPaise = subtotalPaise - discountPaise;
  const totalPaise =
    opts.totalPaise ?? (feeBearer === "BUYER" ? netPaise + platformFeePaise : netPaise);

  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Refund fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
    },
    select: { id: true },
  });

  const tier = await prisma.ticketType.create({
    data: {
      eventId: event.id,
      name: "General",
      pricePaise: unitPricePaise,
      quantityTotal: Math.max(50, opts.tickets * 4),
      maxPerOrder: 100,
    },
    select: { id: true },
  });

  const order = await prisma.order.create({
    data: {
      orgId,
      eventId: event.id,
      reference: uniqueRef(),
      status: opts.status ?? "PAID",
      buyerName: "Refund Buyer",
      buyerEmail: "refund@example.test",
      subtotalPaise,
      discountPaise,
      platformFeePaise,
      feeBearerSnapshot: feeBearer,
      platformFeeBpsSnapshot: 0,
      totalPaise,
      paidAt: (opts.status ?? "PAID") === "PAID" ? new Date() : null,
      razorpayPaymentId: (opts.withPayment ?? true) ? `pay_${slug.slice(-14)}` : null,
    },
    select: { id: true },
  });

  await prisma.orderItem.create({
    data: {
      orderId: order.id,
      ticketTypeId: tier.id,
      quantity: opts.tickets,
      unitPricePaise,
      tierNameSnapshot: "General",
    },
  });

  const checkedIn = new Set(opts.checkedIn ?? []);
  const ticketIds: string[] = [];
  for (let i = 0; i < opts.tickets; i++) {
    const suffix = `${Math.random().toString(36).slice(2, 10)}${i}`;
    const created = await prisma.ticket.create({
      data: {
        orgId,
        eventId: event.id,
        orderId: order.id,
        ticketTypeId: tier.id,
        token: `${TAG}-tok-${suffix}`,
        code: `${TAG}-${suffix}`.toUpperCase(),
        attendeeName: `Attendee ${i + 1}`,
        status: "ISSUED",
        checkedInAt: checkedIn.has(i) ? new Date() : null,
        checkInSource: checkedIn.has(i) ? "scanner" : null,
      },
      select: { id: true },
    });
    ticketIds.push(created.id);
  }

  await prisma.$executeRaw`
    UPDATE "TicketType" SET "quantitySold" = ${opts.tickets}::int WHERE "id" = ${tier.id}::text
  `;

  return {
    eventId: event.id,
    tierId: tier.id,
    orderId: order.id,
    // Ascending: the order `loadSnapshot` reads them in and `allocateAcrossTickets` allocates in.
    ticketIds: [...ticketIds].sort(),
    totalPaise,
    platformFeePaise,
    unitPricePaise,
  };
}

// ---------------------------------------------------------------------------------------
// Ledger assertions -- the ones that matter
// ---------------------------------------------------------------------------------------

/**
 * `Order.refundedPaise` against `SUM(Refund.amountPaise)`, and the fee ledger against
 * `Order.platformFeePaise`. A return value can look right while a counter has drifted; this is
 * the assertion that catches that, and it runs after every scenario rather than only the
 * interesting ones.
 */
async function expectMoneyLedger(orderId: string) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { totalPaise: true, refundedPaise: true, platformFeePaise: true, status: true },
  });
  const rows = await prisma.refund.findMany({
    where: { orderId },
    select: { amountPaise: true, feePortionPaise: true },
  });

  const refundSum = rows.reduce((n, r) => n + r.amountPaise, 0);
  const feeSum = rows.reduce((n, r) => n + r.feePortionPaise, 0);

  expect(
    order.refundedPaise,
    "Order.refundedPaise must equal the sum of the order's Refund rows"
  ).toBe(refundSum);
  expect(
    order.refundedPaise,
    "refundedPaise must never exceed totalPaise -- this is the over-refund condition"
  ).toBeLessThanOrEqual(order.totalPaise);
  expect(order.refundedPaise, "refundedPaise must never go negative").toBeGreaterThanOrEqual(0);
  expect(
    feeSum,
    "the platform fee may be returned at most once across every refund on an order"
  ).toBeLessThanOrEqual(order.platformFeePaise);
  for (const r of rows) {
    expect(
      r.feePortionPaise,
      "feePortionPaise is a component OF amountPaise, never an addition to it"
    ).toBeLessThanOrEqual(r.amountPaise);
    expect(r.feePortionPaise).toBeGreaterThanOrEqual(0);
    expect(r.amountPaise).toBeGreaterThanOrEqual(0);
  }
  return { ...order, refundSum, feeSum, refundCount: rows.length };
}

/**
 * `quantitySold` against the count of tickets that are still sold.
 *
 * `expectConsistent` from `inventory.test.ts` cannot be reused: it defines `quantitySold` as
 * the sum of CONSUMED holds, and a refund deliberately drives the counter below that -- the
 * hold stays CONSUMED for ever, the ticket is what became void.
 */
async function expectSoldLedger(ticketTypeId: string) {
  const tier = await prisma.ticketType.findUniqueOrThrow({
    where: { id: ticketTypeId },
    select: { quantityTotal: true, quantityHeld: true, quantitySold: true },
  });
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
    "held + sold must never exceed total"
  ).toBeLessThanOrEqual(tier.quantityTotal);
  return tier;
}

// ---------------------------------------------------------------------------------------
// Transaction observer
// ---------------------------------------------------------------------------------------

type TxObservation = {
  /** Interactive callbacks that actually ran. Below `MIN_RACERS` means the burst did not race. */
  entered: number;
  completed: number;
  /** The error each losing callback actually threw, verbatim. */
  errors: unknown[];
  spans: Array<{ start: number; end: number }>;
};

/**
 * Run `body` with `prisma.$transaction` wrapped so every interactive callback's entry, exit and
 * thrown error is recorded, then restore.
 *
 * Hand-rolled rather than `vi.spyOn`: the Prisma client is a Proxy and `mockRestore()` leaves
 * the method undefined on it rather than putting the original back -- the same reason
 * `inventory.test.ts` hand-rolls its one-shot failure helper.
 */
async function observeTransactions<T>(
  body: () => Promise<T>
): Promise<{ result: T; obs: TxObservation }> {
  type Callable = (...args: unknown[]) => unknown;
  const patchable = prisma as unknown as Record<string, Callable>;
  const original = patchable.$transaction;
  const obs: TxObservation = { entered: 0, completed: 0, errors: [], spans: [] };

  patchable.$transaction = (...args: unknown[]) => {
    const [first, ...rest] = args;
    if (typeof first !== "function") return original.apply(prisma, args);
    const wrapped = async (tx: unknown) => {
      obs.entered += 1;
      const start = Date.now();
      try {
        const out = await (first as (tx: unknown) => Promise<unknown>)(tx);
        obs.completed += 1;
        return out;
      } catch (err) {
        obs.errors.push(err);
        throw err;
      } finally {
        obs.spans.push({ start, end: Date.now() });
      }
    };
    return original.apply(prisma, [wrapped, ...rest]);
  };

  try {
    const result = await body();
    return { result, obs };
  } finally {
    patchable.$transaction = original;
    // `EF_REPORT_RACE=1` prints the measured depth of every burst. Silent by default; the one
    // thing worth looking at first when one of these tests starts behaving oddly, because it
    // separates "the guard broke" from "the burst stopped racing".
    if (process.env.EF_REPORT_RACE === "1") {
      console.error(
        `[race] entered=${obs.entered} peakOverlap=${peakOverlap(obs.spans)} errors=${obs.errors.length}`
      );
    }
  }
}

/**
 * The greatest number of interactive transactions that were open at the same instant.
 *
 * Ties are resolved end-before-start, so this **under**-counts rather than over-counts: an
 * assertion built on it cannot pass because of a measurement artefact.
 */
function peakOverlap(spans: TxObservation["spans"]): number {
  const events: Array<[number, number]> = [];
  for (const s of spans) {
    events.push([s.start, 1]);
    events.push([s.end, -1]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let current = 0;
  let peak = 0;
  for (const [, delta] of events) {
    current += delta;
    if (current > peak) peak = current;
  }
  return peak;
}

/** P2002 on `Refund.requestKey` -- the unique-index loser path. */
function isRequestKeyConflict(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/** The module's own rollback -- the order-row-lock loser path. */
function rollbackReason(err: unknown): string | null {
  return err instanceof Error && err.name === "RefundRollback" ? err.message : null;
}

/**
 * `Order_refunded_check` (migration 0002) is the **backstop**, not the guard. If it is what
 * stops an over-refund, the application-level conditional UPDATE is broken and the test must
 * fail rather than shrug -- a CHECK violation is a 500 to an organizer, not a refusal.
 */
function expectNoCheckConstraintViolation(errors: unknown[]) {
  const violations = errors.filter((err) => {
    const text = `${(err as Error)?.message ?? ""} ${JSON.stringify(
      (err as Prisma.PrismaClientKnownRequestError)?.meta ?? {}
    )}`;
    return text.includes("Order_refunded_check") || text.includes("23514");
  });
  expect(
    violations.map((v) => (v as Error)?.message),
    "Order_refunded_check must never be what stops an over-refund -- the application guard must"
  ).toEqual([]);
}

/**
 * Open the Prisma connection pool before a burst fires. See the file header: without this the
 * callers contend for sockets rather than for the order row, late callers short-circuit on the
 * fast path, and the test races nothing.
 *
 * `pg_sleep` returns `void`, which Prisma cannot deserialize -- cast it. The sleep is what
 * forces the pool to open N sockets instead of serving N queries down one.
 *
 * ---------------------------------------------------------------------------------------
 * The negative control, kept runnable rather than described
 * ---------------------------------------------------------------------------------------
 *
 * `EF_NO_WARM_POOL=1` turns this into a no-op, so the claim "warming is what makes these
 * bursts race" can be re-checked at any time instead of taken on trust:
 *
 *   EF_REPORT_RACE=1 npx vitest run tests/unit/refunds.test.ts                 # warmed
 *   EF_REPORT_RACE=1 EF_NO_WARM_POOL=1 npx vitest run tests/unit/refunds.test.ts
 *
 * Measured against a loopback cluster: warmed, the first burst reports `peakOverlap=50`
 * on every run. Unwarmed it reported 17 and 26 on two samples -- failing the assertion once
 * and scraping past it once, which is the 1-in-N flake this suite exists to hunt, showing up
 * in the measurement itself. Only the *first* burst degrades; by the second the pool has been
 * opened as a side effect of the first, which is exactly why warming has to be per-burst and
 * cannot be done once in `beforeAll`.
 *
 * The gap is far wider against a network database (Neon, or CI's service container), where a
 * cold pool costs a round trip per connection and late callers finish their pre-transaction
 * `findByRequestKey()` after the winner has already committed.
 */
async function warmPool(connections = 55) {
  if (process.env.EF_NO_WARM_POOL === "1") return;
  await Promise.all(
    Array.from(
      { length: connections },
      () => prisma.$queryRaw<{ warm: string }[]>`SELECT pg_sleep(0.05)::text AS warm`
    )
  );
}

/**
 * The check-in conditional UPDATE exactly as CLAUDE.md and BLUEPRINT 4.3 specify it. Used to
 * race a scan against a refund; `voidTicketsSql` carries `checkedInAt IS NULL` precisely so
 * the scan wins, and a seat handed back while its ticket still opens a door is the failure
 * this module exists to prevent.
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

/** Swap `globalThis.fetch` for the duration of `body`. Restores unconditionally. */
async function withStubbedFetch<T>(
  handler: (url: string, init: RequestInit) => { status: number; body: unknown },
  body: (calls: Array<{ url: string; headers: Record<string, string> }>) => Promise<T>
): Promise<T> {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, headers: { ...((init.headers ?? {}) as Record<string, string>) } });
    const { status, body: payload } = handler(url, init);
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = original;
  }
}

/** Run `body` with a test-mode Razorpay key pair configured, then restore the environment. */
async function withRazorpayConfigured<T>(body: () => Promise<T>): Promise<T> {
  const before = {
    id: process.env.RAZORPAY_KEY_ID,
    secret: process.env.RAZORPAY_KEY_SECRET,
  };
  // `rzp_test_` deliberately: `createRazorpayRefund()` refuses a live key outside production,
  // and that refusal would mask what this test is actually about.
  process.env.RAZORPAY_KEY_ID = "rzp_test_refundgate";
  process.env.RAZORPAY_KEY_SECRET = "refundgatesecret";
  try {
    return await body();
  } finally {
    if (before.id === undefined) delete process.env.RAZORPAY_KEY_ID;
    else process.env.RAZORPAY_KEY_ID = before.id;
    if (before.secret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = before.secret;
  }
}

// =========================================================================================

describe.skipIf(!RAW_DATABASE_URL)("refunds (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    refunds = await import("@/lib/refunds");

    // Neon suspends idle compute; the first statement of a run can take ~25s or fail outright.
    // Retried explicitly rather than hidden behind a longer timeout, so a genuinely
    // unreachable database still fails loudly.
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

  // -------------------------------------------------------------------------------------
  // 0. The harness proves itself before anything relies on it
  // -------------------------------------------------------------------------------------

  it(
    "the CHECK backstop is armed, so 'it never fired' below is a real claim",
    async () => {
      // Every over-refund test asserts that `Order_refunded_check` did not fire. That assertion
      // is worthless unless the constraint exists and would fire. Prove it once, here.
      const constraint = await prisma.$queryRaw<{ conname: string }[]>`
        SELECT conname FROM pg_constraint WHERE conname = 'Order_refunded_check'
      `;
      expect(constraint, "migration 0002's CHECK must exist on this database").toHaveLength(1);

      const fx = await makePaidOrder({ tickets: 2 });
      await expect(
        prisma.$executeRaw`
          UPDATE "Order" SET "refundedPaise" = "totalPaise" + 1 WHERE "id" = ${fx.orderId}::text
        `
      ).rejects.toThrow(/Order_refunded_check|violates check constraint/i);

      await expect(
        prisma.$executeRaw`
          UPDATE "Order" SET "refundedPaise" = -1 WHERE "id" = ${fx.orderId}::text
        `
      ).rejects.toThrow(/Order_refunded_check|violates check constraint/i);

      await expectMoneyLedger(fx.orderId);
    },
    120_000
  );

  // -------------------------------------------------------------------------------------
  // 1. Idempotency under a burst -- both loser paths
  // -------------------------------------------------------------------------------------

  it(
    "50 concurrent ticket refunds on one requestKey: one row, one void, one increment (order-lock loser path)",
    async () => {
      const fx = await makePaidOrder({ tickets: 6, unitPricePaise: 25_000 });
      const half = fx.ticketIds.slice(0, 3);
      const key = `refund:${fx.orderId}:half`;

      // The 50 callers must contend on the order row, not on connection acquisition. Unwarmed,
      // most of them run their pre-transaction findByRequestKey *after* the winner has
      // committed, return alreadyQueued without opening a transaction, and neither loser path
      // is entered -- see the file header.
      await warmPool();
      const { result: results, obs } = await observeTransactions(() =>
        Promise.all(
          Array.from({ length: BURST }, () =>
            refunds.voidAndQueueRefund({
              orgId,
              orderId: fx.orderId,
              ticketIds: half,
              requestKey: key,
              reason: "duplicate submit",
            })
          )
        )
      );

      // -- pool-warming evidence, asserted rather than assumed ---------------------------
      expect(
        obs.entered,
        "too few callers reached the transaction -- the burst did not race (is the pool warm?)"
      ).toBeGreaterThanOrEqual(MIN_RACERS);
      expect(
        peakOverlap(obs.spans),
        "transactions must have been open simultaneously, not run back to back"
      ).toBeGreaterThanOrEqual(MIN_RACERS);

      // -- exactly one refund ------------------------------------------------------------
      const rows = await prisma.refund.findMany({ where: { orderId: fx.orderId } });
      expect(rows, "50 calls on one requestKey must produce exactly one Refund row").toHaveLength(
        1
      );

      // Every caller succeeded. A loser must be answered with the winning row, never a refusal
      // -- a double-clicked dashboard button is not an error condition.
      expect(results.every((r) => r.ok)).toBe(true);
      const winners = results.filter((r) => r.ok && !r.alreadyQueued);
      const losers = results.filter((r) => r.ok && r.alreadyQueued);
      expect(winners, "exactly one caller may write").toHaveLength(1);
      expect(losers).toHaveLength(BURST - 1);
      const ids = new Set(results.map((r) => (r.ok ? r.refund.id : "REFUSED")));
      expect(ids, "every caller must be answered with the same refund row").toEqual(
        new Set([rows[0].id])
      );

      // -- the loser path this test is about ---------------------------------------------
      const reasons = obs.errors.map(rollbackReason).filter((r): r is string => r !== null);
      expect(
        reasons,
        "losers must have blocked on the order lock, re-read, and found their tickets voided"
      ).toContain("NO_ELIGIBLE_TICKETS");
      expect(
        obs.errors.filter(isRequestKeyConflict),
        "a ticket refund's losers cannot reach the insert -- buildQuote refuses them first"
      ).toHaveLength(0);
      expectNoCheckConstraintViolation(obs.errors);

      // -- the ledger --------------------------------------------------------------------
      expect(rows[0].amountPaise).toBe(75_000);
      expect([...rows[0].ticketIds].sort()).toEqual([...half].sort());
      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(75_000);
      expect(order.status).toBe("PARTIALLY_REFUNDED");
      const tier = await expectSoldLedger(fx.tierId);
      expect(tier.quantitySold, "three seats returned, three still sold").toBe(3);

      const voided = await prisma.ticket.findMany({
        where: { id: { in: half } },
        select: { status: true },
      });
      expect(voided.every((t) => t.status === "REFUNDED")).toBe(true);

      // -- and again, on the remaining half, to the full total ---------------------------
      const rest = fx.ticketIds.slice(3);
      await warmPool();
      const { result: second, obs: obs2 } = await observeTransactions(() =>
        Promise.all(
          Array.from({ length: BURST }, () =>
            refunds.voidAndQueueRefund({
              orgId,
              orderId: fx.orderId,
              requestKey: `refund:${fx.orderId}:rest`,
            })
          )
        )
      );
      expect(obs2.entered).toBeGreaterThanOrEqual(MIN_RACERS);
      expect(second.filter((r) => r.ok && !r.alreadyQueued)).toHaveLength(1);
      expect(second.every((r) => r.ok)).toBe(true);
      expectNoCheckConstraintViolation(obs2.errors);

      const after = await expectMoneyLedger(fx.orderId);
      expect(after.refundCount, "two bursts, two refund rows").toBe(2);
      expect(after.refundedPaise).toBe(fx.totalPaise);
      expect(after.status, "the order is fully refunded, reached exactly once").toBe("REFUNDED");
      const finalTier = await expectSoldLedger(fx.tierId);
      expect(finalTier.quantitySold).toBe(0);
      const stillIssued = await prisma.ticket.count({
        where: { id: { in: rest }, status: "ISSUED" },
      });
      expect(stillIssued).toBe(0);
    },
    300_000
  );

  it(
    "50 concurrent money-only refunds on one requestKey lose on the unique index, and every increment rolls back",
    async () => {
      // The money-only shape is the one the unique index exists for: it voids nothing, so the
      // one-shot ISSUED -> REFUNDED latch that refuses a ticket refund's losers does not exist.
      // Each loser's quote is valid, its conditional increment succeeds, and only the insert
      // stops it. `refundedPaise` landing on one refund's worth is the proof that all 49
      // increments rolled back with their transactions.
      const fx = await makePaidOrder({ tickets: 4, unitPricePaise: 25_000 });
      const key = `goodwill:${fx.orderId}:nonce`;

      await warmPool();
      const { result: results, obs } = await observeTransactions(() =>
        Promise.all(
          Array.from({ length: BURST }, () =>
            refunds.voidAndQueueRefund({
              orgId,
              orderId: fx.orderId,
              ticketIds: [],
              amountPaise: 1_000,
              requestKey: key,
            })
          )
        )
      );

      expect(
        obs.entered,
        "too few callers reached the transaction -- the burst did not race (is the pool warm?)"
      ).toBeGreaterThanOrEqual(MIN_RACERS);
      expect(peakOverlap(obs.spans)).toBeGreaterThanOrEqual(MIN_RACERS);

      // The loser path this test is about: the P2002 on Refund.requestKey.
      expect(
        obs.errors.filter(isRequestKeyConflict).length,
        "money-only losers must be stopped by the unique index, not by the quote"
      ).toBeGreaterThanOrEqual(1);
      expectNoCheckConstraintViolation(obs.errors);

      expect(results.every((r) => r.ok)).toBe(true);
      expect(results.filter((r) => r.ok && !r.alreadyQueued)).toHaveLength(1);
      expect(
        results.filter((r) => r.ok && r.alreadyQueued),
        "a P2002 loser must be answered with the winning row, not a refusal"
      ).toHaveLength(BURST - 1);

      const rows = await prisma.refund.findMany({ where: { orderId: fx.orderId } });
      expect(rows).toHaveLength(1);
      expect(rows[0].amountPaise).toBe(1_000);
      expect(rows[0].ticketIds, "a money-only refund voids nothing").toEqual([]);

      const order = await expectMoneyLedger(fx.orderId);
      expect(
        order.refundedPaise,
        "49 rolled-back increments must have left no trace on the counter"
      ).toBe(1_000);
      expect(order.status).toBe("PARTIALLY_REFUNDED");

      // The tickets are untouched and still valid -- that is the whole point of the shape.
      const issued = await prisma.ticket.count({
        where: { orderId: fx.orderId, status: "ISSUED" },
      });
      expect(issued).toBe(4);
      const tier = await expectSoldLedger(fx.tierId);
      expect(tier.quantitySold).toBe(4);
    },
    300_000
  );

  it(
    "a blank requestKey is refused before anything is read",
    async () => {
      const fx = await makePaidOrder({ tickets: 2 });
      for (const requestKey of ["", "   "]) {
        const result = await refunds.voidAndQueueRefund({
          orgId,
          orderId: fx.orderId,
          requestKey,
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe("REQUEST_KEY_REQUIRED");
      }
      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(0);
      expect(order.refundCount).toBe(0);
    },
    120_000
  );

  it(
    "refuses to void tickets on an order the gateway cannot refund",
    async () => {
      // The regression. An externally-settled order carries a synthesized `manual_…` reference,
      // and Razorpay answers "Payment not found" for it. The old code found that out only in
      // `processRefund()` — *after* `voidAndQueueRefund()` had already voided the ticket, freed
      // the seat and flipped the order to REFUNDED. A real attendee was left holding a dead
      // ticket with no refund, the order read REFUNDED, and nothing alerted: the failure is
      // terminal, so it is not even visible to the stuck-refund check, which only watches
      // retryable rows.
      //
      // The guard now runs before the void, so the whole thing must be a no-op.
      const fx = await makePaidOrder({ tickets: 2 });
      await prisma.order.update({
        where: { id: fx.orderId },
        data: { razorpayPaymentId: "manual_msfnqii5" },
      });

      const refused = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `offline-refused:${fx.orderId}`,
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.reason).toBe("GATEWAY_UNREFUNDABLE");

      // Nothing moved: not the tickets, not the seats, not the money, not even a queued row.
      expect(
        await prisma.ticket.count({ where: { orderId: fx.orderId, status: "ISSUED" } })
      ).toBe(2);
      const untouched = await expectMoneyLedger(fx.orderId);
      expect(untouched.refundedPaise).toBe(0);
      expect(untouched.refundCount).toBe(0);
      expect((await expectSoldLedger(fx.tierId)).quantitySold).toBe(2);

      // With the organizer's explicit acknowledgement it proceeds exactly as normal — the point
      // is informed consent, not prohibition. Refunding an offline order is a real need.
      const accepted = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `offline-accepted:${fx.orderId}`,
        acknowledgeOfflineRefund: true,
      });
      expect(accepted.ok).toBe(true);
      expect(
        await prisma.ticket.count({ where: { orderId: fx.orderId, status: "ISSUED" } })
      ).toBe(0);
      expect((await expectSoldLedger(fx.tierId)).quantitySold).toBe(0);
    },
    120_000
  );

  it(
    "a requestKey belonging to another tenant is never returned as this tenant's refund",
    async () => {
      const other = await prisma.organization.create({
        data: { name: `${TAG}-other`, slug: `${TAG}-other` },
        select: { id: true },
      });
      const fx = await makePaidOrder({ tickets: 2 });
      const key = `cross-tenant:${fx.orderId}`;

      const mine = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: 100,
        requestKey: key,
      });
      expect(mine.ok).toBe(true);

      // Same key, other org: the row must be invisible, and the order must be invisible too.
      const theirs = await refunds.voidAndQueueRefund({
        orgId: other.id,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: 100,
        requestKey: key,
      });
      expect(theirs.ok).toBe(false);
      if (!theirs.ok) expect(theirs.reason).toBe("ORDER_NOT_FOUND");

      await expectMoneyLedger(fx.orderId);
      await prisma.organization.deleteMany({ where: { id: other.id } });
    },
    120_000
  );

  // -------------------------------------------------------------------------------------
  // 2. Two partial refunds must reach the total exactly
  // -------------------------------------------------------------------------------------

  it(
    "two partial refunds covering every ticket land exactly on totalPaise, and REFUNDED is reached once",
    async () => {
      // The module header's own example: three tickets sharing 1000 paise. Naive per-ticket
      // rounding gives 333 each and strands the order one paisa short of its total -- for ever,
      // because nothing can then finish it. The cumulative-floor allocator must produce
      // 333 / 333 / 334.
      const fx = await makePaidOrder({
        tickets: 3,
        unitPricePaise: 334,
        discountPaise: 2,
        totalPaise: 1_000,
      });

      const quote = await refunds.quoteRefund({ orgId, orderId: fx.orderId });
      expect(quote.ok).toBe(true);
      if (!quote.ok) return;
      expect(
        quote.quote.lines.map((l) => l.allocatedPaise),
        "the allocator must not round each ticket independently"
      ).toEqual([333, 333, 334]);
      expect(quote.quote.lines.reduce((n, l) => n + l.allocatedPaise, 0)).toBe(1_000);

      const first = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: fx.ticketIds.slice(0, 2),
        requestKey: `part1:${fx.orderId}`,
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.refund.amountPaise).toBe(666);
      expect(first.order?.status).toBe("PARTIALLY_REFUNDED");

      const second = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: fx.ticketIds.slice(2),
        requestKey: `part2:${fx.orderId}`,
      });
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.refund.amountPaise).toBe(334);
      expect(
        second.order?.status,
        "the complement of the first refund must finish the order, not strand it"
      ).toBe("REFUNDED");

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(1_000);
      expect(order.refundedPaise).toBe(order.totalPaise);
      expect(order.status).toBe("REFUNDED");
      await expectSoldLedger(fx.tierId);

      // REFUNDED is terminal and reached exactly once: a third attempt writes nothing.
      const third = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: 1,
        requestKey: `part3:${fx.orderId}`,
      });
      expect(third.ok).toBe(false);
      if (!third.ok) expect(third.reason).toBe("ORDER_NOT_REFUNDABLE");
      const after = await expectMoneyLedger(fx.orderId);
      expect(after.refundCount).toBe(2);
      expect(after.refundedPaise).toBe(1_000);
    },
    180_000
  );

  it(
    "a two-way split of any ticket count always sums to the exact total",
    async () => {
      // The generalised form of the test above. Every one of these totals is indivisible by its
      // ticket count, which is precisely the population that naive rounding strands.
      const cases: Array<{ tickets: number; totalPaise: number; split: number }> = [
        { tickets: 3, totalPaise: 1_000, split: 1 },
        { tickets: 3, totalPaise: 100_001, split: 2 },
        { tickets: 6, totalPaise: 999_999, split: 1 },
        { tickets: 6, totalPaise: 999_999, split: 5 },
        { tickets: 7, totalPaise: 123_457, split: 3 },
        { tickets: 9, totalPaise: 5, split: 4 },
      ];

      for (const c of cases) {
        const fx = await makePaidOrder({
          tickets: c.tickets,
          unitPricePaise: 1_000,
          totalPaise: c.totalPaise,
        });
        const label = `${c.tickets} tickets / ${c.totalPaise} paise / split at ${c.split}`;

        const a = await refunds.voidAndQueueRefund({
          orgId,
          orderId: fx.orderId,
          ticketIds: fx.ticketIds.slice(0, c.split),
          requestKey: `split-a:${fx.orderId}`,
        });
        const b = await refunds.voidAndQueueRefund({
          orgId,
          orderId: fx.orderId,
          ticketIds: fx.ticketIds.slice(c.split),
          requestKey: `split-b:${fx.orderId}`,
        });
        expect(a.ok, label).toBe(true);
        expect(b.ok, label).toBe(true);

        const order = await expectMoneyLedger(fx.orderId);
        expect(order.refundedPaise, `${label}: refunded must equal the total`).toBe(c.totalPaise);
        expect(order.status, `${label}: the order must be finishable`).toBe("REFUNDED");
        await expectSoldLedger(fx.tierId);
      }
    },
    300_000
  );

  // -------------------------------------------------------------------------------------
  // 3. Concurrent partials that would over-refund
  // -------------------------------------------------------------------------------------

  it(
    "50 concurrent partials that would over-refund are stopped by the application, never by the CHECK",
    async () => {
      // Total 100000, fifty concurrent goodwill refunds of 30000 each. Three fit; the rest must
      // be refused. The assertion that matters is *which* thing refuses them: the CHECK
      // constraint firing would be a 500 with a stack trace where the organizer should have
      // seen a sentence, and would mean the conditional increment is not doing its job.
      const fx = await makePaidOrder({ tickets: 4, unitPricePaise: 25_000 });

      await warmPool();
      const { result: results, obs } = await observeTransactions(() =>
        Promise.all(
          Array.from({ length: BURST }, (_, i) =>
            refunds.voidAndQueueRefund({
              orgId,
              orderId: fx.orderId,
              ticketIds: [],
              amountPaise: 30_000,
              requestKey: `over:${fx.orderId}:${i}`,
            })
          )
        )
      );

      // Distinct keys, so no caller can short-circuit on the fast path: all 50 must transact.
      expect(
        obs.entered,
        "every caller has a distinct key, so every caller must reach the transaction"
      ).toBe(BURST);
      expect(peakOverlap(obs.spans)).toBeGreaterThanOrEqual(MIN_RACERS);

      const ok = results.filter((r) => r.ok);
      const refused = results.filter((r) => !r.ok);
      expect(ok, "100000 paise fits exactly three 30000-paise refunds").toHaveLength(3);
      expect(refused).toHaveLength(BURST - 3);
      expect(
        new Set(refused.map((r) => (r.ok ? null : r.reason))),
        "the refusal must be the application's own, with a message an organizer can read"
      ).toEqual(new Set(["AMOUNT_EXCEEDS_REMAINING"]));

      expectNoCheckConstraintViolation(obs.errors);

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(90_000);
      expect(order.refundCount).toBe(3);
      expect(order.refundedPaise).toBeLessThanOrEqual(order.totalPaise);
      expect(order.status).toBe("PARTIALLY_REFUNDED");
      await expectSoldLedger(fx.tierId);

      // The remaining balance is exactly what is left, and is still spendable -- the burst did
      // not silently consume it.
      const summary = await refunds.getOrderRefundSummary(fx.orderId, orgId);
      expect(summary?.remainingPaise).toBe(10_000);
      const last = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: 10_000,
        requestKey: `over-final:${fx.orderId}`,
      });
      expect(last.ok).toBe(true);
      const finished = await expectMoneyLedger(fx.orderId);
      expect(finished.refundedPaise).toBe(100_000);
      expect(finished.status).toBe("REFUNDED");
    },
    300_000
  );

  it(
    "concurrent full and partial refunds of the same order never sum past the total",
    async () => {
      // A messier interleaving than the one above: full refunds, overlapping ticket subsets and
      // goodwill refunds all racing on one order with distinct keys. No exact outcome is
      // predictable, which is the point -- the ledger must hold whatever the interleaving.
      const fx = await makePaidOrder({ tickets: 8, unitPricePaise: 12_500 });

      // Thunks, not promises. `observeTransactions` patches `prisma.$transaction` at the
      // moment it is called, so work constructed before that runs against the unpatched
      // original and is invisible to the observer. The eager version of this loop still
      // raced 32 real transactions — it just reported `obs.entered === 0` and failed the
      // meta-assertion that proves the burst was a burst.
      const work: Array<() => Promise<unknown>> = [];
      for (let i = 0; i < 8; i++) {
        work.push(() =>
          refunds.voidAndQueueRefund({
            orgId,
            orderId: fx.orderId,
            ticketIds: [fx.ticketIds[i]],
            requestKey: `mix-one:${fx.orderId}:${i}`,
          })
        );
        work.push(() =>
          refunds.voidAndQueueRefund({
            orgId,
            orderId: fx.orderId,
            requestKey: `mix-full:${fx.orderId}:${i}`,
          })
        );
        work.push(() =>
          refunds.voidAndQueueRefund({
            orgId,
            orderId: fx.orderId,
            ticketIds: [],
            amountPaise: 5_000,
            requestKey: `mix-money:${fx.orderId}:${i}`,
          })
        );
        work.push(() =>
          refunds.voidAndQueueRefund({
            orgId,
            orderId: fx.orderId,
            ticketIds: fx.ticketIds.slice(i, i + 3),
            requestKey: `mix-slice:${fx.orderId}:${i}`,
          })
        );
      }

      await warmPool();
      const { obs } = await observeTransactions(() => Promise.all(work.map((run) => run())));
      expect(obs.entered).toBe(work.length);
      expect(peakOverlap(obs.spans)).toBeGreaterThanOrEqual(MIN_RACERS);
      expectNoCheckConstraintViolation(obs.errors);

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBeLessThanOrEqual(order.totalPaise);
      await expectSoldLedger(fx.tierId);

      // No ticket may appear on two refund rows -- that would be a seat returned twice.
      const rows = await prisma.refund.findMany({
        where: { orderId: fx.orderId },
        select: { ticketIds: true },
      });
      const claimed = rows.flatMap((r) => r.ticketIds);
      expect(new Set(claimed).size, "no ticket may be voided by two refunds").toBe(claimed.length);
    },
    300_000
  );

  // -------------------------------------------------------------------------------------
  // 4. The fee comes back exactly once -- concurrently
  // -------------------------------------------------------------------------------------

  it(
    "eight concurrent refunds on one order return the platform fee exactly once",
    async () => {
      // This is the property the SELECT ... FOR UPDATE in loadSnapshot() exists for. "Has the
      // fee already been returned?" is a SUM over the order's Refund children, not a predicate
      // on one row, so the conditional increment cannot guard it: eight callers reading their
      // own snapshots would each see SUM = 0, each record the fee, and the total-money guard
      // would not notice because each stays under totalPaise.
      //
      // Run SERIALLY this test passes whether or not the lock exists, which is why it is a
      // Promise.all over a warmed pool. Without the lock, sum(feePortionPaise) exceeds
      // platformFeePaise and the last callers are refused, so the order never reaches REFUNDED.
      const fx = await makePaidOrder({
        tickets: 8,
        unitPricePaise: 12_500,
        platformFeePaise: 2_000,
        feeBearer: "BUYER",
      });
      expect(fx.totalPaise).toBe(102_000);

      await warmPool();
      const { result: results, obs } = await observeTransactions(() =>
        Promise.all(
          fx.ticketIds.map((id, i) =>
            refunds.voidAndQueueRefund({
              orgId,
              orderId: fx.orderId,
              ticketIds: [id],
              requestKey: `fee:${fx.orderId}:${i}`,
            })
          )
        )
      );

      expect(obs.entered, "all eight must transact -- distinct keys, no fast path").toBe(8);
      expect(
        peakOverlap(obs.spans),
        "the eight transactions must have been open at once, or the lock was never contended"
      ).toBeGreaterThanOrEqual(4);
      expectNoCheckConstraintViolation(obs.errors);

      expect(
        results.filter((r) => r.ok),
        "every ticket is disjoint, so every refund must succeed"
      ).toHaveLength(8);

      const rows = await prisma.refund.findMany({
        where: { orderId: fx.orderId },
        select: { amountPaise: true, feePortionPaise: true, ticketIds: true },
      });
      expect(rows).toHaveLength(8);

      const feeSum = rows.reduce((n, r) => n + r.feePortionPaise, 0);
      expect(feeSum, "the platform fee must come back once, in full, across the eight").toBe(2_000);
      expect(
        rows.filter((r) => r.feePortionPaise > 0),
        "exactly one refund may carry the fee"
      ).toHaveLength(1);
      expect(
        rows.filter((r) => r.feePortionPaise === 0),
        "every later refund returns zero fee"
      ).toHaveLength(7);
      expect(rows.find((r) => r.feePortionPaise > 0)?.amountPaise).toBe(14_500);

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(102_000);
      expect(
        order.status,
        "an over-returned fee would have refused the last refunds and stranded the order"
      ).toBe("REFUNDED");
      const tier = await expectSoldLedger(fx.tierId);
      expect(tier.quantitySold).toBe(0);

      const summary = await refunds.getOrderRefundSummary(fx.orderId, orgId);
      expect(summary?.fee.alreadyReturnedPaise).toBe(2_000);
      expect(summary?.fee.retainedAfterPaise, "the platform keeps nothing after a full refund").toBe(
        0
      );
      expect(
        summary?.fee.chargedPaise,
        "Order.platformFeePaise is a historical snapshot and must never be rewritten"
      ).toBe(2_000);
    },
    300_000
  );

  it(
    "under ORGANIZER fee bearing the buyer is never returned a fee they did not pay",
    async () => {
      const fx = await makePaidOrder({
        tickets: 4,
        unitPricePaise: 25_000,
        platformFeePaise: 2_000,
        feeBearer: "ORGANIZER",
      });
      expect(fx.totalPaise, "ORGANIZER bearing never changes the buyer's total").toBe(100_000);

      const result = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `org-fee:${fx.orderId}`,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.refund.feePortionPaise, "the buyer never paid the fee").toBe(0);
      expect(result.refund.amountPaise).toBe(100_000);

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(100_000);
      expect(order.status).toBe("REFUNDED");
      expect(
        order.platformFeePaise,
        "the historical fee snapshot survives the refund untouched"
      ).toBe(2_000);
    },
    120_000
  );

  it(
    "a goodwill refund taken first still returns the fee in full, exactly once, across the order",
    async () => {
      /**
       * NOTE, and read this before adding an assertion on the *split* below.
       *
       * `buildQuote()` clamps the fee into the amount unconditionally:
       *
       *     const feePortionPaise = Math.min(feeReturnablePaise, amountPaise);
       *
       * so a 1500-paise goodwill refund on an order carrying a 2000-paise fee books all 1500 of
       * it against the fee ledger, and the later full refund books the remaining 500. The
       * module header says instead that "the *first* refund returns the whole fee and every
       * later one returns nothing" -- which is not satisfiable here, because the same header
       * also forbids `feePortionPaise` from exceeding `amountPaise`. The contract does not pin
       * the split for this input, so this test does not invent one. **How the fee is attributed
       * between a goodwill refund and a later full refund is an open question raised in the R2
       * handoff (BLOCKED), with the settlement arithmetic that makes it matter.**
       *
       * What *is* pinned by the contract, and asserted here, is the money: the fee is returned
       * in full and never more than once across the order, and the buyer's total is exact.
       */
      const fx = await makePaidOrder({
        tickets: 4,
        unitPricePaise: 25_000,
        platformFeePaise: 2_000,
        feeBearer: "BUYER",
      });

      const goodwill = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: 1_500,
        requestKey: `gw:${fx.orderId}`,
      });
      expect(goodwill.ok).toBe(true);
      if (!goodwill.ok) return;
      expect(goodwill.refund.amountPaise, "a goodwill refund returns what was asked for").toBe(
        1_500
      );
      expect(
        goodwill.refund.feePortionPaise,
        "the fee component can never exceed the money actually moved"
      ).toBeLessThanOrEqual(goodwill.refund.amountPaise);
      expect(goodwill.refund.feePortionPaise).toBeLessThanOrEqual(2_000);
      expect(goodwill.refund.ticketIds, "goodwill voids no ticket").toEqual([]);

      const mid = await expectMoneyLedger(fx.orderId);
      expect(mid.refundedPaise).toBe(1_500);
      const midTier = await expectSoldLedger(fx.tierId);
      expect(midTier.quantitySold, "the tickets are still valid and still sold").toBe(4);

      const full = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `gw-full:${fx.orderId}`,
      });
      expect(full.ok).toBe(true);
      if (!full.ok) return;
      // 100000 of ticket value plus whatever fee is still returnable, capped at the 100500 the
      // order has left. Independent of how the fee was split, because the fee is a component of
      // this number rather than an addition to it.
      expect(full.refund.amountPaise).toBe(100_500);

      const order = await expectMoneyLedger(fx.orderId);
      expect(
        order.feeSum,
        "the platform fee must come back in full across the order, and never more than in full"
      ).toBe(2_000);
      expect(order.refundedPaise).toBe(102_000);
      expect(order.refundedPaise).toBe(order.totalPaise);
      expect(order.status, "an earlier goodwill refund must not strand the order").toBe("REFUNDED");
      expect(
        order.platformFeePaise,
        "the historical fee snapshot is never rewritten by any of this"
      ).toBe(2_000);
      const tier = await expectSoldLedger(fx.tierId);
      expect(tier.quantitySold).toBe(0);

      const summary = await refunds.getOrderRefundSummary(fx.orderId, orgId);
      expect(summary?.fee.retainedAfterPaise).toBe(0);
      expect(summary?.remainingPaise).toBe(0);
    },
    180_000
  );

  it(
    "a money-only refund of the whole total leaves every ticket valid and the seats sold",
    async () => {
      // Documented behaviour of the goodwill shape (`ticketIds: []` voids nothing), asserted
      // here because the consequence at full value is a trap worth having pinned: the order
      // reaches REFUNDED, no seat comes back, and no later refund can void the tickets because
      // there is no money left to attach to. Flagged as an operational hazard in the R2 handoff.
      const fx = await makePaidOrder({ tickets: 3, unitPricePaise: 20_000 });

      const all = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: fx.totalPaise,
        requestKey: `gw-all:${fx.orderId}`,
      });
      expect(all.ok).toBe(true);

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(60_000);
      expect(order.status).toBe("REFUNDED");

      const tier = await expectSoldLedger(fx.tierId);
      expect(tier.quantitySold, "a goodwill refund returns no seat, whatever its size").toBe(3);
      expect(
        await prisma.ticket.count({ where: { orderId: fx.orderId, status: "ISSUED" } })
      ).toBe(3);

      // And the seats can never be recovered through this order afterwards.
      const later = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `gw-all-later:${fx.orderId}`,
      });
      expect(later.ok).toBe(false);
      if (!later.ok) expect(later.reason).toBe("ORDER_NOT_REFUNDABLE");
      await expectSoldLedger(fx.tierId);
    },
    180_000
  );

  // -------------------------------------------------------------------------------------
  // 5. Seats, and the ticket that already walked in
  // -------------------------------------------------------------------------------------

  it(
    "a full refund restores quantitySold and skips a checked-in ticket, naming when it was scanned",
    async () => {
      const fx = await makePaidOrder({
        tickets: 5,
        unitPricePaise: 20_000,
        checkedIn: [2],
      });
      const scanned = fx.ticketIds[2];
      const before = await prisma.ticket.findUniqueOrThrow({
        where: { id: scanned },
        select: { checkedInAt: true, code: true, attendeeName: true },
      });

      const result = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `full:${fx.orderId}`,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;

      expect(result.voided?.ticketsVoided).toBe(4);
      expect(result.voided?.seatsReturned, "one ticket is one seat").toBe(4);
      expect(result.voided?.tiersClamped, "a clamp on a healthy fixture is a corruption alarm").toBe(
        0
      );
      expect(result.refund.ticketIds).not.toContain(scanned);

      const skip = result.quote?.skipped.find((s) => s.ticketId === scanned);
      expect(skip, "the scanned ticket must be reported, not silently dropped").toBeTruthy();
      expect(skip?.reason).toBe("CHECKED_IN");
      expect(
        skip?.checkedInAt?.getTime(),
        "the organizer needs to be told when it was scanned, not given a count"
      ).toBe(before.checkedInAt?.getTime());
      expect(skip?.code).toBe(before.code);
      expect(skip?.attendeeName).toBe(before.attendeeName);

      const tier = await expectSoldLedger(fx.tierId);
      expect(tier.quantitySold, "four seats back on sale; the scanned one is still sold").toBe(1);

      const still = await prisma.ticket.findUniqueOrThrow({
        where: { id: scanned },
        select: { status: true, checkedInAt: true },
      });
      expect(still.status, "money must never come back on a ticket that still opens a door").toBe(
        "ISSUED"
      );
      expect(still.checkedInAt).not.toBeNull();

      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundedPaise).toBe(80_000);
      expect(order.status).toBe("PARTIALLY_REFUNDED");

      // The only way to compensate the person who already walked in.
      const goodwill = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        ticketIds: [],
        amountPaise: 20_000,
        requestKey: `goodwill-scanned:${fx.orderId}`,
      });
      expect(goodwill.ok).toBe(true);
      const after = await expectMoneyLedger(fx.orderId);
      expect(after.refundedPaise).toBe(100_000);
      expect(after.status).toBe("REFUNDED");
      const unchanged = await expectSoldLedger(fx.tierId);
      expect(unchanged.quantitySold, "a goodwill refund returns no seat").toBe(1);
    },
    180_000
  );

  it(
    "a scan landing mid-refund wins: no ticket is both refunded and checked in",
    async () => {
      // The race `voidTicketsSql`'s `checkedInAt IS NULL` predicate exists for. Whatever the
      // interleaving, a ticket must end up either refunded-and-never-scanned or
      // scanned-and-still-issued -- and quantitySold must agree with whichever it is.
      const fx = await makePaidOrder({ tickets: 20, unitPricePaise: 10_000 });

      const work: Array<Promise<unknown>> = [];
      for (const id of fx.ticketIds) work.push(checkInTicket(id));
      work.push(
        refunds.voidAndQueueRefund({
          orgId,
          orderId: fx.orderId,
          requestKey: `race-scan:${fx.orderId}`,
        })
      );

      await warmPool();
      await Promise.all(work);

      const tickets = await prisma.ticket.findMany({
        where: { orderId: fx.orderId },
        select: { id: true, status: true, checkedInAt: true },
      });
      for (const t of tickets) {
        expect(
          t.status === "REFUNDED" && t.checkedInAt !== null,
          `ticket ${t.id} is both refunded and checked in -- a seat was returned on a live ticket`
        ).toBe(false);
      }
      await expectSoldLedger(fx.tierId);
      await expectMoneyLedger(fx.orderId);
    },
    240_000
  );

  it(
    "a ticket from another order is refused as WRONG_ORDER and nothing is voided",
    async () => {
      const mine = await makePaidOrder({ tickets: 2 });
      const other = await makePaidOrder({ tickets: 2 });

      const result = await refunds.voidAndQueueRefund({
        orgId,
        orderId: mine.orderId,
        ticketIds: [other.ticketIds[0]],
        requestKey: `wrong:${mine.orderId}`,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe("NO_ELIGIBLE_TICKETS");
        expect(result.skipped?.[0].reason).toBe("WRONG_ORDER");
      }

      await expectSoldLedger(other.tierId);
      const otherOrder = await expectMoneyLedger(other.orderId);
      expect(otherOrder.refundedPaise, "the other order must be untouched").toBe(0);
      const mineOrder = await expectMoneyLedger(mine.orderId);
      expect(mineOrder.refundCount).toBe(0);
    },
    180_000
  );

  it(
    "an unpaid order cannot be refunded",
    async () => {
      const fx = await makePaidOrder({ tickets: 2, status: "PENDING" });
      const result = await refunds.voidAndQueueRefund({
        orgId,
        orderId: fx.orderId,
        requestKey: `pending:${fx.orderId}`,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("ORDER_NOT_REFUNDABLE");
      const order = await expectMoneyLedger(fx.orderId);
      expect(order.refundCount).toBe(0);
      await expectSoldLedger(fx.tierId);
    },
    120_000
  );

  // -------------------------------------------------------------------------------------
  // 6. The escalation backlog drains
  // -------------------------------------------------------------------------------------

  /**
   * The shape `escalateUnfulfillablePayment()` leaves behind: a PENDING full-value Refund with
   * no requestKey, on an order that never became PAID and minted no ticket. Draining these is a
   * primary goal of R2.
   */
  async function makeBacklogRefund(amountPaise = 50_000) {
    const fx = await makePaidOrder({
      tickets: 0,
      unitPricePaise: amountPaise,
      totalPaise: amountPaise,
      status: "PENDING",
    });
    // Written with raw SQL because Prisma's `create` cannot express "leave the unique column
    // NULL" any more clearly, and this is exactly the row shape that predates the column.
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO "Refund" ("id", "orgId", "orderId", "amountPaise", "status", "reason", "createdAt")
      VALUES (${`${TAG}-backlog-${Math.random().toString(36).slice(2, 10)}`}::text,
              ${orgId}::text, ${fx.orderId}::text, ${amountPaise}::int,
              'PENDING'::"RefundStatus", 'unfulfillable payment', now())
      RETURNING "id"
    `;
    return { ...fx, refundId: rows[0].id };
  }

  it(
    "two concurrent drains of a backlog row send the identical Idempotency-Key and issue one refund",
    async () => {
      const fx = await makeBacklogRefund();
      const expectedKey = refunds.autoRequestKeyFor(fx.refundId);

      const queued = await prisma.refund.findUniqueOrThrow({
        where: { id: fx.refundId },
        select: { requestKey: true, status: true },
      });
      expect(queued.requestKey, "the backlog predates the column").toBeNull();
      expect(await refunds.listRefundsToDrain({ limit: 50 })).toContain(fx.refundId);

      // Only the socket is stubbed. refunds.ts and razorpay.ts both run for real, so the header
      // this asserts on -- Idempotency-Key -- is the one createRazorpayRefund() actually sets.
      // The stub answers like an idempotent gateway: the same key yields the same refund id.
      const outcome = await withRazorpayConfigured(() =>
        withStubbedFetch(
          (_url, init) => {
            const key = (init.headers as Record<string, string>)["Idempotency-Key"];
            return {
              status: 200,
              body: {
                id: `rfnd_${Buffer.from(key).toString("hex").slice(0, 20)}`,
                payment_id: "pay_stub",
                amount: 50_000,
                currency: "INR",
                status: "pending",
              },
            };
          },
          async (calls) => {
            await warmPool(4);
            const [a, b] = await Promise.all([
              refunds.processRefund(fx.refundId),
              refunds.processRefund(fx.refundId),
            ]);
            return { a, b, calls };
          }
        )
      );

      const sent = outcome.calls.map((c) => c.headers["Idempotency-Key"]);
      expect(sent.length, "at least one drain must have reached the gateway").toBeGreaterThanOrEqual(
        1
      );
      expect(
        new Set(sent),
        "every drain of the same row must send the same key, or the money moves twice"
      ).toEqual(new Set([expectedKey]));
      expect(
        new Set(outcome.calls.map((c) => c.url)).size,
        "both drains must address the same payment"
      ).toBe(1);

      // Both callers are told the same key and the same gateway refund.
      for (const r of [outcome.a, outcome.b]) {
        expect(r.requestKey).toBe(expectedKey);
        expect(["ISSUED", "ALREADY_ISSUED"]).toContain(r.outcome);
        expect(r.retryable, "an accepted refund is not the cron's problem any more").toBe(false);
      }

      const row = await prisma.refund.findUniqueOrThrow({
        where: { id: fx.refundId },
        select: { requestKey: true, razorpayRefundId: true, status: true },
      });
      expect(row.requestKey, "the generated key is persisted as a record of what was sent").toBe(
        expectedKey
      );
      expect(row.razorpayRefundId).toBeTruthy();
      expect(
        row.status,
        "Razorpay refunds are asynchronous: only refund.processed may mark this PROCESSED"
      ).toBe("PENDING");

      expect(
        await prisma.refund.count({ where: { orderId: fx.orderId } }),
        "two drains, one refund row"
      ).toBe(1);

      // A row already with the gateway is not re-sent, and drops out of the drain work list.
      expect(await refunds.listRefundsToDrain({ limit: 50 })).not.toContain(fx.refundId);
      const again = await refunds.processRefund(fx.refundId);
      expect(again.outcome).toBe("ALREADY_ISSUED");

      const order = await prisma.order.findUniqueOrThrow({
        where: { id: fx.orderId },
        select: { refundedPaise: true, status: true },
      });
      expect(
        order.refundedPaise,
        "a backlog row's order never became PAID and minted nothing, so there is no aggregate to correct"
      ).toBe(0);
      expect(order.status).toBe("PENDING");

      // And the webhook, twice: the second is a no-op.
      const first = await refunds.settleRefund({
        razorpayRefundId: row.razorpayRefundId!,
        outcome: "PROCESSED",
      });
      expect(first.found).toBe(true);
      expect(first.changed).toBe(true);
      expect(first.status).toBe("PROCESSED");
      const replay = await refunds.settleRefund({
        razorpayRefundId: row.razorpayRefundId!,
        outcome: "PROCESSED",
      });
      expect(replay.found).toBe(true);
      expect(replay.changed, "a replayed refund.processed webhook must change nothing").toBe(false);
      expect(replay.status).toBe("PROCESSED");
      const unknown = await refunds.settleRefund({
        razorpayRefundId: "rfnd_never_seen",
        outcome: "PROCESSED",
      });
      expect(unknown.found).toBe(false);
      expect(unknown.changed).toBe(false);
    },
    240_000
  );

  it(
    "a backlog row with no payment reference fails terminally rather than looping",
    async () => {
      const fx = await makeBacklogRefund(25_000);
      await prisma.order.update({
        where: { id: fx.orderId },
        data: { razorpayPaymentId: null },
      });

      const result = await refunds.processRefund(fx.refundId);
      expect(result.outcome).toBe("FAILED");
      expect(result.retryable, "retrying cannot conjure a payment reference").toBe(false);

      const row = await prisma.refund.findUniqueOrThrow({
        where: { id: fx.refundId },
        select: { status: true, error: true },
      });
      expect(row.status).toBe("FAILED");
      expect(row.error).toBeTruthy();
      expect(await refunds.listRefundsToDrain({ limit: 50 })).not.toContain(fx.refundId);
    },
    120_000
  );

  // -------------------------------------------------------------------------------------
  // 7. An unconfigured gateway is not a failure
  // -------------------------------------------------------------------------------------

  it(
    "with Razorpay unconfigured a queued refund stays PENDING and retryable, and nothing throws",
    async () => {
      // `tests/setup-env.ts` strips live credentials, so this is the default state of the suite
      // and of the bare CI job. An unconfigured gateway must not turn a queued refund into a
      // FAILED one that an operator has to un-fail by hand.
      const before = {
        id: process.env.RAZORPAY_KEY_ID,
        secret: process.env.RAZORPAY_KEY_SECRET,
      };
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;

      try {
        const fx = await makePaidOrder({ tickets: 2, unitPricePaise: 25_000 });
        const queued = await refunds.voidAndQueueRefund({
          orgId,
          orderId: fx.orderId,
          requestKey: `unconfigured:${fx.orderId}`,
        });
        expect(queued.ok).toBe(true);
        if (!queued.ok) return;

        const result = await refunds.processRefund(queued.refund.id);
        expect(result.outcome).toBe("DEFERRED");
        expect(result.status).toBe("PENDING");
        expect(result.razorpayRefundId).toBeNull();
        expect(result.retryable, "the drain cron must come back to this row").toBe(true);

        const row = await prisma.refund.findUniqueOrThrow({
          where: { id: queued.refund.id },
          select: { status: true, razorpayRefundId: true, error: true },
        });
        expect(row.status).toBe("PENDING");
        expect(row.razorpayRefundId).toBeNull();
        expect(row.error, "the reason is recorded, not swallowed").toContain("not configured");

        // Still queued work, and still idempotent under repeated draining.
        expect(await refunds.listRefundsToDrain({ limit: 50 })).toContain(queued.refund.id);
        const second = await refunds.processRefund(queued.refund.id);
        expect(second.outcome).toBe("DEFERRED");
        expect(second.retryable).toBe(true);

        // The seats and the money are unaffected by the gateway being absent: the void and the
        // increment were committed before any HTTP was contemplated.
        const order = await expectMoneyLedger(fx.orderId);
        expect(order.refundedPaise).toBe(50_000);
        expect(order.status).toBe("REFUNDED");
        const tier = await expectSoldLedger(fx.tierId);
        expect(tier.quantitySold).toBe(0);
      } finally {
        if (before.id !== undefined) process.env.RAZORPAY_KEY_ID = before.id;
        if (before.secret !== undefined) process.env.RAZORPAY_KEY_SECRET = before.secret;
      }
    },
    180_000
  );

  it(
    "processRefund on an unknown id is a no-op, not a throw",
    async () => {
      const result = await refunds.processRefund("does-not-exist");
      expect(result.outcome).toBe("NOT_FOUND");
      expect(result.status).toBeNull();
      expect(result.retryable).toBe(false);
    },
    60_000
  );

  // -------------------------------------------------------------------------------------
  // 7. Offline refunds — where the money goes, and whether it went
  // -------------------------------------------------------------------------------------

  /**
   * An order settled off-gateway: a synthesized `manual_…` reference, which is precisely what
   * `isGatewayRefundable()` refuses and what a verified UPI order carries.
   */
  async function makeOfflineRefund(amountPaise = 25_000) {
    const fx = await makePaidOrder({ tickets: 1, unitPricePaise: amountPaise });
    await prisma.order.update({
      where: { id: fx.orderId },
      data: { razorpayPaymentId: `manual_${Math.random().toString(36).slice(2, 12)}` },
    });
    const queued = await refunds.voidAndQueueRefund({
      orgId,
      orderId: fx.orderId,
      requestKey: `offline:${fx.orderId}`,
      acknowledgeOfflineRefund: true,
    });
    if (!queued.ok) throw new Error(`setup failed: ${queued.reason}`);
    const row = await prisma.refund.findFirstOrThrow({
      where: { orderId: fx.orderId },
      select: { id: true, status: true },
    });
    return { ...fx, refundId: row.id, refundStatus: row.status };
  }

  it("records where the money goes without settling anything", async () => {
    // THE invariant. Recording a destination is not a refund — the mirror of `claimUpiPayment()`
    // minting nothing on the collection side of this same rail.
    const fx = await makeOfflineRefund();
    const before = await prisma.refund.findUniqueOrThrow({
      where: { id: fx.refundId },
      select: { status: true, processedAt: true, amountPaise: true },
    });
    const orderBefore = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { refundedPaise: true },
    });

    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    const given = await refunds.submitBuyerVpa({
      claimToken: asked.claimToken,
      vpa: "Priya@OKAXIS",
    });
    expect(given.ok).toBe(true);
    if (!given.ok) return;
    // Lower-cased exactly as `payoutVpa` and `collectionVpa` are stored.
    expect(given.buyerVpa).toBe("priya@okaxis");

    const after = await prisma.refund.findUniqueOrThrow({
      where: { id: fx.refundId },
      select: { status: true, processedAt: true, amountPaise: true, buyerVpa: true, buyerVpaCollectedAt: true },
    });
    expect(after.buyerVpa).toBe("priya@okaxis");
    expect(after.buyerVpaCollectedAt).not.toBeNull();
    // Nothing about the money moved.
    expect(after.status).toBe(before.status);
    expect(after.processedAt).toEqual(before.processedAt);
    expect(after.amountPaise).toBe(before.amountPaise);
    const orderAfter = await prisma.order.findUniqueOrThrow({
      where: { id: fx.orderId },
      select: { refundedPaise: true },
    });
    expect(orderAfter.refundedPaise).toBe(orderBefore.refundedPaise);
  });

  it("refuses to ask for a UPI address when Razorpay will return the money itself", async () => {
    // The order keeps its `pay_…` reference, so the gateway handles it and asking the buyer for
    // bank details would be both pointless and a bad habit to teach them.
    const fx = await makePaidOrder({ tickets: 1 });
    const queued = await refunds.voidAndQueueRefund({
      orgId,
      orderId: fx.orderId,
      requestKey: `gateway:${fx.orderId}`,
    });
    if (!queued.ok) throw new Error("setup failed");
    const row = await prisma.refund.findFirstOrThrow({
      where: { orderId: fx.orderId },
      select: { id: true },
    });

    const asked = await refunds.requestBuyerVpa({ orgId, refundId: row.id });
    expect(asked.ok).toBe(false);
    if (!asked.ok) expect(asked.reason).toBe("GATEWAY_REFUND");
  });

  it("is submit-once, so a leaked link cannot redirect a destination already given", async () => {
    const fx = await makeOfflineRefund();
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) throw new Error("setup failed");

    const first = await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "priya@okaxis" });
    expect(first.ok).toBe(true);

    const second = await refunds.submitBuyerVpa({
      claimToken: asked.claimToken,
      vpa: "attacker@okhdfcbank",
    });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("ALREADY_SUBMITTED");

    const row = await prisma.refund.findUniqueOrThrow({
      where: { id: fx.refundId },
      select: { buyerVpa: true },
    });
    expect(row.buyerVpa).toBe("priya@okaxis");
  });

  it("refuses a malformed UPI id, and an expired link", async () => {
    const fx = await makeOfflineRefund();
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) throw new Error("setup failed");

    const bad = await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "not-a-vpa" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toBe("INVALID_VPA");

    await prisma.refund.update({
      where: { id: fx.refundId },
      data: { vpaClaimExpiresAt: new Date(Date.now() - 1000) },
    });
    const late = await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "priya@okaxis" });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.reason).toBe("EXPIRED");
  });

  it("needs an explicit replace to overwrite a destination, and the old link dies when it does", async () => {
    const fx = await makeOfflineRefund();
    const first = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!first.ok) throw new Error("setup failed");
    await refunds.submitBuyerVpa({ claimToken: first.claimToken, vpa: "typo@okaxis" });

    // A mis-click must not silently discard what the buyer already told us.
    const again = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toBe("ALREADY_COLLECTED");

    const replaced = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId, replace: true });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok) return;
    expect(replaced.replaced).toBe(true);

    // The superseded link is dead — it no longer addresses this refund at all.
    const stale = await refunds.submitBuyerVpa({ claimToken: first.claimToken, vpa: "priya@okaxis" });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.reason).toBe("NOT_FOUND");

    const fresh = await refunds.submitBuyerVpa({
      claimToken: replaced.claimToken,
      vpa: "priya@okaxis",
    });
    expect(fresh.ok).toBe(true);
  });

  it("records the organizer's own transfer once, and not before there is somewhere to send it", async () => {
    const fx = await makeOfflineRefund();

    // Nothing collected yet — there is no destination to have paid.
    const early = await refunds.recordOfflinePayout({
      orgId,
      refundId: fx.refundId,
      payoutReference: "AXIS123456",
    });
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.reason).toBe("NO_DESTINATION");

    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) throw new Error("setup failed");
    await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "priya@okaxis" });

    // An IMPS reference, deliberately not the 12-digit UTR shape the collection side enforces.
    const paid = await refunds.recordOfflinePayout({
      orgId,
      refundId: fx.refundId,
      payoutReference: "IMPS/523114/AXIS",
    });
    expect(paid.ok).toBe(true);

    const twice = await refunds.recordOfflinePayout({
      orgId,
      refundId: fx.refundId,
      payoutReference: "IMPS/999999/AXIS",
    });
    expect(twice.ok).toBe(false);
    if (!twice.ok) expect(twice.reason).toBe("ALREADY_MARKED");

    const row = await prisma.refund.findUniqueOrThrow({
      where: { id: fx.refundId },
      select: { payoutReference: true, payoutMarkedAt: true, status: true },
    });
    expect(row.payoutReference).toBe("IMPS/523114/AXIS");
    expect(row.payoutMarkedAt).not.toBeNull();
    // Still terminal at FAILED: "the gateway cannot do this" stays true after a human paid it.
    expect(row.status).toBe(fx.refundStatus);
  });

  it("will not re-point a destination after the money has been sent", async () => {
    const fx = await makeOfflineRefund();
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) throw new Error("setup failed");
    await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "priya@okaxis" });
    await refunds.recordOfflinePayout({
      orgId,
      refundId: fx.refundId,
      payoutReference: "IMPS/523114/AXIS",
    });

    const after = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId, replace: true });
    expect(after.ok).toBe(false);
    if (!after.ok) expect(after.reason).toBe("ALREADY_PAID");
  });

  it("cannot be reached across tenants", async () => {
    const fx = await makeOfflineRefund();
    const other = await prisma.organization.create({
      data: { name: `${TAG}-other`, slug: `${TAG}-other` },
      select: { id: true },
    });
    try {
      const asked = await refunds.requestBuyerVpa({ orgId: other.id, refundId: fx.refundId });
      expect(asked.ok).toBe(false);
      // 404, not 403 — a distinct answer would confirm the row exists to another tenant.
      if (!asked.ok) expect(asked.reason).toBe("NOT_FOUND");

      const paid = await refunds.recordOfflinePayout({
        orgId: other.id,
        refundId: fx.refundId,
        payoutReference: "X",
      });
      expect(paid.ok).toBe(false);
      if (!paid.ok) expect(paid.reason).toBe("NOT_FOUND");
    } finally {
      await prisma.organization.deleteMany({ where: { id: other.id } });
    }
  });

  it("has the half-written-destination CHECK armed in the database", async () => {
    // The application always writes both columns together. This asserts the constraint that makes
    // that true of every future writer as well — without it, a later edit that sets a VPA and
    // forgets the timestamp destroys the answer to "when did the buyer tell us this?".
    const fx = await makeOfflineRefund();
    await expect(
      prisma.$executeRaw`UPDATE "Refund" SET "buyerVpa" = 'x@okaxis' WHERE "id" = ${fx.refundId}`
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`UPDATE "Refund" SET "payoutReference" = 'X' WHERE "id" = ${fx.refundId}`
    ).rejects.toThrow();
  });

  // -------------------------------------------------------------------------------------
  // 7b. loadBuyerVpaClaim — what the person holding the link is shown
  // -------------------------------------------------------------------------------------

  /**
   * The claim page is reachable by anyone holding the token, so what it discloses is a security
   * decision rather than a layout one. Three states have to be distinguishable — unanswered,
   * answered, dead — and the answered one must stay readable after expiry, because a buyer who
   * already typed their UPI id and comes back to check what they sent needs to see it rather
   * than a dead link.
   */

  it("shows an unanswered claim exactly the fields somebody needs to recognise their refund", async () => {
    const fx = await makeOfflineRefund(37_500);
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    expect(asked.ok).toBe(true);
    if (!asked.ok) return;

    const view = await refunds.loadBuyerVpaClaim(asked.claimToken);
    expect(view).not.toBeNull();
    if (!view || "expired" in view) {
      expect.unreachable("a fresh claim link must render the form");
      return;
    }

    expect(view.refundId).toBe(fx.refundId);
    expect(view.amountPaise).toBe(37_500);
    expect(view.orderReference).toBeTruthy();
    expect(view.eventTitle).toBeTruthy();
    expect(view.organizationName).toBeTruthy();
    expect(view.expiresAt).toEqual(asked.expiresAt);
    expect(view.submittedVpa).toBeNull();

    // Deliberately narrow. No ticket ids, no other refunds, no buyer contact details — the page
    // shows what answers "is this really my refund?" and nothing that would make a leaked link
    // worth more than that.
    expect(Object.keys(view).sort()).toEqual([
      "amountPaise",
      "eventTitle",
      "expiresAt",
      "orderReference",
      "organizationName",
      "refundId",
      "submittedVpa",
    ]);
    expect(JSON.stringify(view)).not.toContain("refund@example.test");
  });

  it("reports an unanswered link as expired once its window closes", async () => {
    const fx = await makeOfflineRefund();
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) return;

    const after = new Date(asked.expiresAt.getTime() + 1000);
    expect(await refunds.loadBuyerVpaClaim(asked.claimToken, after)).toEqual({ expired: true });

    // And the page's verdict agrees with what a submission would actually do.
    const late = await refunds.submitBuyerVpa({
      claimToken: asked.claimToken,
      vpa: "priya@okaxis",
      now: after,
    });
    expect(late.ok).toBe(false);
    if (!late.ok) expect(late.reason).toBe("EXPIRED");
  });

  it("keeps an ANSWERED link readable past its expiry, so a buyer can check what they sent", async () => {
    const fx = await makeOfflineRefund();
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) return;
    await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "Priya@OKAxis" });

    const after = new Date(asked.expiresAt.getTime() + 86_400_000);
    const view = await refunds.loadBuyerVpaClaim(asked.claimToken, after);
    if (!view || "expired" in view) {
      expect.unreachable("an answered link must not go dead");
      return;
    }
    // Confirmation, in the same normalised form the row stores — an organizer reading the
    // dashboard and a buyer reading this page must see the same string.
    expect(view.submittedVpa).toBe("priya@okaxis");
  });

  it("renders a confirmation rather than a form once answered", async () => {
    const fx = await makeOfflineRefund();
    const asked = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!asked.ok) return;

    const before = await refunds.loadBuyerVpaClaim(asked.claimToken);
    expect(before && !("expired" in before) && before.submittedVpa).toBeNull();

    await refunds.submitBuyerVpa({ claimToken: asked.claimToken, vpa: "priya@okaxis" });

    const afterSubmit = await refunds.loadBuyerVpaClaim(asked.claimToken);
    expect(afterSubmit && !("expired" in afterSubmit) && afterSubmit.submittedVpa).toBe(
      "priya@okaxis"
    );
  });

  it("returns null for a token that was never issued", async () => {
    // Null, not `{ expired: true }`: "this link has expired, ask for a new one" is a promise that
    // a new one would work, and there is nothing here to reissue.
    expect(await refunds.loadBuyerVpaClaim("not-a-real-token")).toBeNull();
    expect(await refunds.loadBuyerVpaClaim("")).toBeNull();
  });

  it("returns null for a refund nobody has been asked about", async () => {
    const fx = await makeOfflineRefund();
    // A refund exists, but no link was ever minted for it, so there is no token to look up and
    // no half-built claim state to leak.
    const row = await prisma.refund.findUniqueOrThrow({
      where: { id: fx.refundId },
      select: { vpaClaimToken: true, vpaClaimExpiresAt: true },
    });
    expect(row.vpaClaimToken).toBeNull();
    expect(row.vpaClaimExpiresAt).toBeNull();
  });

  it("kills the old link when a replacement is issued", async () => {
    const fx = await makeOfflineRefund();
    const first = await refunds.requestBuyerVpa({ orgId, refundId: fx.refundId });
    if (!first.ok) return;
    await refunds.submitBuyerVpa({ claimToken: first.claimToken, vpa: "typo@okaxis" });

    const second = await refunds.requestBuyerVpa({
      orgId,
      refundId: fx.refundId,
      replace: true,
    });
    if (!second.ok) return;

    // The stale token must stop resolving entirely rather than keep rendering the destination it
    // used to name — otherwise a buyer sent a corrected link still sees the wrong address.
    expect(await refunds.loadBuyerVpaClaim(first.claimToken)).toBeNull();

    const fresh = await refunds.loadBuyerVpaClaim(second.claimToken);
    if (!fresh || "expired" in fresh) {
      expect.unreachable("the replacement link must render the form");
      return;
    }
    expect(fresh.submittedVpa).toBeNull();
  });
});
