/**
 * ── OBSOLETE since 2026-12-06 ── The GATEWAY rail was re-opened for new events two days after it
 * was retired. Do NOT run `--execute`: it would move live GATEWAY events onto UPI_VPA against the
 * organizer's choice. The dry run still lists legacy gateway back-office, which is harmless.
 *
 * Finish retiring the GATEWAY rail — the operator half of migration
 * 20261204120000_retire_gateway_rail (product decision of 2026-12-04: IntelliForge stops
 * collecting buyer money into its own Razorpay merchant account).
 *
 *   node --env-file=.env.local scripts/retire-gateway.mjs             # dry run (default)
 *   node --env-file=.env.local scripts/retire-gateway.mjs --execute   # move what can be moved
 *
 * Dry-run by default, per the convention every script here follows.
 *
 * ── What is left after the migration ───────────────────────────────────────────
 *
 * The migration moved every GATEWAY event to UPI_VPA except one shape: a PUBLISHED event whose
 * sales window is still open (`endsAt > now()`) and whose organization has no usable
 * `collectionVpa`. Moving that one would manufacture the state `PATCH /api/events/[id]` refuses
 * to publish — a live page on which `createPendingOrder()` answers every paid cart
 * `UPI_NOT_CONFIGURED` — so it was left selling on the old rail. Once its organizer saves a
 * collection VPA, `--execute` moves it.
 *
 * `--execute` moves ONLY GATEWAY events whose organization has a usable `collectionVpa` right
 * now, whatever their status, plus any organization whose `defaultPaymentMode` is still GATEWAY.
 * One transaction. The event rows are locked FOR UPDATE and their organizations FOR SHARE, so a
 * concurrent `PUT /api/org` clearing the VPA cannot slip between the usability check and the
 * write.
 *
 * ── What it never touches ──────────────────────────────────────────────────────
 *
 * Orders, refunds, settlements, webhook rows. `Order.paymentModeSnapshot` is the rail an order
 * was really sold on, and relabelling a GATEWAY order makes a real Razorpay payment
 * unrefundable (`isGatewayRefundable()`) and invisible to the settlement claim. The legacy
 * back-office counts printed below are informational: they are the gateway money the owner
 * still has to settle and refund by hand, through the existing admin routes.
 */
