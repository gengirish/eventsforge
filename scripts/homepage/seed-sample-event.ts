/**
 * Homepage QA: put ONE published, on-sale fixture event into a LOCAL database, or remove it.
 *
 *   npx tsx scripts/homepage/seed-sample-event.ts          # seed
 *   npx tsx scripts/homepage/seed-sample-event.ts --remove # purge the fixture org
 *
 * Refuses a non-loopback DATABASE_URL — this must never touch production.
 */
import { disconnect, purge, seedOrg } from "../../tests/e2e/helpers";

const TAG = "homepage-qa-fixture";
const url = process.env.DATABASE_URL ?? "";
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error("Refusing: DATABASE_URL is not a loopback database.");
  process.exit(1);
}

async function main() {
  await purge(TAG);
  if (process.argv.includes("--remove")) {
    console.log("removed", TAG);
    return;
  }
  const seeded = await seedOrg({
    tag: TAG,
    orgName: "Fixture Org (QA)",
    collectionVpa: "fixture@upi",
    collectionVpaName: "Fixture Org",
    events: [
      {
        slug: `${TAG}-run`,
        title: "QA Fixture Event",
        status: "PUBLISHED",
        startsInDays: 10,
        city: "bengaluru",
        paymentMode: "UPI_VPA",
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: 50 }],
      },
    ],
  });
  console.log("seeded", seeded.eventIds);
}

main().finally(disconnect);
