import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";

/**
 * Shared e2e fixtures.
 *
 * Not a spec file — Playwright's default `testMatch` is `**\/*.@(spec|test).*`, so this is
 * imported, never collected.
 *
 * Three things live here because every spec needed them and two specs had already grown
 * their own copy: reading `.env.local`, deciding whether a database is present, and seeding
 * a disposable organization.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Environment
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The test process does not inherit `.env.local` — playwright.config.ts loads it for the
 * webServer only. Specs that talk to the database directly, or that need to present the real
 * CRON_SECRET, have to load it themselves.
 *
 * Existing values win: on CI there is no `.env.local` at all and the workflow supplies these
 * through the job environment, so this must never clobber what is already set.
 */
export function loadEnvLocal(): void {
  const path = resolve(process.cwd(), ".env.local");
  if (!existsSync(path)) return;

  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

loadEnvLocal();

/** A missing database is a skip, not a failure (CLAUDE.md "Conventions"). */
export const hasDatabase = Boolean(process.env.DATABASE_URL);

/**
 * The value the dev server will actually compare against. playwright.config.ts hands the
 * webServer `process.env` plus `.env.local`, so after `loadEnvLocal()` this process holds the
 * same value the server does — which is what makes a "correct secret is accepted" assertion
 * possible rather than only its negative.
 */
export const cronSecret = process.env.CRON_SECRET ?? null;

// ─────────────────────────────────────────────────────────────────────────────
// Database
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One client per spec file, created lazily so a spec that skips for want of a database never
 * constructs one (PrismaClient throws at construction when DATABASE_URL is unset).
 */
let client: PrismaClient | null = null;

export function db(): PrismaClient {
  if (!client) client = new PrismaClient();
  return client;
}

export async function disconnect(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = null;
  }
}

/**
 * Delete everything a tag owns. `Organization -> Admin/Event/TicketType/...` is
 * ON DELETE CASCADE at the Postgres level, so removing the org is the whole tree; the second
 * delete covers the case where a spec created an Admin but never got as far as an org.
 */
export async function purge(tag: string): Promise<void> {
  const prisma = db();
  await prisma.organization.deleteMany({ where: { slug: { startsWith: tag } } });
  await prisma.admin.deleteMany({ where: { clerkUserId: { startsWith: tag } } });
}

// ─────────────────────────────────────────────────────────────────────────────
// Seeding
// ─────────────────────────────────────────────────────────────────────────────

export type SeedTier = {
  name: string;
  pricePaise: number;
  quantityTotal: number;
  quantitySold?: number;
  quantityHeld?: number;
  maxPerOrder?: number;
  sortOrder?: number;
};

export type SeedEvent = {
  slug: string;
  title: string;
  status?: "DRAFT" | "PUBLISHED" | "CANCELLED";
  summary?: string;
  /** Negative values put the event in the past, which is what drives the "ended" branch. */
  startsInDays?: number;
  durationHours?: number;
  isOnline?: boolean;
  onlineUrl?: string;
  venueName?: string;
  city?: string;
  tiers?: SeedTier[];
};

/**
 * Seed an organization, an OWNER admin, and any number of events with tiers — directly through
 * Prisma rather than through the UI.
 *
 * The dashboard spec deliberately drives the console for its own flow; these fixtures are the
 * *precondition* for testing a different surface, and pushing them through six forms would
 * make a public-page assertion fail whenever an unrelated dashboard input was renamed.
 * Everything created carries `tag` in its slug and is removed by `purge(tag)`.
 */
export async function seedOrg(options: {
  tag: string;
  orgName?: string;
  about?: string;
  verified?: boolean;
  events?: SeedEvent[];
}): Promise<{
  orgId: string;
  orgSlug: string;
  adminId: string;
  clerkUserId: string;
  eventIds: Record<string, string>;
}> {
  const prisma = db();
  const { tag } = options;

  const org = await prisma.organization.create({
    data: {
      name: options.orgName ?? `Fixture Org ${tag}`,
      slug: tag,
      about: options.about,
      verified: options.verified ?? false,
    },
    select: { id: true, slug: true },
  });

  const admin = await prisma.admin.create({
    data: {
      orgId: org.id,
      clerkUserId: `${tag}-owner`,
      email: `owner@${tag}.test`,
      name: "Fixture Owner",
      role: "OWNER",
    },
    select: { id: true, clerkUserId: true },
  });

  const eventIds: Record<string, string> = {};

  for (const spec of options.events ?? []) {
    const startsInDays = spec.startsInDays ?? 21;
    const startsAt = new Date(Date.now() + startsInDays * 86_400_000);
    const endsAt = new Date(startsAt.getTime() + (spec.durationHours ?? 8) * 3_600_000);
    const status = spec.status ?? "PUBLISHED";

    const event = await prisma.event.create({
      data: {
        orgId: org.id,
        slug: `${tag}-${spec.slug}`,
        title: spec.title,
        summary: spec.summary,
        category: "TECH",
        status,
        // A PUBLISHED event with a null publishedAt is a state the app never writes; seeding
        // one would make the fixture, not the product, the thing under test.
        publishedAt: status === "PUBLISHED" ? new Date() : null,
        cancelledAt: status === "CANCELLED" ? new Date() : null,
        startsAt,
        endsAt,
        timezone: "Asia/Kolkata",
        isOnline: spec.isOnline ?? false,
        onlineUrl: spec.onlineUrl,
        venueName: spec.venueName ?? (spec.isOnline ? null : "Fixture Hall"),
        city: spec.city ?? (spec.isOnline ? null : "bengaluru"),
        ticketTypes: {
          create: (spec.tiers ?? []).map((tier, i) => ({
            name: tier.name,
            pricePaise: tier.pricePaise,
            quantityTotal: tier.quantityTotal,
            quantitySold: tier.quantitySold ?? 0,
            quantityHeld: tier.quantityHeld ?? 0,
            maxPerOrder: tier.maxPerOrder ?? 10,
            sortOrder: tier.sortOrder ?? i,
          })),
        },
      },
      select: { id: true },
    });

    eventIds[spec.slug] = event.id;
  }

  return {
    orgId: org.id,
    orgSlug: org.slug,
    adminId: admin.id,
    clerkUserId: admin.clerkUserId,
    eventIds,
  };
}

/** The headers `src/lib/auth.ts` reads in Clerk's place under `E2E_BYPASS_CLERK=1`. */
export function identity(clerkUserId: string, email = `${clerkUserId}@fixture.test`) {
  return {
    "x-e2e-clerk-user-id": clerkUserId,
    "x-e2e-clerk-email": email,
    "x-e2e-clerk-name": "Fixture Admin",
  };
}