import { Prisma, PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const execute = process.argv.slice(2).includes("--execute");

/**
 * A copy of `VPA_PATTERN` / `isValidVpa()` in src/lib/upi.ts — this script is plain ESM and
 * cannot import that TypeScript module. It must stay byte-identical to the original: the
 * checkout path and the publish guard both call `isValidVpa()`, and an event this script calls
 * "usable" on a looser rule is a live page that refuses every cart.
 */
const VPA_PATTERN = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

function isValidVpa(vpa) {
  if (typeof vpa !== "string") return false;
  return VPA_PATTERN.test(vpa.trim());
}

function heading(text) {
  console.log(`\n${text}\n${"─".repeat(text.length)}`);
}

/**
 * Every event still on GATEWAY, with its organization's collection VPA. Raw SQL so the execute
 * path can take row locks on both tables in the same statement that reads them.
 */
function loadGatewayEvents(client, { lock }) {
  return client.$queryRaw`
    SELECT e."id", e."slug", e."status"::text AS "status", e."endsAt", e."timezone",
           o."id" AS "orgId", o."slug" AS "orgSlug", o."collectionVpa"
    FROM "Event" e
    JOIN "Organization" o ON o."id" = e."orgId"
    WHERE e."paymentMode" = 'GATEWAY'
    ORDER BY o."slug", e."slug"
    ${lock ? Prisma.sql`FOR UPDATE OF e FOR SHARE OF o` : Prisma.empty}`;
}

function describe(event, now) {
  const live = event.status === "PUBLISHED" && event.endsAt > now;
  const usable = isValidVpa(event.collectionVpa ?? "");
  return { ...event, live, usable };
}

function printEvents(events, verdict) {
  if (events.length === 0) {
    console.log("  (none)");
    return;
  }
  for (const e of events) {
    const outcome = verdict ?? (e.usable ? "would move" : "refused");
    console.log(
      `  ${`${e.orgSlug} / ${e.slug}`.padEnd(56)} ${e.status.padEnd(9)} ` +
        `endsAt=${e.endsAt.toISOString()} (${e.timezone})${e.live ? " LIVE" : ""}  ` +
        `collectionVpa=${e.usable ? "usable" : "NOT usable"}  → ${outcome}`
    );
  }
}

try {
  heading(
    execute
      ? "RETIRE GATEWAY (executing)"
      : "RETIRE GATEWAY (dry run — pass --execute to move events and org defaults)"
  );

  const now = new Date();
  const events = (await loadGatewayEvents(prisma, { lock: false })).map((e) => describe(e, now));

  heading(`Events still on GATEWAY: ${events.length}`);
  printEvents(events);

  const gatewayOrgs = await prisma.organization.findMany({
    where: { defaultPaymentMode: "GATEWAY" },
    select: { slug: true, name: true },
    orderBy: { slug: "asc" },
  });
  heading(`Organizations whose defaultPaymentMode is GATEWAY: ${gatewayOrgs.length}`);
  if (gatewayOrgs.length === 0) console.log("  (none)");
  for (const o of gatewayOrgs) console.log(`  ${o.slug.padEnd(48)} "${o.name}"`);

  // ── Informational: the legacy back-office still owed on money already taken ──
  heading("Legacy GATEWAY back-office (informational — this script changes none of it)");
  const [unsettled, inFlight, refunds] = await Promise.all([
    // The settlement claim (src/lib/settlements.ts) takes status = 'PAID' gateway orders with
    // no settlementId. A count here is net the owner has not yet paid out to organizers.
    prisma.order.aggregate({
      where: { paymentModeSnapshot: "GATEWAY", status: "PAID", settlementId: null },
      _count: { _all: true },
      _sum: { totalPaise: true },
    }),
    // A PENDING order that reached Razorpay may still be recovered by the reconcile sweep
    // (recoverPayments()) — gateway money that can still arrive.
    prisma.order.count({
      where: { paymentModeSnapshot: "GATEWAY", status: "PENDING", razorpayOrderId: { not: null } },
    }),
    prisma.refund.groupBy({
      by: ["status"],
      where: { status: { in: ["PENDING", "FAILED"] }, order: { paymentModeSnapshot: "GATEWAY" } },
      _count: { _all: true },
      _sum: { amountPaise: true },
    }),
  ]);
  const rupees = (paise) => `₹${((paise ?? 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
  console.log(
    `  PAID GATEWAY orders not yet in a settlement : ${unsettled._count._all}` +
      `  (buyer totals ${rupees(unsettled._sum.totalPaise)})`
  );
  console.log(`  PENDING GATEWAY orders sent to Razorpay     : ${inFlight}`);
  for (const status of ["PENDING", "FAILED"]) {
    const row = refunds.find((r) => r.status === status);
    console.log(
      `  ${status.padEnd(7)} refunds on GATEWAY orders           : ${row?._count._all ?? 0}` +
        `  (${rupees(row?._sum.amountPaise)})`
    );
  }

  if (!execute) {
    const movable = events.filter((e) => e.usable).length;
    console.log(
      `\nDry run. Nothing was changed. --execute would move ${movable} event(s) and ` +
        `${gatewayOrgs.length} organization default(s), and refuse ${events.length - movable} event(s).`
    );
  } else {
    const result = await prisma.$transaction(async (tx) => {
      // Re-read under lock: the dry-run list above is advisory, this is what decides.
      const locked = (await loadGatewayEvents(tx, { lock: true })).map((e) => describe(e, new Date()));
      const move = locked.filter((e) => e.usable);
      const refuse = locked.filter((e) => !e.usable);

      const movedEvents = await tx.event.updateMany({
        where: { id: { in: move.map((e) => e.id) }, paymentMode: "GATEWAY" },
        data: { paymentMode: "UPI_VPA" },
      });
      const movedOrgs = await tx.organization.updateMany({
        where: { defaultPaymentMode: "GATEWAY" },
        data: { defaultPaymentMode: "UPI_VPA" },
      });
      return { move, refuse, movedEvents: movedEvents.count, movedOrgs: movedOrgs.count };
    });

    heading(`Moved ${result.movedEvents} event(s) to UPI_VPA`);
    printEvents(result.move, "moved");
    heading(`Moved ${result.movedOrgs} organization default(s) to UPI_VPA`);
    heading(`Still refused (left on GATEWAY): ${result.refuse.length}`);
    printEvents(result.refuse, "refused");
    if (result.refuse.some((e) => e.live)) {
      console.log(
        "\n  A LIVE event above is still selling through IntelliForge's merchant account." +
          "\n  Ask its organizer to save a collection UPI id under Settings, then re-run --execute."
      );
    }
  }
} finally {
  await prisma.$disconnect();
}
