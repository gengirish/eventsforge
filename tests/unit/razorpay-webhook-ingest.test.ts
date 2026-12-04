import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@prisma/client";

/**
 * `ingestEvent()` against a REAL Postgres: insert-first replay protection, and the re-claim that
 * lets a retry of a TRANSIENTLY failed delivery run again (review finding 4).
 *
 *   DATABASE_URL=postgresql://postgres:postgres@localhost:55987/eventsforge DIRECT_URL=$DATABASE_URL \
 *     npx vitest run tests/unit/razorpay-webhook-ingest.test.ts --hookTimeout=120000 --testTimeout=30000
 *
 * The bug: a handler failure answers 500 so Razorpay retries, and the retry carries the same event
 * id, so it lost the insert and was answered "duplicate" without running anything. "Please retry"
 * was never retried. The re-claim is a conditional UPDATE, so the concurrency test below is real
 * `Promise.all` against Postgres rather than a mock that agrees with itself.
 *
 * Every row is written under a per-run `provider`, so nothing here can collide with the real
 * receivers' rows, and `afterAll` deletes exactly those.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const PROVIDER = `ingest-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

let prisma: PrismaClient;
let events: typeof import("@/lib/razorpay-webhook-events");

let seq = 0;
const eventId = () => `evt_${PROVIDER}_${++seq}`;

function ingest(id: string, handle: () => Promise<void>) {
  return events.ingestEvent({
    provider: PROVIDER,
    eventId: id,
    eventType: "payment.captured",
    payload: { test: true },
    handle,
    logPrefix: "[ingest-test]",
  });
}

describe.skipIf(!RAW_DATABASE_URL)("ingestEvent (real Postgres)", () => {
  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    events = await import("@/lib/razorpay-webhook-events");
    await prisma.$queryRaw`SELECT 1`;
    vi.spyOn(console, "error").mockImplementation(() => {});
  }, 120_000);

  afterAll(async () => {
    await prisma.webhookEvent.deleteMany({ where: { provider: PROVIDER } });
    await prisma.$disconnect();
    vi.restoreAllMocks();
  }, 60_000);

  it("a retry of a delivery that FAILED transiently runs the handler again and marks it processed", async () => {
    const id = eventId();
    const handle = vi.fn(async () => {});
    handle.mockRejectedValueOnce(new Error("WRITE_FAILED: connection reset"));

    expect(await ingest(id, handle)).toBe("failed");
    const failed = await prisma.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: PROVIDER, eventId: id } } });
    expect(failed.processedAt).toBeNull();
    expect(failed.error).toContain("WRITE_FAILED");

    // Before the fix this was "duplicate" and the handler never ran a second time.
    expect(await ingest(id, handle)).toBe("processed");
    expect(handle).toHaveBeenCalledTimes(2);
    const done = await prisma.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: PROVIDER, eventId: id } } });
    expect(done.processedAt).toBeInstanceOf(Date);
    expect(done.error).toBeNull();
    // Same row, not a second one.
    expect(done.id).toBe(failed.id);

    // And once processed, a further retry is a duplicate again.
    expect(await ingest(id, handle)).toBe("duplicate");
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("an ACKNOWLEDGED delivery (unmatched, out of scope) is never re-run", async () => {
    const id = eventId();
    const handle = vi.fn(async () => {
      throw new events.UnmatchedPaymentError("ORDER_NOT_FOUND: no order for order_x (payment pay_x)");
    });

    expect(await ingest(id, handle)).toBe("acknowledged");
    const row = await prisma.webhookEvent.findUniqueOrThrow({ where: { provider_eventId: { provider: PROVIDER, eventId: id } } });
    expect(row.error?.startsWith(events.ACKNOWLEDGED_ERROR_PREFIX)).toBe(true);
    expect(row.error).toContain("ORDER_NOT_FOUND");

    expect(await ingest(id, handle)).toBe("duplicate");
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("a delivery still in flight (no error recorded yet) is not re-claimed by a concurrent retry", async () => {
    const id = eventId();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = vi.fn(async () => gate);
    const first = ingest(id, slow);
    // Let the first delivery insert its row and enter the handler.
    for (let i = 0; i < 50 && !(await prisma.webhookEvent.findUnique({ where: { provider_eventId: { provider: PROVIDER, eventId: id } } })); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const retry = vi.fn(async () => {});
    expect(await ingest(id, retry)).toBe("duplicate");
    expect(retry).not.toHaveBeenCalled();
    release();
    expect(await first).toBe("processed");
  });

  it("concurrent retries of one failed delivery re-run it EXACTLY once", async () => {
    const id = eventId();
    expect(await ingest(id, async () => { throw new Error("transient"); })).toBe("failed");

    const handle = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => ingest(id, handle)));

    expect(handle).toHaveBeenCalledTimes(1);
    expect(outcomes.filter((o) => o === "processed")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "duplicate")).toHaveLength(7);
  });
});
