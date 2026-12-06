import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * On-demand revalidation of `/e/<slug>` after seat-count changes.
 *
 * `next/cache` is mocked: what is asserted is *which path* each real function asks Next to
 * revalidate and that a failing revalidation never fails the money path. The DB half drives the
 * real `createPendingOrder()` / `markOrderPaid()` / `cancelPendingOrder()` against Postgres.
 */

const revalidatePath = vi.fn();
/**
 * The throw lives outside the `vi.fn`, because vitest reports an error thrown *by a mock* as the
 * test's own failure even when the code under test caught it.
 */
let outsideRequest = false;
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    revalidatePath(p);
    if (outsideRequest) throw new Error("Invariant: static generation store missing");
  },
}));

describe("revalidateEventPage (pure)", () => {
  beforeEach(() => {
    revalidatePath.mockReset();
    outsideRequest = false;
  });

  it("revalidates /e/<slug>", async () => {
    const { revalidateEventPage } = await import("@/lib/revalidate-event");
    revalidateEventPage("my-event");
    expect(revalidatePath).toHaveBeenCalledWith("/e/my-event");
    expect(revalidatePath).toHaveBeenCalledTimes(1);
  });

  it("adds the listings only when asked", async () => {
    const { revalidateEventPage } = await import("@/lib/revalidate-event");
    revalidateEventPage("my-event", { orgSlug: "acme", listings: true });
    expect(revalidatePath.mock.calls.map((c) => c[0])).toEqual(["/e/my-event", "/", "/o/acme"]);
  });

  it("swallows a throwing revalidatePath", async () => {
    outsideRequest = true;
    const { revalidateEventPage } = await import("@/lib/revalidate-event");
    expect(() => revalidateEventPage("my-event", { orgSlug: "a", listings: true })).not.toThrow();
    expect(revalidatePath).toHaveBeenCalledTimes(3);
  });
});

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `reval-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!RAW_DATABASE_URL)("seat changes revalidate the event page (real Postgres)", () => {
  let prisma: PrismaClient;
  let checkout: typeof import("@/lib/checkout");
  let orgId: string;
  let seq = 0;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
  }, 120_000);

  afterAll(async () => {
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  beforeEach(() => {
    revalidatePath.mockReset();
    outsideRequest = false;
  });

  async function fixture(quantityTotal = 10) {
    seq += 1;
    const slug = `${TAG}-${seq}`;
    const event = await prisma.event.create({
      data: {
        orgId,
        slug,
        title: `Reval ${seq}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
        paymentMode: "GATEWAY",
      },
      select: { id: true },
    });
    const tier = await prisma.ticketType.create({
      data: { eventId: event.id, name: "Free", pricePaise: 0, quantityTotal, maxPerOrder: 10 },
      select: { id: true },
    });
    return { slug, eventId: event.id, tierId: tier.id };
  }

  function hold(f: { eventId: string; tierId: string }, quantity = 1) {
    seq += 1;
    return checkout.createPendingOrder({
      eventId: f.eventId,
      buyer: { name: "Asha Rao", email: `asha${seq}@example.test` },
      items: [{ ticketTypeId: f.tierId, quantity }],
      form: { order: {}, tickets: Array.from({ length: quantity }, () => ({})) },
    });
  }

  const paths = () => revalidatePath.mock.calls.map((c) => c[0]);

  it("a successful hold revalidates /e/<slug>", async () => {
    const f = await fixture();
    const r = await hold(f);
    expect(r.ok).toBe(true);
    expect(paths()).toContain(`/e/${f.slug}`);
  });

  it("a refused hold revalidates nothing", async () => {
    const f = await fixture(1);
    const r = await hold(f, 2);
    expect(r.ok).toBe(false);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("a mint revalidates /e/<slug>", async () => {
    const f = await fixture();
    const r = await hold(f);
    if (!r.ok) throw new Error("hold failed");
    revalidatePath.mockReset();
    const paid = await checkout.markOrderPaid({
      orderId: r.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    expect(paths()).toContain(`/e/${f.slug}`);
  });

  it("cancelling a pending order revalidates the page and the listings", async () => {
    const f = await fixture();
    const r = await hold(f);
    if (!r.ok) throw new Error("hold failed");
    revalidatePath.mockReset();
    const cancelled = await checkout.cancelPendingOrder(r.order.id);
    expect(cancelled.seatsReturned).toBe(1);
    expect(paths()).toContain(`/e/${f.slug}`);
    expect(paths()).toContain("/");
    expect(paths()).toContain(`/o/${TAG}`);
  });

  it("a throwing revalidatePath fails neither a hold nor a mint nor a cancel", async () => {
    const f = await fixture();
    outsideRequest = true;
    const r = await hold(f);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const paid = await checkout.markOrderPaid({
      orderId: r.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    const f2 = await fixture();
    const r2 = await hold(f2);
    if (!r2.ok) throw new Error("hold failed");
    const cancelled = await checkout.cancelPendingOrder(r2.order.id);
    expect(cancelled.cancelled).toBe(true);
    const tier = await prisma.ticketType.findUniqueOrThrow({ where: { id: f.tierId } });
    expect(tier.quantitySold).toBe(1);
  });
});
