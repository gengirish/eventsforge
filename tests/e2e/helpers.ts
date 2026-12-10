import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { expect, type Locator, type Page } from "@playwright/test";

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
  /**
   * A comp-invite tier — public checkout cannot hold a seat on it at all, because `takeHold()`
   * carries the refusal as a conjunct in its conditional UPDATE.
   *
   * Stated here rather than left to the column default for the reason `SeedEvent.paymentMode`
   * gives at length: a schema default that later moves would silently reroute every seeded tier
   * into a neighbouring branch, and a green run would say nothing about it. It defaults to
   * `false`, which is what every tier written before invites existed is.
   */
  inviteOnly?: boolean;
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
  /**
   * Which payment rail this event sells on. **Explicit, and defaulted here rather than left to
   * the column** — that omission silently killed two assertions and is worth a paragraph.
   *
   * `Event.paymentMode` is `@default(UPI_VPA)` in the schema, but no real event is ever written
   * that way: `POST /api/events` always sends `input.paymentMode ?? org.defaultPaymentMode`, so
   * the column default is reachable only by a writer that bypasses the route — which is exactly
   * what this fixture is. When the UPI rail landed, every seeded event silently moved from the
   * gateway to direct UPI, and because the fixture orgs have no `collectionVpa`, a paid cart
   * started being refused `UPI_NOT_CONFIGURED` (409) one step *before* the gateway branch it was
   * supposed to be exercising. `checkout.spec.ts`'s "a paid cart fails closed when the gateway is
   * unconfigured" went on passing its final assertions — no order was PAID, no ticket existed —
   * while testing a completely different refusal. Only its status check caught it.
   *
   * So the fixture states the rail rather than inheriting one. `GATEWAY` is the default because
   * every spec written before the UPI rail assumed it; `upi.spec.ts` asks for `UPI_VPA` and pairs
   * it with a `collectionVpa` on the org, which is the only combination that can actually sell.
   * `razorpay-connect.spec.ts` asks for `RAZORPAY_CONNECT` and seeds the org's
   * `RazorpayConnection` row (or deliberately does not) itself.
   */
  paymentMode?: "GATEWAY" | "UPI_VPA" | "RAZORPAY_CONNECT";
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
  /**
   * Where *buyers* pay this organizer directly — `Organization.collectionVpa`, never
   * `payoutVpa`. A `UPI_VPA` event whose org has not set this cannot sell at all
   * (`UPI_NOT_CONFIGURED`), so the two options are set together or not at all.
   */
  collectionVpa?: string;
  collectionVpaName?: string;
  /** Seeds new events only. Every `SeedEvent` states its own rail, so this changes nothing here
   *  and exists for specs asserting on the settings surface itself. */
  defaultPaymentMode?: "GATEWAY" | "UPI_VPA" | "RAZORPAY_CONNECT";
  /**
   * `Organization.plan`. **Defaults to PRO here, deliberately not to the column's FREE.** Every
   * org starts on FREE in the product (2026-12-04), and FREE caps an event at 100 seats, one live
   * event, no FILE questions and no Razorpay Connect — so a fixture that inherited it would be
   * refused `PLAN_LIMIT` one step before whatever a spec set out to test, the same way an unstated
   * `paymentMode` once rerouted specs into the UPI branch. A spec about the limits passes `FREE`.
   */
  plan?: "FREE" | "PARTNER" | "PRO";
  /**
   * `Organization.whatsappEnabled` — the owner's own WhatsApp switch. **Defaults to true here,
   * deliberately not to the column's false**, for the reason `plan` defaults to PRO: WhatsApp is
   * opt-in per organization (2026-12-09), so an inherited `false` would skip every WhatsApp row one
   * step before what a spec set out to test. The deployment flag still decides whether anything can
   * send at all. A spec about the switch passes `false`.
   */
  whatsappEnabled?: boolean;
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
      collectionVpa: options.collectionVpa,
      collectionVpaName: options.collectionVpaName,
      ...(options.defaultPaymentMode ? { defaultPaymentMode: options.defaultPaymentMode } : {}),
      plan: options.plan ?? "PRO",
      whatsappEnabled: options.whatsappEnabled ?? true,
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
        // Stated, never inherited — see `SeedEvent.paymentMode`.
        paymentMode: spec.paymentMode ?? "GATEWAY",
        ticketTypes: {
          create: (spec.tiers ?? []).map((tier, i) => ({
            name: tier.name,
            pricePaise: tier.pricePaise,
            quantityTotal: tier.quantityTotal,
            quantitySold: tier.quantitySold ?? 0,
            quantityHeld: tier.quantityHeld ?? 0,
            maxPerOrder: tier.maxPerOrder ?? 10,
            sortOrder: tier.sortOrder ?? i,
            inviteOnly: tier.inviteOnly ?? false,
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

/**
 * A second admin in an existing org, at a role `seedOrg` does not create.
 *
 * `seedOrg` mints exactly one OWNER, and OWNER outranks everything (`requireRole` is ranked, not
 * equality) — so a spec asserting a role *floor* cannot say anything with that admin alone. Three
 * specs had already grown the same six-line `admin.create`; this is that, once.
 *
 * Returns the `clerkUserId`, because that is what `identity()` takes and therefore the only part
 * a spec ever uses.
 */
export async function seedAdmin(opts: {
  tag: string;
  orgId: string;
  role: "OWNER" | "MANAGER" | "SCANNER";
  /** Distinguishes two admins of the same role in one spec. */
  suffix?: string;
}): Promise<string> {
  const clerkUserId = `${opts.tag}-${opts.role.toLowerCase()}${opts.suffix ? `-${opts.suffix}` : ""}`;
  await db().admin.create({
    data: {
      orgId: opts.orgId,
      clerkUserId,
      email: `${clerkUserId}@${opts.tag}.test`,
      name: `Fixture ${opts.role}`,
      role: opts.role,
    },
  });
  return clerkUserId;
}

/** The headers `src/lib/auth.ts` reads in Clerk's place under `E2E_BYPASS_CLERK=1`. */
export function identity(clerkUserId: string, email = `${clerkUserId}@fixture.test`) {
  return {
    "x-e2e-clerk-user-id": clerkUserId,
    "x-e2e-clerk-email": email,
    "x-e2e-clerk-name": "Fixture Admin",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tickets, QR payloads and the door
// ─────────────────────────────────────────────────────────────────────────────

export type SeededTicket = {
  orderId: string;
  orderRef: string;
  ticketId: string;
  token: string;
  code: string;
};

/**
 * A PAID order with one ticket, written directly.
 *
 * `ticket-wallet.spec.ts` grew this first and the scanner and refund specs both needed it.
 * Seeding through `markOrderPaid()` would be more faithful, but it also drags the gateway,
 * the hold and the delivery stack into a fixture whose only job is "a ticket exists" — and a
 * scanner assertion should not fail because an unrelated email client changed.
 *
 * Counters are the caller's problem: pass `quantitySold` on the tier when a test asserts the
 * ledger, because nothing here moves it.
 */
export async function seedTicket(opts: {
  tag: string;
  orgId: string;
  eventId: string;
  ticketTypeId: string;
  attendeeName: string;
  suffix: string;
  status?: "ISSUED" | "REFUNDED" | "VOIDED";
  checkedInAt?: Date;
  checkedInById?: string | null;
  checkInSource?: string | null;
  totalPaise?: number;
  /**
   * The rail this order was settled on. **This is what decides whether a refund can go back
   * through Razorpay**, so a spec about offline refunds has to set it: `isGatewayRefundable()`
   * tests for the `pay_` prefix, and a synthesized `manual_…` id — what every UPI-verified and
   * cash-at-the-door order carries — correctly fails it. Left null, an order is *also* offline,
   * which is right for a free order and wrong as a stand-in for a gateway sale.
   */
  razorpayPaymentId?: string | null;
  /**
   * A connected-rail order (`RAZORPAY_CONNECT`) that went through Checkout carries both of these:
   * the CHECK `Order_connect_account` refuses a connected order with a gateway order id but no
   * account, so a realistic fixture sets them together.
   */
  razorpayOrderId?: string | null;
  razorpayAccountId?: string | null;
  paymentModeSnapshot?: "GATEWAY" | "UPI_VPA" | "RAZORPAY_CONNECT";
  buyerPhone?: string | null;
  attendeePhone?: string | null;
}): Promise<SeededTicket> {
  const prisma = db();
  const reference = `${opts.tag}-${opts.suffix}`.toUpperCase().slice(0, 40);
  const total = opts.totalPaise ?? 0;

  const order = await prisma.order.create({
    data: {
      orgId: opts.orgId,
      eventId: opts.eventId,
      reference,
      status: "PAID",
      buyerName: "Fixture Buyer",
      buyerEmail: `buyer-${opts.suffix}@${opts.tag}.test`,
      subtotalPaise: total,
      totalPaise: total,
      paidAt: new Date(),
      buyerPhone: opts.buyerPhone ?? null,
      razorpayPaymentId: opts.razorpayPaymentId ?? null,
      razorpayOrderId: opts.razorpayOrderId ?? null,
      razorpayAccountId: opts.razorpayAccountId ?? null,
      ...(opts.paymentModeSnapshot ? { paymentModeSnapshot: opts.paymentModeSnapshot } : {}),
    },
    select: { id: true },
  });

  const ticket = await prisma.ticket.create({
    data: {
      orgId: opts.orgId,
      eventId: opts.eventId,
      orderId: order.id,
      ticketTypeId: opts.ticketTypeId,
      token: randomBytes(32).toString("base64url"),
      code: `${reference}-01`,
      attendeeName: opts.attendeeName,
      attendeeEmail: `attendee-${opts.suffix}@${opts.tag}.test`,
      attendeePhone: opts.attendeePhone ?? null,
      status: opts.status ?? "ISSUED",
      checkedInAt: opts.checkedInAt ?? null,
      checkedInById: opts.checkedInById ?? null,
      checkInSource: opts.checkInSource ?? null,
    },
    select: { id: true, token: true, code: true },
  });

  return {
    orderId: order.id,
    orderRef: reference,
    ticketId: ticket.id,
    token: ticket.token,
    code: ticket.code,
  };
}

/**
 * The QR payload for a ticket: `{keyVersion}.{ticketId}.{HMAC(keyVersion.ticketId)}`.
 *
 * Duplicated from `src/lib/tickets.ts` rather than imported — Playwright's transform does not
 * resolve the `@/` alias, and no other spec imports from `src/`. The duplication is the point
 * of the test: if the server's format drifts from this one, the scanner specs fail, which is
 * exactly the signal wanted.
 *
 * The secret must match the dev server's. `playwright.config.ts` pins
 * `TICKET_SIGNING_SECRET` to `.env.local`'s value or `e2e_ticket_signing_secret`.
 */
export function signQr(ticketId: string, secret = ticketSigningSecret()): string {
  const raw = secret.includes(":") ? secret.split(",")[0] : `v1:${secret}`;
  const sep = raw.indexOf(":");
  const version = raw.slice(0, sep);
  const key = raw.slice(sep + 1);
  const digest = createHmac("sha256", key).update(`${version}.${ticketId}`, "utf8").digest("base64url");
  return `${version}.${ticketId}.${digest}`;
}

export function ticketSigningSecret(): string {
  return process.env.TICKET_SIGNING_SECRET || "e2e_ticket_signing_secret";
}

// ─────────────────────────────────────────────────────────────────────────────
// Server-streamed pages
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Wait for a server-streamed dashboard page to have exactly one rendering of `text`, inside
 * `<main>`.
 *
 * Right after `page.goto()` / `page.reload()` of a page behind a `loading.tsx` boundary, the
 * streamed content briefly exists twice: a hidden copy outside `<main>` while React stages it,
 * and the revealed copy inside. `getByRole` ignores the hidden one; `getByText`, `getByTestId`
 * and `getByLabel` do not, so a bare `page.getByText(...)` assertion polled during that window
 * fails with "strict mode violation: resolved to 2 elements" — and passes on retry. CI on
 * 2026-12-10 lost six order-page specs to exactly that.
 *
 * Call this once after navigating, with text (or a test id) the page is known to render. Waiting for the count
 * to settle at one (not just for visibility) is what makes every later page-wide locator safe,
 * including ones that never mention `main`.
 */
export async function expectStreamed(
  page: Page,
  target: string | RegExp | { testId: string },
  opts: { exact?: boolean; timeout?: number } = {}
): Promise<void> {
  const { exact, timeout = 60_000 } = opts;
  const find = (root: Page | Locator): Locator =>
    typeof target === "object" && "testId" in target
      ? root.getByTestId(target.testId)
      : root.getByText(target, { exact });
  await expect(find(page.getByRole("main"))).toBeVisible({ timeout });
  await expect(find(page)).toHaveCount(1, { timeout });
}
