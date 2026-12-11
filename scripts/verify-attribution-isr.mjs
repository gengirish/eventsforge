/**
 * Proves PLAN-ORDER-ATTRIBUTION.md D3 against a PRODUCTION build: a tagged link
 * (`/e/<slug>?utm_source=…`) is served from the same ISR cache entry as the bare URL. Attribution
 * is captured in the browser precisely so the server never reads `searchParams`; if a later edit
 * reads them in `/e/[slug]` or `/o/[orgSlug]`, every tagged link from a campaign becomes a cache
 * miss and a database render. `next dev` does not cache, so only this can see it. Run:
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/eventsforge?schema=public
 *   export DIRECT_URL="$DATABASE_URL"
 *   npx next build && npx next start -p 3170 &
 *   node scripts/verify-attribution-isr.mjs http://127.0.0.1:3170
 * Seeds a throwaway org and published event, warms both pages, then requests them with UTM tags
 * and expects `x-nextjs-cache: HIT` and no tag value echoed into the HTML. Deletes what it made.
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
const tag = `isr-attr-${Date.now()}`;
const marker = `ZQ${Date.now().toString(36)}`; // a tag value no page could contain by chance
const tagged = `?utm_source=instagram&utm_medium=social&utm_campaign=launch&utm_content=${marker}`;

let failed = false;
function check(label, ok, detail) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  ${detail ?? ""}`);
  if (!ok) failed = true;
}

async function get(path) {
  const res = await fetch(`${base}${path}`, { cache: "no-store" });
  const html = await res.text();
  return { status: res.status, cache: res.headers.get("x-nextjs-cache"), html };
}

/** Request until the route reports a cache HIT (first hit renders, second may be STALE/HIT). */
async function warm(path) {
  for (let i = 0; i < 6; i++) {
    const r = await get(path);
    if (r.status === 200 && r.cache === "HIT") return r;
    await new Promise((res) => setTimeout(res, 500));
  }
  return get(path);
}

const org = await prisma.organization.create({ data: { name: tag, slug: tag, plan: "PRO" } });
try {
  await prisma.event.create({
    data: {
      orgId: org.id,
      slug: tag,
      title: `ISR attribution ${tag}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      paymentMode: "GATEWAY",
      ticketTypes: { create: [{ name: "Free", pricePaise: 0, quantityTotal: 100 }] },
    },
  });

  for (const path of [`/e/${tag}`, `/o/${tag}`]) {
    const bare = await warm(path);
    check(`${path} warms to a cache HIT`, bare.status === 200 && bare.cache === "HIT", `status=${bare.status} cache=${bare.cache}`);

    const withTags = await get(`${path}${tagged}`);
    check(
      `${path}${tagged.slice(0, 24)}… is served from the same cache entry`,
      withTags.status === 200 && withTags.cache === "HIT",
      `status=${withTags.status} cache=${withTags.cache}`
    );
    check(`${path} never echoes a tag value into server HTML`, !withTags.html.includes(marker));
  }
} finally {
  await prisma.organization.delete({ where: { id: org.id } });
  await prisma.$disconnect();
}
process.exit(failed ? 1 : 0);
