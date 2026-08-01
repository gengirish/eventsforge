/**
 * Development seed. Run with `npm run db:seed` (loads .env.local via dotenv-cli).
 *
 * Phase 0 has no models worth seeding yet — the organizer console and event editor
 * arrive in phase 1. This exists so `npm run db:seed` and the `prisma.seed` hook in
 * package.json resolve to a real file instead of failing with ENOENT.
 *
 * TODO(phase 1 · ef-schema): seed one Organization + OWNER Admin + a published Event
 * with two TicketType tiers, so a fresh clone has something to click through.
 * Keep it idempotent (upsert by slug) — a seed that fails on second run is a seed
 * nobody runs.
 */
import { prisma } from "../src/lib/prisma";

async function main() {
  const orgCount = await prisma.organization.count();
  console.log(
    `[seed] connected. ${orgCount} organization(s) present. Nothing to seed yet.`
  );
}

main()
  .catch((error) => {
    console.error("[seed] failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
