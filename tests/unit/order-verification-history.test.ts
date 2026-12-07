/**
 * `OrderVerificationEvent` — the append-only record of an organizer's verify / reject decisions
 * on a direct-UPI order (QA P1-3). `Order.verificationNote` held only the last write, a reject
 * overwrote it with a machine string, and nothing rendered any of it.
 *
 * Every property worth testing here is a statement about *when a row exists*, and two of them are
 * decided by Postgres rather than by application code, so this runs against a real database
 * (skipped without `DATABASE_URL`, like `upi.test.ts`):
 *
 *   - **A reject writes its event in the same statement as the UPDATE**, so a reject that loses
 *     its race writes nothing. A separate INSERT afterwards would leave a window with an order
 *     cleared and no record, or a record for a clear that never happened.
 *   - **Only the verify that won the claim records VERIFIED.** Two concurrent verifies are the
 *     webhook-versus-client-fallback race; exactly one gets `alreadyPaid: false`.
 *
 * Plus the read side: org scope, ordering, and the legacy fallback for orders decided before the
 * table existed.
 */

import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `ovh-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const BUYER = { name: "Asha Menon", email: "asha@example.com", phone: "9876543210" };

let prisma: PrismaClient;
let checkout: typeof import("@/lib/checkout");
let data: typeof import("@/components/dashboard/data");
const createdOrgIds: string[] = [];

function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "10");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

let utrCounter = 0;
function utr(): string {
  utrCounter += 1;
  return String(300_000_000_000 + (Date.now() % 100_000_000) * 100 + (utrCounter % 100)).slice(0, 12);
}

async function makeOrg() {
  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
  const org = await prisma.organization.create({
    data: {
      name: slug,
      slug,
      platformFeeBps: 0,
      platformFeeFlatPaise: 0,
      feeBearer: "BUYER",
      collectionVpa: "eventsforge.test@okhdfcbank",
      collectionVpaName: "Fixture Events",
      defaultPaymentMode: "UPI_VPA",
      plan: "PRO",
    },
    select: { id: true },
  });
  createdOrgIds.push(org.id);
  return { orgId: org.id, slug };
}

async function makeAdmin(orgId: string, name: string | null, email?: string) {
  const a = await prisma.admin.create({
    data: {
      orgId,
      clerkUserId: `${TAG}-${Math.random().toString(36).slice(2, 10)}`,
      email: email ?? `${(name ?? "anon").toLowerCase()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
      name,
      role: "MANAGER",
    },
    select: { id: true, email: true },
  });
  return a;
}

/** A claimed UPI order: org, admin, order with a UTR on file. */
async function makeClaimedOrder(adminName: string | null = "Priya") {
  const { orgId, slug } = await makeOrg();
  const admin = await makeAdmin(orgId, adminName);
  const event = await prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      paymentMode: "UPI_VPA",
    },
    select: { id: true },
  });
  const tier = await prisma.ticketType.create({
    data: { eventId: event.id, name: "General", pricePaise: 100_000, sortOrder: 0, quantityTotal: 50, maxPerOrder: 10 },
    select: { id: true },
  });
  const created = await checkout.createPendingOrder({
    eventId: event.id,
    buyer: BUYER,
    items: [{ ticketTypeId: tier.id, quantity: 1 }],
  });
  if (!created.ok) throw new Error(`fixture order failed: ${created.reason}`);
  const order = created.order;
  const value = utr();
  const claim = await checkout.claimUpiPayment({ orderId: order.id, utr: value });
  if (!claim.ok) throw new Error(`fixture claim failed: ${claim.reason}`);
  return { orgId, admin, order, utr: value, eventId: event.id };
}

