import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seatsAvailable } from "@/lib/seats";

/**
 * `seatsAvailable()` — the one display definition of "seats left" — and its parity with the SQL
 * predicate in `takeHold()`, which is the real guard.
 *
 * The pure half runs anywhere. The parity half needs Postgres (skipped without `DATABASE_URL`):
 * a copy of the arithmetic that agrees with itself proves nothing, so the check is behavioural —
 * `takeHold()` for exactly `seatsAvailable()` seats succeeds, for one more is refused.
 */

describe("seatsAvailable (pure)", () => {
  it("is total - held - sold", () => {
    expect(seatsAvailable({ quantityTotal: 100, quantityHeld: 3, quantitySold: 10 })).toBe(87);
  });

  it("counts an active hold: 100 seats, 3 held reads 97", () => {
    expect(seatsAvailable({ quantityTotal: 100, quantityHeld: 3, quantitySold: 0 })).toBe(97);
  });

  it("is floored at 0, never negative", () => {
    expect(seatsAvailable({ quantityTotal: 5, quantityHeld: 4, quantitySold: 4 })).toBe(0);
  });
});

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `seats-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!RAW_DATABASE_URL)("seatsAvailable matches takeHold (real Postgres)", () => {
  let prisma: PrismaClient;
  let inventory: typeof import("@/lib/inventory");
  let orgId: string;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    inventory = await import("@/lib/inventory");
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

  /** A tier with some sold and some held. The counters are written directly: no ledger needed. */
  async function fixture(slug: string) {
    const event = await prisma.event.create({
      data: {
        orgId,
        slug: `${TAG}-${slug}`,
        title: `Parity ${slug}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
        paymentMode: "GATEWAY",
      },
      select: { id: true },
    });
    const tier = await prisma.ticketType.create({
      data: {
        eventId: event.id,
        name: "General",
        pricePaise: 0,
        quantityTotal: 30,
        quantitySold: 7,
        quantityHeld: 5,
        minPerOrder: 1,
        maxPerOrder: 30,
      },
      select: { id: true, quantityTotal: true, quantityHeld: true, quantitySold: true },
    });
    return { eventId: event.id, tier };
  }

  it("takeHold for exactly seatsAvailable() seats succeeds", async () => {
    const { eventId, tier } = await fixture("exact");
    const left = seatsAvailable(tier);
    expect(left).toBe(18);
    const r = await inventory.takeHold({
      eventId,
      items: [{ ticketTypeId: tier.id, quantity: left }],
    });
    expect(r.ok).toBe(true);
  });

  it("takeHold for one more than seatsAvailable() is refused SOLD_OUT", async () => {
    const { eventId, tier } = await fixture("plusone");
    const r = await inventory.takeHold({
      eventId,
      items: [{ ticketTypeId: tier.id, quantity: seatsAvailable(tier) + 1 }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("SOLD_OUT");
  });

  it("the public loader reaps an expired hold before reading, and counts an active one", async () => {
    const { eventId, tier } = await fixture("loader");
    // Start from a clean ledger so the counters are exactly what the holds say.
    await prisma.ticketType.update({
      where: { id: tier.id },
      data: { quantityTotal: 100, quantitySold: 0, quantityHeld: 0 },
    });
    const h = await inventory.takeHold({ eventId, items: [{ ticketTypeId: tier.id, quantity: 3 }] });
    expect(h.ok).toBe(true);
    const event = await prisma.event.findUniqueOrThrow({
      where: { id: eventId },
      select: { slug: true },
    });
    const { loadPublicEvent } = await import("@/components/public/data");

    const live = await loadPublicEvent(event.slug);
    expect(live?.tiers[0].quantityAvailable).toBe(97);

    // The hold lapses but nobody reaps it: the row still says held until the loader does.
    await prisma.hold.updateMany({
      where: { eventId, status: "ACTIVE" },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const after = await loadPublicEvent(event.slug);
    expect(after?.tiers[0].quantityAvailable).toBe(100);
  });
});
