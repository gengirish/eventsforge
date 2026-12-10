/**
 * Proves the ISR half of "available ignores active holds" against a PRODUCTION build.
 *
 * `next dev` does not cache `/e/[slug]`, so no dev-server test can reproduce the bug: only
 * `next build && next start` serves the 60-second ISR page. Run:
 *
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/eventsforge?schema=public
 *   export DIRECT_URL="$DATABASE_URL"
 *   npx next build && npx next start -p 3170 &
 *   node scripts/verify-availability-isr.mjs http://127.0.0.1:3170
 *
 * It seeds a throwaway org with one 100-seat free tier, warms the page ("100 available"), takes
 * a hold for 3 through the real `/api/checkout/hold`, and reloads. With on-demand revalidation
 * the reload reads "97 available" at once; without it, the cached page still says 100. It then
 * lapses the hold in the database and polls until the page says 100 again (the loader reaps
 * before it reads; the page regenerates within `revalidate`, 60 s, because nothing revalidates
 * on a mere expiry), and finally deletes what it created.
 *
 * Refuses a non-loopback DATABASE_URL: never point this at production. Exit code 1 on failure.
 */
import { PrismaClient } from "@prisma/client";

const base = process.argv[2] ?? "http://127.0.0.1:3170";
const dbUrl = process.env.DATABASE_URL ?? "";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(dbUrl)) {
  console.error("Refusing to run: DATABASE_URL must be a loopback database.");
  process.exit(2);
}

const prisma = new PrismaClient();
const tag = `isr-${Date.now()}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function available(slug) {
  const res = await fetch(`${base}/e/${slug}`, { cache: "no-store" });
  const html = await res.text();
  const m = html.match(/class="numeric[^"]*">(\d+)<\/span>\s*available/);
  return { status: res.status, cache: res.headers.get("x-nextjs-cache"), count: m ? Number(m[1]) : null };
}

let failed = false;
function check(label, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  ${detail ?? ""}`);
  if (!ok) failed = true;
}

const org = await prisma.organization.create({
  data: { name: tag, slug: tag, plan: "PRO" },
});
try {
  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      slug: tag,
      title: `ISR availability ${tag}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      paymentMode: "GATEWAY",
    },
  });
  const tier = await prisma.ticketType.create({
    data: { eventId: event.id, name: "General", pricePaise: 0, quantityTotal: 100, maxPerOrder: 10 },
  });

  // Two reads so the second is a cache HIT: this is the page a visitor had open before the hold.
  const first = await available(tag);
  const second = await available(tag);
  check("page warm at 100", first.count === 100 && second.count === 100, JSON.stringify([first, second]));

  const hold = await fetch(`${base}/api/checkout/hold`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.250" },
    body: JSON.stringify({
      eventId: event.id,
      buyer: { name: "ISR Buyer", email: `buyer@${tag}.test` },
      items: [{ ticketTypeId: tier.id, quantity: 3 }],
    }),
  });
  check("hold taken", hold.status === 201, `status ${hold.status}`);

  // On-demand revalidation is applied before the hold response returns, so one read is enough;
  // allow a short retry for the regeneration itself.
  let after = await available(tag);
  for (let i = 0; i < 5 && after.count !== 97; i++) {
    await sleep(500);
    after = await available(tag);
  }
  check("reload right after the hold reads 97", after.count === 97, JSON.stringify(after));

  await prisma.hold.updateMany({
    where: { eventId: event.id, status: "ACTIVE" },
    data: { expiresAt: new Date(Date.now() - 60_000) },
  });
  let lapsed = await available(tag);
  const deadline = Date.now() + 75_000;
  while (lapsed.count !== 100 && Date.now() < deadline) {
    await sleep(3000);
    lapsed = await available(tag);
  }
  check("a lapsed hold is back to 100 within one revalidate window", lapsed.count === 100, JSON.stringify(lapsed));
} finally {
  await prisma.organization.deleteMany({ where: { id: org.id } });
  await prisma.$disconnect();
}
process.exit(failed ? 1 : 0);