const events = (orderId: string) =>
  prisma.orderVerificationEvent.findMany({ where: { orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

const sessionFor = (orgId: string, adminId = "x") =>
  ({ adminId, orgId, role: "MANAGER", email: "x@example.com", clerkUserId: "x" }) as import("@/lib/auth").Session;

describe.skipIf(!RAW_DATABASE_URL)("order verification history (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    data = await import("@/components/dashboard/data");
    checkout.setOrderDeliveryHandler(async () => ({ ok: true }));
  }, 120_000);

  afterAll(async () => {
    checkout?.setOrderDeliveryHandler(null);
    if (createdOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  it("a verify with a note writes exactly one VERIFIED event with actor, note and the reference", async () => {
    const { orgId, admin, order, utr: value } = await makeClaimedOrder("Priya");
    const res = await checkout.verifyUpiPayment({
      orderId: order.id,
      adminId: admin.id,
      note: "  Matched HDFC statement  ",
      orgId,
    });
    expect(res.ok && !res.alreadyPaid).toBe(true);

    const rows = await events(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orgId,
      action: "VERIFIED",
      adminId: admin.id,
      actorLabel: "Priya",
      note: "Matched HDFC statement",
      utr: value,
    });
  });

  it("an admin with no name is labelled by email", async () => {
    const { orgId, admin, order } = await makeClaimedOrder(null);
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: admin.id, orgId });
    const [row] = await events(order.id);
    expect(row.actorLabel).toBe(admin.email);
    expect(row.note).toBeNull();
  });

  it("two concurrent verifies write exactly one event", async () => {
    const { orgId, admin, order } = await makeClaimedOrder();
    const other = await makeAdmin(orgId, "Second");
    const [a, b] = await Promise.all([
      checkout.verifyUpiPayment({ orderId: order.id, adminId: admin.id, note: "a", orgId }),
      checkout.verifyUpiPayment({ orderId: order.id, adminId: other.id, note: "b", orgId }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect([a, b].filter((r) => r.ok && !r.alreadyPaid)).toHaveLength(1);
    expect(await events(order.id)).toHaveLength(1);
  });

  it("a verify on an already-paid order records nothing further", async () => {
    const { orgId, admin, order } = await makeClaimedOrder();
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: admin.id, orgId });
    const again = await checkout.verifyUpiPayment({ orderId: order.id, adminId: admin.id, note: "again", orgId });
    expect(again.ok && again.alreadyPaid).toBe(true);
    expect(await events(order.id)).toHaveLength(1);
  });

  it("a failed verify writes nothing", async () => {
    // No claim on file: refused before the mint.
    const { orgId, slug } = await makeOrg();
    const admin = await makeAdmin(orgId, "Priya");
    const event = await prisma.event.create({
      data: {
        orgId, slug, title: slug, status: "PUBLISHED", publishedAt: new Date(),
        startsAt: new Date(Date.now() + 86_400_000), endsAt: new Date(Date.now() + 2 * 86_400_000),
        paymentMode: "UPI_VPA",
      },
      select: { id: true },
    });
    const tier = await prisma.ticketType.create({
      data: { eventId: event.id, name: "G", pricePaise: 50_000, sortOrder: 0, quantityTotal: 5, maxPerOrder: 5 },
      select: { id: true },
    });
    const created = await checkout.createPendingOrder({
      eventId: event.id, buyer: BUYER, items: [{ ticketTypeId: tier.id, quantity: 1 }],
    });
    if (!created.ok) throw new Error("fixture");
    const res = await checkout.verifyUpiPayment({ orderId: created.order.id, adminId: admin.id, orgId });
    expect(res.ok).toBe(false);
    expect(await events(created.order.id)).toHaveLength(0);

    // A foreign org id is ORDER_NOT_FOUND and likewise writes nothing.
    const { orgId: otherOrg } = await makeOrg();
    const foreign = await checkout.verifyUpiPayment({ orderId: created.order.id, adminId: admin.id, orgId: otherOrg });
    expect(foreign.ok).toBe(false);
    expect(await events(created.order.id)).toHaveLength(0);
  });

  it("a reject writes a REJECTED event in the same statement, keeping the cleared reference", async () => {
    const { orgId, admin, order, utr: value } = await makeClaimedOrder("Priya");
    const res = await checkout.rejectUpiClaim({ orderId: order.id, adminId: admin.id, note: "Not in statement", orgId });
    expect(res.ok).toBe(true);

    const rows = await events(order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      orgId,
      action: "REJECTED",
      adminId: admin.id,
      actorLabel: "Priya",
      note: "Not in statement",
      utr: value,
    });
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { upiUtr: true } });
    expect(o.upiUtr).toBeNull();
  });

  it("a reject that loses its race writes no event", async () => {
    const { orgId, admin, order } = await makeClaimedOrder();
    // Two rejects at once: one clears the claim, the other matches zero rows.
    const [a, b] = await Promise.all([
      checkout.rejectUpiClaim({ orderId: order.id, adminId: admin.id, note: "a", orgId }),
      checkout.rejectUpiClaim({ orderId: order.id, adminId: admin.id, note: "b", orgId }),
    ]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect(await events(order.id)).toHaveLength(1);

    // A reject after the order is paid is refused and writes nothing further.
    const paid = await makeClaimedOrder();
    await checkout.verifyUpiPayment({ orderId: paid.order.id, adminId: paid.admin.id, orgId: paid.orgId });
    const late = await checkout.rejectUpiClaim({ orderId: paid.order.id, adminId: paid.admin.id, orgId: paid.orgId });
    expect(late.ok).toBe(false);
    const rows = await events(paid.order.id);
    expect(rows.map((r) => r.action)).toEqual(["VERIFIED"]);
  });

  it("reject, re-claim, verify produces an ordered history", async () => {
    const { orgId, admin, order } = await makeClaimedOrder("Priya");
    const rejectedAt = new Date(Date.now() - 60_000);
    await checkout.rejectUpiClaim({ orderId: order.id, adminId: admin.id, note: "typo", orgId, now: rejectedAt });
    const second = utr();
    const claim = await checkout.claimUpiPayment({ orderId: order.id, utr: second });
    expect(claim.ok).toBe(true);
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: admin.id, note: "found it", orgId });

    const history = await data.loadOrderVerificationHistory(sessionFor(orgId), order.id);
    expect(history.map((h) => [h.action, h.note, h.actor])).toEqual([
      ["REJECTED", "typo", "Priya"],
      ["VERIFIED", "found it", "Priya"],
    ]);
    expect(Date.parse(history[0].at)).toBeLessThan(Date.parse(history[1].at));
    expect(history[1].utr).toBe(second);
  });

  it("the loader is org-scoped", async () => {
    const { orgId, admin, order } = await makeClaimedOrder();
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: admin.id, orgId });
    const { orgId: other } = await makeOrg();
    expect(await data.loadOrderVerificationHistory(sessionFor(other), order.id)).toEqual([]);
    expect(await data.loadOrderVerificationHistory(sessionFor(orgId), order.id)).toHaveLength(1);
  });

  it("falls back to the live admin when the snapshot is missing, and to a neutral phrase when gone", async () => {
    const { orgId, admin, order } = await makeClaimedOrder("Priya");
    await prisma.orderVerificationEvent.create({
      data: { orgId, orderId: order.id, action: "VERIFIED", adminId: admin.id, actorLabel: null },
    });
    await prisma.orderVerificationEvent.create({
      data: { orgId, orderId: order.id, action: "REJECTED", adminId: "gone-admin", actorLabel: null, createdAt: new Date(Date.now() + 1000) },
    });
    const h = await data.loadOrderVerificationHistory(sessionFor(orgId), order.id);
    expect(h.map((e) => e.actor)).toEqual(["Priya", "an organizer"]);
  });

  it("legacy fallback: a verified order with no events synthesizes one entry from the columns", async () => {
    const { orgId, admin, order } = await makeClaimedOrder("Priya");
    const at = new Date("2026-12-01T08:18:00.000Z");
    await prisma.order.update({
      where: { id: order.id },
      data: { verifiedAt: at, verifiedByAdminId: admin.id, verificationNote: "Matched statement" },
    });
    const h = await data.loadOrderVerificationHistory(sessionFor(orgId), order.id);
    expect(h).toEqual([
      { action: "VERIFIED", at: at.toISOString(), actor: "Priya", note: "Matched statement", utr: null },
    ]);
  });

  it("legacy fallback: a machine-written rejection note is parsed and its prefix stripped", async () => {
    const { orgId, admin, order } = await makeClaimedOrder("Priya");
    const iso = "2026-12-01T09:00:00.000Z";
    await prisma.order.update({
      where: { id: order.id },
      data: {
        verifiedByAdminId: admin.id,
        verificationNote: `UPI_CLAIM_REJECTED at ${iso} by ${admin.id} (utr 123456789012): amount did not match`,
      },
    });
    const h = await data.loadOrderVerificationHistory(sessionFor(orgId), order.id);
    expect(h).toEqual([
      { action: "REJECTED", at: iso, actor: "Priya", note: "amount did not match", utr: "123456789012" },
    ]);
    expect(JSON.stringify(h)).not.toContain("UPI_CLAIM_REJECTED");

    // No reason given: the note is null, not an empty string.
    await prisma.order.update({
      where: { id: order.id },
      data: { verificationNote: `UPI_CLAIM_REJECTED at ${iso} by ${admin.id}` },
    });
    const bare = await data.loadOrderVerificationHistory(sessionFor(orgId), order.id);
    expect(bare[0]).toMatchObject({ action: "REJECTED", note: null, utr: null });
  });

  it("an order with nothing decided has no history", async () => {
    const { orgId, order } = await makeClaimedOrder();
    expect(await data.loadOrderVerificationHistory(sessionFor(orgId), order.id)).toEqual([]);
  });

  it("deleting the order cascades its events", async () => {
    const { orgId, admin, order } = await makeClaimedOrder();
    await checkout.rejectUpiClaim({ orderId: order.id, adminId: admin.id, orgId });
    await prisma.order.delete({ where: { id: order.id } });
    expect(await events(order.id)).toHaveLength(0);
  });
});
