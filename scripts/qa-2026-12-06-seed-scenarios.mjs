/**
 * Recreate the QA pass's scenarios (05/12/2026) in a LOCAL database, so each fix can be looked
 * at by hand in `npm run dev` against data shaped like what production showed.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/eventsforge?schema=public \
 *   DIRECT_URL=$DATABASE_URL node scripts/qa-2026-12-06-seed-scenarios.mjs              # dry run
 *   ... node scripts/qa-2026-12-06-seed-scenarios.mjs --execute                          # create
 *   ... node scripts/qa-2026-12-06-seed-scenarios.mjs --execute --clerk-user-id=user_abc # as you
 *   ... node scripts/qa-2026-12-06-seed-scenarios.mjs --purge --execute                  # delete all
 *
 * **Local only.** It refuses any DATABASE_URL whose host is not loopback, and it never reads
 * `.env.local` (that file is production). Do not run it with `--env-file=.env.local`.
 *
 * Dry-run by default, per the convention every script here follows: it prints what it would
 * create and writes nothing.
 *
 * ── What it creates (one organization, slug `qa-scenarios-<stamp>`) ─────────────
 *
 *   D1  "Test Event"                         CANCELLED, 2 PAID orders with ISSUED tickets, ₹2 each,
 *                                            no refunds -> "Refunds not started (2)", 2 sold.
 *   D2  "Kannada Rajyotsava 2026"            PUBLISHED, upcoming, UPI. One PENDING unpaid order
 *                                            (no claim, no tickets), and one PENDING order whose
 *                                            UTR claim is 10 days old -> "Awaiting > 7 days".
 *   D6  "Pooja"                              DRAFT with one PAID order and an ISSUED ticket.
 *   D8  "Finished Meetup"                    PUBLISHED, ended yesterday, no door PIN -> "Ended",
 *                                            and no "No PIN set" warning on /dashboard/scan.
 *   D3  "Unlimited Run"                      PUBLISHED, upcoming, capacity 1,000,000 on a FREE
 *                                            org -> listed as grandfathered on /dashboard/billing.
 *   D9  "Settlement-Test"                    PUBLISHED, upcoming, listed -> a candidate for
 *                                            scripts/qa-2026-12-06-hide-test-events.mjs.
 *   D4  payout VPA == collection VPA         the Settings warning asks for a confirmation.
 *
 * The owner Admin is `qa-scenarios-owner-<stamp>` unless you pass `--clerk-user-id=<your dev
 * Clerk user id>`. With the default id, use the e2e bypass (`E2E_BYPASS_CLERK=1`, header
 * `x-e2e-clerk-user-id`), as the Playwright suite does. A Clerk user already attached to another
 * org cannot be reused (`Admin.clerkUserId` is unique), so purge first if you seeded before.
 *
 * Paid rows are written directly, as `tests/e2e/helpers.ts` `seedTicket()` does, with
 * `quantitySold` set to match, so `TicketType_quantity_check` holds and the dashboard counters
 * agree with the tickets. No money moves; no email is sent; nothing calls Razorpay.
 *
 * Not reproduced: D2's "1 held ~45 days later" stale hold (a hold needs the inventory primitives
 * and expires on the next reap anyway).
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const args = process.argv.slice(2);
const execute = args.includes("--execute");
const purge = args.includes("--purge");
const clerkArg = args.find((a) => a.startsWith("--clerk-user-id="));

const SLUG_PREFIX = "qa-scenarios-";
const DAY = 86_400_000;
const HOUR = 3_600_000;

function loopbackOnly() {
  const raw = process.env.DATABASE_URL;
  if (!raw) return "DATABASE_URL is not set.";
  let host;
  try {
    host = new URL(raw).hostname;
  } catch {
    return "DATABASE_URL is not a URL.";
  }
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    return `Refusing: DATABASE_URL points at "${host}", not a loopback host. This script seeds local test data only.`;
  }
  return null;
}

const refusal = loopbackOnly();
if (refusal) {
  console.error(refusal);
  process.exit(1);
}

const prisma = new PrismaClient();
const stamp = Date.now().toString(36);
const orgSlug = `${SLUG_PREFIX}${stamp}`;
const clerkUserId = clerkArg ? clerkArg.slice("--clerk-user-id=".length) : `qa-scenarios-owner-${stamp}`;
const now = Date.now();
let refN = 0;
const nextRef = () => `QA${stamp.toUpperCase()}${String.fromCharCode(65 + refN++)}`;

const PLAN = [
  { key: "d1", title: "Test Event", status: "CANCELLED", startsIn: 3 * DAY, paidOrders: 2 },
  { key: "d2", title: "Kannada Rajyotsava 2026", status: "PUBLISHED", startsIn: 14 * DAY, pending: true },
  { key: "d6", title: "Pooja", status: "DRAFT", startsIn: 7 * DAY, paidOrders: 1 },
  { key: "d8", title: "Finished Meetup", status: "PUBLISHED", startsIn: -2 * DAY, durationHours: 30 },
  { key: "d3", title: "Unlimited Run", status: "PUBLISHED", startsIn: 21 * DAY, capacity: 1_000_000 },
  { key: "d9", title: "Settlement-Test", status: "PUBLISHED", startsIn: 30 * DAY },
];

async function doPurge() {
  const orgs = await prisma.organization.findMany({
    where: { slug: { startsWith: SLUG_PREFIX } },
    select: { id: true, slug: true },
  });
  console.log(`Seeded orgs found: ${orgs.length}`);
  for (const o of orgs) console.log(`  ${o.slug}`);
  if (!execute) {
    console.log("\nDry run: nothing deleted. Add --execute to delete them (the org cascade removes everything).");
    return;
  }
  // Delete the organization, never just its orders: Hold.orderId is ON DELETE SET NULL, so an
  // order-only cleanup leaves holds propping up quantitySold (CLAUDE.md "Testing").
  const res = await prisma.organization.deleteMany({ where: { slug: { startsWith: SLUG_PREFIX } } });
  await prisma.admin.deleteMany({ where: { clerkUserId: { startsWith: "qa-scenarios-owner-" } } });
  console.log(`Deleted ${res.count} org(s).`);
}

async function paidOrder(tx, { orgId, eventId, tierId, pricePaise, n }) {
  const reference = nextRef();
  const order = await tx.order.create({
    data: {
      orgId,
      eventId,
      reference,
      status: "PAID",
      buyerName: `QA Buyer ${n}`,
      buyerEmail: `buyer${n}-${stamp}@qa-scenarios.test`,
      subtotalPaise: pricePaise,
      totalPaise: pricePaise,
      paidAt: new Date(now - 40 * DAY),
      paymentModeSnapshot: "UPI_VPA",
      // A verified UPI order carries a synthesized manual_ reference, so it is an offline refund.
      razorpayPaymentId: `manual_${reference.toLowerCase()}`,
      upiUtr: `${String(now).slice(-9)}${String(refN).padStart(3, "0")}`,
      paymentClaimedAt: new Date(now - 40 * DAY),
      verifiedAt: new Date(now - 40 * DAY),
      items: { create: [{ ticketTypeId: tierId, quantity: 1, unitPricePaise: pricePaise, tierNameSnapshot: "General" }] },
    },
    select: { id: true },
  });
  await tx.ticket.create({
    data: {
      orgId,
      eventId,
      orderId: order.id,
      ticketTypeId: tierId,
      token: randomBytes(32).toString("base64url"),
      code: `${reference}-01`,
      attendeeName: `QA Attendee ${n}`,
      attendeeEmail: `attendee${n}-${stamp}@qa-scenarios.test`,
      status: "ISSUED",
    },
  });
  return reference;
}

async function pendingOrder(tx, { orgId, eventId, tierId, pricePaise, claimedDaysAgo }) {
  const reference = nextRef();
  const claimed = claimedDaysAgo !== undefined;
  await tx.order.create({
    data: {
      orgId,
      eventId,
      reference,
      status: "PENDING",
      buyerName: claimed ? "QA Waiting Buyer" : "QA Unpaid Buyer",
      buyerEmail: `pending-${reference.toLowerCase()}@qa-scenarios.test`,
      subtotalPaise: pricePaise,
      totalPaise: pricePaise,
      paymentModeSnapshot: "UPI_VPA",
      ...(claimed
        ? {
            upiUtr: `${String(now).slice(-9)}${String(refN).padStart(3, "0")}`,
            paymentClaimedAt: new Date(now - claimedDaysAgo * DAY),
          }
        : {}),
      items: { create: [{ ticketTypeId: tierId, quantity: 1, unitPricePaise: pricePaise, tierNameSnapshot: "General" }] },
    },
  });
  return reference;
}

async function seed() {
  console.log(`Organization ${orgSlug} (FREE plan), owner Admin clerkUserId=${clerkUserId}`);
  for (const p of PLAN) console.log(`  ${p.key.toUpperCase()}  ${p.status.padEnd(9)}  "${p.title}"`);
  if (!execute) {
    console.log("\nDry run: nothing written. Add --execute to create it.");
    return;
  }

  const taken = await prisma.admin.findUnique({ where: { clerkUserId }, select: { orgId: true } });
  if (taken) {
    console.error(`Refusing: clerkUserId ${clerkUserId} already belongs to an org. Run --purge --execute first.`);
    process.exitCode = 1;
    return;
  }

  const report = await prisma.$transaction(
    async (tx) => {
      const org = await tx.organization.create({
        data: {
          name: "QA Scenarios",
          slug: orgSlug,
          plan: "FREE",
          // D4: the same id on both sides, as production had it.
          payoutVpa: "qa-scenarios@okicici",
          collectionVpa: "qa-scenarios@okicici",
          collectionVpaName: "QA Scenarios",
          defaultPaymentMode: "UPI_VPA",
        },
        select: { id: true },
      });
      await tx.admin.create({
        data: { orgId: org.id, clerkUserId, email: `owner-${stamp}@qa-scenarios.test`, name: "QA Owner", role: "OWNER" },
      });

      const lines = [];
      for (const p of PLAN) {
        const startsAt = new Date(now + p.startsIn);
        const endsAt = new Date(startsAt.getTime() + (p.durationHours ?? 4) * HOUR);
        const sold = p.paidOrders ?? 0;
        const event = await tx.event.create({
          data: {
            orgId: org.id,
            slug: `${orgSlug}-${p.key}`,
            title: p.title,
            category: "OTHER",
            status: p.status,
            paymentMode: "UPI_VPA",
            startsAt,
            endsAt,
            timezone: "Asia/Kolkata",
            city: "bengaluru",
            venueName: "QA Hall",
            publishedAt: p.status === "PUBLISHED" || p.status === "CANCELLED" ? new Date(now - 45 * DAY) : null,
            cancelledAt: p.status === "CANCELLED" ? new Date(now - DAY) : null,
            ticketTypes: {
              create: [
                { name: "General", pricePaise: 200, quantityTotal: p.capacity ?? 100, quantitySold: sold },
              ],
            },
          },
          select: { id: true, ticketTypes: { select: { id: true } } },
        });
        const tierId = event.ticketTypes[0].id;
        const refs = [];
        for (let i = 1; i <= sold; i++) {
          refs.push(await paidOrder(tx, { orgId: org.id, eventId: event.id, tierId, pricePaise: 200, n: refN + 1 }));
        }
        if (p.pending) {
          refs.push(await pendingOrder(tx, { orgId: org.id, eventId: event.id, tierId, pricePaise: 200 }));
          refs.push(
            await pendingOrder(tx, { orgId: org.id, eventId: event.id, tierId, pricePaise: 200, claimedDaysAgo: 10 })
          );
        }
        lines.push(`  ${p.key.toUpperCase()}  /dashboard/events/${event.id}  ${refs.join(" ")}`);
      }
      return lines;
    },
    { timeout: 60_000 }
  );

  console.log("\nCreated:");
  for (const l of report) console.log(l);
  console.log(`\nPublic org page: /o/${orgSlug}`);
}

(purge ? doPurge() : seed())
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
