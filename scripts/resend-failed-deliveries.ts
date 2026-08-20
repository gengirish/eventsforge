/**
 * Re-send the ticket email for paid orders whose delivery never landed.
 *
 *   npx dotenv -e .env.vercel.local -- tsx scripts/resend-failed-deliveries.ts
 *                                                            # dry run (default) — lists only
 *   ... --order EF-KW3V6X --execute                           # send one, by reference
 *   ... --execute                                             # send every pending one
 *
 * Dry-run by default, per the convention every script here follows: this emails real people.
 *
 * ── Why a script rather than the dashboard ───────────────────────────────────
 *
 * `POST /api/orders/[id]/resend` is org-scoped through `requireRole()`, so clearing a backlog
 * that spans several organizations means signing in as each owner in turn. `resendOrderDelivery()`
 * takes the org as an argument instead, so one run covers all of them. It is the same function
 * the route delegates to — this adds no new path to delivery, and in particular no path that
 * mints, moves a counter or touches money.
 *
 * The rate limit is deliberately not reproduced here. It exists to stop one attendee's inbox
 * being filled by repeated dashboard clicks; a human running a script against a listed set of
 * orders is the case it was never aimed at, and re-imposing it would just make a legitimate
 * backlog take fifteen minutes of sleeping.
 *
 * ── What counts as "pending" ─────────────────────────────────────────────────
 *
 * `deliveredAt IS NULL OR deliveryError IS NOT NULL`, restricted to PAID. Both halves matter:
 * an order that has never been sent has a null timestamp and no error, and an order whose
 * *second* recipient failed carries both a timestamp and an error.
 *
 * ── Two preflight checks, because both failures are silent ───────────────────
 *
 * `sendEmail()` answers `NOT_CONFIGURED` when the AgentMail keys are absent and `deliverOrder()`
 * refuses a localhost base URL — both come back as an ordinary per-order delivery failure, so a
 * run with the wrong env file would print thirty red lines that look like a provider outage.
 * They are checked once, up front, and the run aborts rather than starting.
 */

import { prisma } from "../src/lib/prisma";
import { resendOrderDelivery } from "../src/lib/checkout";
import { isAgentMailConfigured } from "../src/lib/agentmail";
import { siteUrl, unusableBaseUrl } from "../src/lib/site-url";

type Args = { execute: boolean; order: string | null; org: string | null };

function parseArgs(argv: string[]): Args {
  const value = (flag: string): string | null => {
    const i = argv.indexOf(flag);
    return i === -1 ? null : (argv[i + 1] ?? null);
  };
  return {
    execute: argv.includes("--execute"),
    order: value("--order"),
    org: value("--org"),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const base = siteUrl();
  const unusable = unusableBaseUrl(base);
  if (unusable) {
    console.error(`Refusing to run: ${unusable}`);
    console.error("Pull the production env first: vercel env pull .env.vercel.local");
    process.exitCode = 1;
    return;
  }
  if (!isAgentMailConfigured()) {
    console.error("Refusing to run: AgentMail is not configured (AGENTMAIL_API_KEY / AGENTMAIL_INBOX).");
    process.exitCode = 1;
    return;
  }

  const orders = await prisma.order.findMany({
    where: {
      status: "PAID",
      OR: [{ deliveredAt: null }, { deliveryError: { not: null } }],
      ...(args.order ? { reference: args.order } : {}),
      ...(args.org ? { org: { slug: args.org } } : {}),
    },
    select: {
      id: true,
      orgId: true,
      reference: true,
      buyerEmail: true,
      createdAt: true,
      deliveredAt: true,
      deliveryError: true,
      org: { select: { name: true } },
      event: { select: { title: true } },
      _count: { select: { tickets: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  console.log(`Links will be composed against ${base}`);
  console.log(`${orders.length} paid order(s) pending delivery${args.execute ? "" : "  [dry run]"}\n`);

  for (const o of orders) {
    const label = `${o.reference}  ${o.buyerEmail}  ${o._count.tickets} ticket(s)  ${o.org.name} / ${o.event.title}`;

    if (!args.execute) {
      console.log(`  would resend  ${label}`);
      if (o.deliveryError) console.log(`                last error: ${o.deliveryError.split("\n")[0]}`);
      continue;
    }

    const result = await resendOrderDelivery({ orderId: o.id, orgId: o.orgId });
    if (result.ok) {
      console.log(`  SENT     ${label}\n           → ${result.toEmails.join(", ")}`);
    } else {
      console.log(`  FAILED   ${label}\n           ${result.reason}: ${result.message.split("\n")[0]}`);
    }
  }

  if (!args.execute && orders.length > 0) {
    console.log("\nNothing was sent. Re-run with --execute.");
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
