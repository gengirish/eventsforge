import { Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * Event duplication — `duplicateEvent()` in `src/lib/event-duplicate.ts`.
 *
 * No `DATABASE_URL` → the whole suite skips, per the house convention. Run it against a throwaway
 * cluster — never `.env.local`, which points at production:
 *
 *   DATABASE_URL=postgresql://... npx vitest run tests/unit/event-duplicate.test.ts
 *
 * What is worth proving here is **what does not travel**. A duplicate that carried the door PIN
 * hands last month's volunteers this month's door; one that carried counters sells out an event
 * nobody has bought; one whose question scopes still point at the source's tiers asks a buyer the
 * wrong questions on the right event. None of that is visible in the return value — only in the
 * rows — so every test reads the rows back.
 *
 * The column-by-column tests derive their column lists from `Prisma.*ScalarFieldEnum`, not from
 * a list written here. `EVENT_NOT_COPIED` is a denylist on purpose (a new column is copied by
 * default), and the only test that keeps that honest is one that sees the new column without
 * anybody remembering to add it.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `dup-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** The column comes from another branch's migration; only test it where the client has it. */
const HAS_ATTENDEE_GROUP_URL = Object.values(Prisma.EventScalarFieldEnum).includes(
  "attendeeGroupUrl" as never
);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let prisma: PrismaClient;
let dup: typeof import("@/lib/event-duplicate");
let checkout: typeof import("@/lib/checkout");

let seq = 0;
function uniq(): string {
  seq += 1;
  return `${TAG}-${seq}`;
}

/** Orgs created by the current test; deleted (cascading every row) after it. */
let testOrgIds: string[] = [];

async function makeOrg(): Promise<string> {
  const slug = uniq();
  const org = await prisma.organization.create({
    data: { name: slug, slug, defaultPaymentMode: "GATEWAY" },
    select: { id: true },
  });
  testOrgIds.push(org.id);
  return org.id;
}

/** Fixed, far-future source dates so every shift below is exact arithmetic. */
const SRC_START = new Date("2027-03-06T03:30:00.000Z"); // 09:00 IST
const SRC_END = new Date("2027-03-07T12:30:00.000Z"); // a 33-hour trip
const SRC_DURATION = SRC_END.getTime() - SRC_START.getTime();

/**
 * A source event with **every** Event scalar set to something other than its default, so a
 * column silently dropped by the copy cannot pass by both sides being the default.
 */
async function makeSourceEvent(
  orgId: string,
  over: Partial<Prisma.EventUncheckedCreateInput> = {}
) {
  const slug = uniq();
  return prisma.event.create({
    data: {
      orgId,
      slug,
      title: `Coorg Trek ${slug}`,
      summary: "Two days in the hills",
      description: "## Itinerary\n\nDay one: walk. Day two: walk back.",
      bannerUrl: "https://example.com/banner.png",
      category: "TRAVEL_ADVENTURE",
      status: "PUBLISHED",
      startsAt: SRC_START,
      endsAt: SRC_END,
      timezone: "Asia/Kolkata",
      isOnline: true,
      onlineUrl: "https://meet.example.com/trek",
      venueName: "Base camp",
      venueAddress: "1 Hill Road",
      city: "coorg",
      state: "Karnataka",
      pincode: "571201",
      latitude: 12.4244,
      longitude: 75.7382,
      // Not GATEWAY: that rail is retired (2026-12-04) and a copy of it deliberately lands on
      // UPI_VPA — asserted in its own test below. RAZORPAY_CONNECT is still a non-default value,
      // so the derived "every column is carried" check still catches a dropped paymentMode.
      paymentMode: "RAZORPAY_CONNECT",
      scannerPinHash: "scrypt$fixture$not-a-real-hash",
      scannerPinSetAt: new Date("2027-03-01T00:00:00.000Z"),
      transfersEnabled: false,
      registrationClosesAt: new Date(SRC_START.getTime() - 2 * DAY),
      publishedAt: new Date("2027-02-01T00:00:00.000Z"),
      ...over,
    },
  });
}

async function makeTier(eventId: string, over: Partial<Prisma.TicketTypeUncheckedCreateInput> = {}) {
  return prisma.ticketType.create({
    data: {
      eventId,
      name: `Tier ${uniq()}`,
      description: "Includes a tent",
      pricePaise: 250_000,
      sortOrder: 3,
      groupName: "Adults",
      groupSortOrder: 2,
      quantityTotal: 40,
      quantityHeld: 3,
      quantitySold: 7,
      minPerOrder: 2,
      maxPerOrder: 6,
      salesStartAt: new Date(SRC_START.getTime() - 30 * DAY),
      salesEndAt: new Date(SRC_START.getTime() - DAY),
      hidden: true,
      inviteOnly: true,
      minAgeYears: 18,
      includesMeal: true,
      ...over,
    },
  });
}

async function duplicate(input: {
  orgId: string;
  sourceEventId: string;
  startsAt: Date;
  endsAt?: Date | null;
  title?: string | null;
}) {
  const result = await dup.duplicateEvent(input);
  return result;
}

async function duplicateOk(input: Parameters<typeof duplicate>[0]) {
  const result = await duplicate(input);
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  if (!result.ok) throw new Error("unreachable");
  return result.eventId;
}

/** The scalar column names of a model, from the generated client — never a hand list. */
function scalarColumns(enumObject: Record<string, string>): string[] {
  return Object.values(enumObject);
}

describe.skipIf(!RAW_DATABASE_URL)("duplicateEvent (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = RAW_DATABASE_URL!;
    ({ prisma } = await import("@/lib/prisma"));
    dup = await import("@/lib/event-duplicate");
    checkout = await import("@/lib/checkout");

    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;
  }, 120_000);

  afterEach(async () => {
    // Delete the organization, never the events: everything hangs off it by a cascade.
    if (testOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: testOrgIds } } });
    }
    testOrgIds = [];
  }, 60_000);

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The event row
  // ───────────────────────────────────────────────────────────────────────────

  it("the copy is a DRAFT in the caller's org, on a new slug, with nothing published", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });

    expect(copy.id).not.toBe(source.id);
    expect(copy.orgId).toBe(orgId);
    expect(copy.status).toBe("DRAFT");
    expect(copy.publishedAt).toBeNull();
    expect(copy.slug).not.toBe(source.slug);
    expect(copy.title, "no title given → the source's title").toBe(source.title);
  });

  it("the door PIN is never copied — last month's volunteers must not scan this month's door", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    expect(source.scannerPinHash, "fixture must carry a PIN").not.toBeNull();

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.scannerPinHash).toBeNull();
    expect(copy.scannerPinSetAt).toBeNull();
  });

  it("a CANCELLED source produces a DRAFT copy with no cancelledAt", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, {
      status: "CANCELLED",
      cancelledAt: new Date("2027-02-20T00:00:00.000Z"),
    });

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.status).toBe("DRAFT");
    expect(copy.cancelledAt).toBeNull();
  });

  it("a given title is used for the copy and its slug", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const title = `Coorg Trek Reprise ${uniq()}`;

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
      title,
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.title).toBe(title);
    expect(copy.slug.startsWith("coorg-trek-reprise-")).toBe(true);
  });

  /*
   * Every Event column not on the denylist must equal the source, except the five the copy
   * deliberately changes. Derived from the generated enum: a column added to `Event` tomorrow is
   * checked here without anybody editing this file — which is the only thing that makes a
   * denylist safe to rely on.
   */
  it("every Event column not in EVENT_NOT_COPIED is carried over (derived from the schema)", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 14 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });

    const all = scalarColumns(Prisma.EventScalarFieldEnum);
    const denied = new Set<string>(dup.EVENT_NOT_COPIED);
    const changedOnPurpose = new Set(["title", "startsAt", "endsAt", "registrationClosesAt", "slug"]);

    // The denylist must name real columns; a typo there would copy the column it meant to stop.
    for (const key of denied) expect(all, `EVENT_NOT_COPIED names "${key}"`).toContain(key);

    const compared = all.filter((k) => !denied.has(k) && !changedOnPurpose.has(k));
    // Guard against a derivation that silently yields nothing and passes vacuously.
    for (const known of ["summary", "description", "paymentMode", "transfersEnabled", "latitude"]) {
      expect(compared).toContain(known);
    }

    const s = source as unknown as Record<string, unknown>;
    const c = copy as unknown as Record<string, unknown>;
    for (const key of compared) {
      expect(c[key], `Event.${key}`).toEqual(s[key]);
    }
  });

  /*
   * The one rail the copy rewrites. GATEWAY is retired for every NEW choice (`GATEWAY_RETIRED`,
   * 2026-12-04) and a duplicate is a new event, so a straggler's copy lands on Direct UPI. The
   * source itself must not move — it is a live event selling on the old rail.
   */
  it("a GATEWAY source copies onto UPI_VPA and the source stays on GATEWAY", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, { paymentMode: "GATEWAY" });

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.paymentMode).toBe("UPI_VPA");
    expect(copy.status).toBe("DRAFT");

    const after = await prisma.event.findUniqueOrThrow({ where: { id: source.id } });
    expect(after.paymentMode).toBe("GATEWAY");
    expect(after.status).toBe("PUBLISHED");
  });

  it("a UPI_VPA source copies as UPI_VPA", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, { paymentMode: "UPI_VPA" });
    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.paymentMode).toBe("UPI_VPA");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Dates
  // ───────────────────────────────────────────────────────────────────────────

  it("endsAt defaults to the new start plus the source's duration", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const startsAt = new Date(SRC_START.getTime() + 9 * DAY + 3 * HOUR);

    const copyId = await duplicateOk({ orgId, sourceEventId: source.id, startsAt });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.startsAt).toEqual(startsAt);
    expect(copy.endsAt).toEqual(new Date(startsAt.getTime() + SRC_DURATION));
  });

  it("an explicit endsAt wins over the source's duration", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const startsAt = new Date(SRC_START.getTime() + 7 * DAY);
    const endsAt = new Date(startsAt.getTime() + 2 * HOUR);

    const copyId = await duplicateOk({ orgId, sourceEventId: source.id, startsAt, endsAt });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.endsAt).toEqual(endsAt);
  });

  it.each([
    ["equal to", 0],
    ["before", -HOUR],
  ])("an endsAt %s startsAt is INVALID_INPUT and creates nothing", async (_label, offset) => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const startsAt = new Date(SRC_START.getTime() + 7 * DAY);

    const result = await duplicate({
      orgId,
      sourceEventId: source.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + offset),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("INVALID_INPUT");
    expect(await prisma.event.count({ where: { orgId } })).toBe(1);
  });

  it("registrationClosesAt, tier sales windows and promo windows shift by the same delta", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const tier = await makeTier(source.id);
    await prisma.promoCode.create({
      data: {
        orgId,
        eventId: source.id,
        code: "EARLY",
        type: "PERCENT",
        valueBps: 1_000,
        startsAt: new Date(SRC_START.getTime() - 20 * DAY),
        endsAt: new Date(SRC_START.getTime() - 10 * DAY),
      },
    });

    const delta = 35 * DAY + 90 * MINUTE;
    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + delta),
    });

    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.registrationClosesAt).toEqual(
      new Date(source.registrationClosesAt!.getTime() + delta)
    );

    const [copiedTier] = await prisma.ticketType.findMany({ where: { eventId: copyId } });
    expect(copiedTier.salesStartAt).toEqual(new Date(tier.salesStartAt!.getTime() + delta));
    expect(copiedTier.salesEndAt).toEqual(new Date(tier.salesEndAt!.getTime() + delta));

    const copiedPromo = await prisma.promoCode.findFirstOrThrow({ where: { eventId: copyId } });
    expect(copiedPromo.startsAt).toEqual(new Date(SRC_START.getTime() - 20 * DAY + delta));
    expect(copiedPromo.endsAt).toEqual(new Date(SRC_START.getTime() - 10 * DAY + delta));
  });

  it("null windows stay null — a shift never invents a deadline", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, { registrationClosesAt: null });
    await makeTier(source.id, { salesStartAt: null, salesEndAt: null });
    await prisma.promoCode.create({
      data: { orgId, eventId: source.id, code: "OPEN", type: "PERCENT", valueBps: 1_000 },
    });

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });

    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.registrationClosesAt).toBeNull();
    const [copiedTier] = await prisma.ticketType.findMany({ where: { eventId: copyId } });
    expect(copiedTier.salesStartAt).toBeNull();
    expect(copiedTier.salesEndAt).toBeNull();
    const copiedPromo = await prisma.promoCode.findFirstOrThrow({ where: { eventId: copyId } });
    expect(copiedPromo.startsAt).toBeNull();
    expect(copiedPromo.endsAt).toBeNull();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Tiers
  // ───────────────────────────────────────────────────────────────────────────

  it("copies only live tiers, with zeroed counters and every other attribute intact", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const live = await makeTier(source.id, { name: "Live tier" });
    await makeTier(source.id, { name: "Archived tier", archivedAt: new Date() });

    const delta = 7 * DAY;
    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + delta),
    });

    const tiers = await prisma.ticketType.findMany({ where: { eventId: copyId } });
    expect(tiers.map((t) => t.name)).toEqual(["Live tier"]);
    const [copied] = tiers;

    expect(copied.id).not.toBe(live.id);
    expect(copied.quantityHeld).toBe(0);
    expect(copied.quantitySold).toBe(0);
    expect(copied.archivedAt).toBeNull();

    // Every other TicketType column, derived from the schema so a new one is checked too.
    const notCompared = new Set([
      "id",
      "eventId",
      "createdAt",
      "updatedAt",
      "quantityHeld",
      "quantitySold",
      "salesStartAt",
      "salesEndAt",
      "archivedAt",
    ]);
    const s = live as unknown as Record<string, unknown>;
    const c = copied as unknown as Record<string, unknown>;
    for (const key of scalarColumns(Prisma.TicketTypeScalarFieldEnum)) {
      if (notCompared.has(key)) continue;
      expect(c[key], `TicketType.${key}`).toEqual(s[key]);
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Registration fields
  // ───────────────────────────────────────────────────────────────────────────

  it("copies only live questions, in order, with tier scopes remapped onto the copy's tiers", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const adult = await makeTier(source.id, { name: "Adult", sortOrder: 0 });
    const child = await makeTier(source.id, { name: "Child", sortOrder: 1 });
    const gone = await makeTier(source.id, { name: "Gone", sortOrder: 2, archivedAt: new Date() });

    const field = (over: Partial<Prisma.RegistrationFieldUncheckedCreateInput>) =>
      prisma.registrationField.create({
        data: {
          eventId: source.id,
          label: "unnamed",
          type: "TEXT",
          scope: "PER_TICKET",
          ...over,
        },
      });

    // Created out of order on purpose: the copy must follow sortOrder, not insertion order.
    await field({ label: "Emergency contact", sortOrder: 2, ticketTypeIds: [adult.id, gone.id] });
    await field({
      label: "Date of birth",
      sortOrder: 0,
      type: "DATE",
      required: true,
      semantic: "DATE_OF_BIRTH",
      helpText: "As on your ID",
    });
    await field({
      label: "T-shirt",
      sortOrder: 1,
      type: "SELECT",
      options: ["S", "M", "L"],
      optionLimits: { S: 10, M: 20 },
      semantic: "TSHIRT_SIZE",
      ticketTypeIds: [adult.id, child.id],
    });
    await field({ label: "Only for the archived tier", sortOrder: 3, ticketTypeIds: [gone.id] });
    await field({ label: "Archived question", sortOrder: 4, archivedAt: new Date() });

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });

    const copyTiers = await prisma.ticketType.findMany({ where: { eventId: copyId } });
    const copyTierIdByName = new Map(copyTiers.map((t) => [t.name, t.id]));
    const sourceTierIds = new Set([adult.id, child.id, gone.id]);

    const fields = await prisma.registrationField.findMany({
      where: { eventId: copyId },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });

    expect(fields.map((f) => f.label)).toEqual(["Date of birth", "T-shirt", "Emergency contact"]);
    for (const f of fields) {
      expect(f.archivedAt).toBeNull();
      for (const id of f.ticketTypeIds) {
        expect(sourceTierIds.has(id), `${f.label} still points at a source tier`).toBe(false);
      }
    }

    const [dob, shirt, emergency] = fields;
    expect(dob.ticketTypeIds).toEqual([]);
    expect(dob.semantic).toBe("DATE_OF_BIRTH");
    expect(dob.required).toBe(true);
    expect(dob.type).toBe("DATE");
    expect(dob.helpText).toBe("As on your ID");

    expect(shirt.semantic).toBe("TSHIRT_SIZE");
    expect(shirt.options).toEqual(["S", "M", "L"]);
    expect(shirt.optionLimits).toEqual({ S: 10, M: 20 });
    expect([...shirt.ticketTypeIds].sort()).toEqual(
      [copyTierIdByName.get("Adult")!, copyTierIdByName.get("Child")!].sort()
    );

    // Scoped to [live, archived]: the archived id is dropped, the live one remapped.
    expect(emergency.ticketTypeIds).toEqual([copyTierIdByName.get("Adult")!]);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Promo codes
  // ───────────────────────────────────────────────────────────────────────────

  it("copies event-scoped promos with redemptions reset; never the org-wide ones", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const scoped = await prisma.promoCode.create({
      data: {
        orgId,
        eventId: source.id,
        code: "GROUP5",
        type: "FLAT_PER_TICKET",
        valuePaise: 10_000,
        minQuantity: 5,
        maxRedemptions: 20,
        redemptions: 13,
        active: true,
      },
    });
    await prisma.promoCode.create({
      data: { orgId, eventId: null, code: "ORGWIDE", type: "PERCENT", valueBps: 500 },
    });

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });

    const copied = await prisma.promoCode.findMany({ where: { eventId: copyId } });
    expect(copied).toHaveLength(1);
    const [p] = copied;
    expect(p.id).not.toBe(scoped.id);
    expect(p.orgId).toBe(orgId);
    expect(p.eventId).toBe(copyId);
    expect(p.redemptions).toBe(0);

    // A copied code arrives switched OFF, whatever the source had: a live code on a draft the
    // organizer has not looked at yet is a discount nobody decided to offer on these dates.
    expect(p.active).toBe(false);

    const notCompared = new Set([
      "id",
      "eventId",
      "redemptions",
      "active",
      "createdAt",
      "startsAt",
      "endsAt",
    ]);
    const s = scoped as unknown as Record<string, unknown>;
    const c = p as unknown as Record<string, unknown>;
    for (const key of scalarColumns(Prisma.PromoCodeScalarFieldEnum)) {
      if (notCompared.has(key)) continue;
      expect(c[key], `PromoCode.${key}`).toEqual(s[key]);
    }

    // Still exactly one org-wide row: it was neither duplicated nor re-pointed at the copy.
    expect(await prisma.promoCode.count({ where: { orgId, eventId: null } })).toBe(1);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // History stays behind; the source is untouched
  // ───────────────────────────────────────────────────────────────────────────

  it("copies no orders, tickets, holds or transfers, and leaves the source unchanged", async () => {
    const orgId = await makeOrg();
    // A live source that has really sold something, through the real spine.
    const source = await makeSourceEvent(orgId, {
      startsAt: new Date(Date.now() + 10 * DAY),
      endsAt: new Date(Date.now() + 11 * DAY),
      registrationClosesAt: null,
    });
    const free = await makeTier(source.id, {
      name: "Free",
      pricePaise: 0,
      quantityHeld: 0,
      quantitySold: 0,
      salesStartAt: null,
      salesEndAt: null,
      hidden: false,
      inviteOnly: false,
      minPerOrder: 1,
      minAgeYears: null,
    });
    await prisma.promoCode.create({
      data: { orgId, eventId: source.id, code: "KEEP", type: "PERCENT", valueBps: 1_000, redemptions: 4 },
    });

    const paidOrder = await checkout.createPendingOrder({
      eventId: source.id,
      buyer: { name: "Asha Menon", email: "asha@example.com" },
      items: [{ ticketTypeId: free.id, quantity: 2 }],
    });
    expect(paidOrder.ok, JSON.stringify(paidOrder)).toBe(true);
    if (!paidOrder.ok) return;
    const paid = await checkout.markOrderPaid({
      orderId: paidOrder.order.id,
      reason: "FREE",
      fulfill: false,
    });
    expect(paid.ok).toBe(true);
    // A second order left PENDING, so an ACTIVE hold exists on the source too.
    const pending = await checkout.createPendingOrder({
      eventId: source.id,
      buyer: { name: "Ravi Kumar", email: "ravi@example.com" },
      items: [{ ticketTypeId: free.id, quantity: 1 }],
    });
    expect(pending.ok).toBe(true);

    const snapshot = async () => ({
      event: await prisma.event.findUniqueOrThrow({ where: { id: source.id } }),
      tiers: await prisma.ticketType.findMany({ where: { eventId: source.id }, orderBy: { id: "asc" } }),
      fields: await prisma.registrationField.findMany({
        where: { eventId: source.id },
        orderBy: { id: "asc" },
      }),
      promos: await prisma.promoCode.findMany({ where: { eventId: source.id }, orderBy: { id: "asc" } }),
      orders: await prisma.order.count({ where: { eventId: source.id } }),
      tickets: await prisma.ticket.count({ where: { eventId: source.id } }),
      holds: await prisma.hold.count({ where: { eventId: source.id } }),
    });
    const before = await snapshot();
    expect(before.orders).toBe(2);
    expect(before.tickets).toBe(2);
    expect(before.holds).toBe(2);

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(source.startsAt.getTime() + 7 * DAY),
    });

    expect(await prisma.order.count({ where: { eventId: copyId } })).toBe(0);
    expect(await prisma.ticket.count({ where: { eventId: copyId } })).toBe(0);
    expect(await prisma.hold.count({ where: { eventId: copyId } })).toBe(0);
    expect(await prisma.ticketTransfer.count({ where: { eventId: copyId } })).toBe(0);
    const [copiedTier] = await prisma.ticketType.findMany({ where: { eventId: copyId } });
    expect(copiedTier.quantitySold).toBe(0);
    expect(copiedTier.quantityHeld).toBe(0);

    expect(await snapshot()).toEqual(before);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Tenancy
  // ───────────────────────────────────────────────────────────────────────────

  it("a source in another organization is NOT_FOUND and nothing is created anywhere", async () => {
    const callerOrgId = await makeOrg();
    const ownerOrgId = await makeOrg();
    const source = await makeSourceEvent(ownerOrgId);
    await makeTier(source.id);

    const result = await duplicate({
      orgId: callerOrgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("NOT_FOUND");

    expect(await prisma.event.count({ where: { orgId: callerOrgId } })).toBe(0);
    expect(await prisma.event.count({ where: { orgId: ownerOrgId } })).toBe(1);
    expect(await prisma.promoCode.count({ where: { orgId: callerOrgId } })).toBe(0);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Slugs
  // ───────────────────────────────────────────────────────────────────────────

  it("two duplicates onto the same date get distinct slugs", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    const startsAt = new Date(SRC_START.getTime() + 7 * DAY);

    const a = await duplicateOk({ orgId, sourceEventId: source.id, startsAt });
    const b = await duplicateOk({ orgId, sourceEventId: source.id, startsAt });

    const [ea, eb] = await Promise.all([
      prisma.event.findUniqueOrThrow({ where: { id: a } }),
      prisma.event.findUniqueOrThrow({ where: { id: b } }),
    ]);
    expect(ea.slug).not.toBe(eb.slug);
    expect(eb.slug).toBe(`${ea.slug}-2`);
  });

  /*
   * `pickSlug()` is a read, so two simultaneous duplicates can pick the same candidate; the
   * unique index decides and the loser retries. Both must succeed, with different slugs and a
   * full set of children each — a P2002 inside the transaction must not leave a half-copy.
   */
  it(
    "two concurrent duplicates onto the same date both succeed",
    async () => {
      const orgId = await makeOrg();
      const source = await makeSourceEvent(orgId);
      await makeTier(source.id);
      await prisma.promoCode.create({
        data: { orgId, eventId: source.id, code: "RACE", type: "PERCENT", valueBps: 1_000 },
      });
      const startsAt = new Date(SRC_START.getTime() + 7 * DAY);

      const results = await Promise.all([
        duplicate({ orgId, sourceEventId: source.id, startsAt }),
        duplicate({ orgId, sourceEventId: source.id, startsAt }),
      ]);
      for (const r of results) expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
      const ids = results.map((r) => (r.ok ? r.eventId : ""));
      expect(new Set(ids).size).toBe(2);

      const copies = await prisma.event.findMany({ where: { id: { in: ids } } });
      expect(new Set(copies.map((e) => e.slug)).size).toBe(2);
      for (const id of ids) {
        expect(await prisma.ticketType.count({ where: { eventId: id } })).toBe(1);
        expect(await prisma.promoCode.count({ where: { eventId: id } })).toBe(1);
      }
      // Source + exactly two copies: no orphaned half-copy from a lost race.
      expect(await prisma.event.count({ where: { orgId } })).toBe(3);
    },
    60_000
  );

  /*
   * UTC date in slug — see review. Fixed: the slug's date is the event's own calendar day, in its
   * own timezone. An event at 00:30 IST is 19:00 UTC the previous day; a UTC date would make its
   * public URL name the day before the one printed on its page.
   */
  it.each([
    // [copy startsAt (UTC), IST day it falls on]
    ["2026-10-31T19:00:00.000Z", "2026-11-01"], // 00:30 IST on 1 Nov
    ["2027-03-12T19:00:00.000Z", "2027-03-13"], // 00:30 IST on 13 Mar
    ["2027-03-13T18:29:00.000Z", "2027-03-13"], // 23:59 IST, the same IST day
  ])("slug date for a copy starting %s is the IST day %s", async (startsAtIso, istDay) => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, {
      title: `Night Ride ${uniq()}`,
      timezone: "Asia/Kolkata",
      startsAt: new Date("2027-03-05T19:00:00.000Z"),
      endsAt: new Date("2027-03-06T01:00:00.000Z"),
      registrationClosesAt: null,
    });

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(startsAtIso),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.slug.endsWith(`-${istDay}`), copy.slug).toBe(true);
  });

  it("the date survives a 150-character title, and a second copy still gets -2", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    // Unique prefix first, so the truncated title part still differs between test runs.
    const title = `${uniq()} ${"Long Weekend Trek Through The Western Ghats ".repeat(4)}`.slice(0, 150);
    expect(title).toHaveLength(150);
    const startsAt = new Date("2027-04-09T03:30:00.000Z"); // 09:00 IST on 9 Apr

    const first = await duplicateOk({ orgId, sourceEventId: source.id, startsAt, title });
    const second = await duplicateOk({ orgId, sourceEventId: source.id, startsAt, title });
    const [a, b] = await Promise.all([
      prisma.event.findUniqueOrThrow({ where: { id: first } }),
      prisma.event.findUniqueOrThrow({ where: { id: second } }),
    ]);

    expect(a.slug.endsWith("-2027-04-09"), a.slug).toBe(true);
    expect(a.slug.length).toBeLessThanOrEqual(80);
    expect(b.slug).toBe(`${a.slug}-2`);
    expect(b.slug.length).toBeLessThanOrEqual(80);
    expect(a.title).toBe(title);
  });

  /*
   * A title with fewer than 3 slug characters ("दिवाली मेला" slugifies to nothing, "AI!" to "ai")
   * used to refuse the duplicate outright. It now falls back to the source's slug, with any
   * trailing date / -N stripped, or to "event" when that is too short too — plus the new date.
   */
  it.each([
    ["दिवाली मेला", "diwali-mela", "diwali-mela"],
    ["दिवाली मेला", "diwali-mela-2027-03-06", "diwali-mela"],
    ["दिवाली मेला", "diwali-mela-2027-03-06-2", "diwali-mela"],
    ["AI!", "ai-2027-03-06", "event"],
  ])("title %j with source slug %j duplicates onto %j plus the date", async (title, sourceSlug, stem) => {
    // These slugs are global and fixed, so clear a leftover from an aborted earlier run first.
    await prisma.organization.deleteMany({
      where: { events: { some: { slug: { in: [sourceSlug, `${stem}-2027-04-09`] } } } },
    });
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, { title, slug: sourceSlug });

    const result = await duplicate({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date("2027-04-09T03:30:00.000Z"), // 09:00 IST on 9 Apr
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    if (!result.ok) return;
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: result.eventId } });
    expect(copy.slug).toBe(`${stem}-2027-04-09`);
    expect(copy.title).toBe(title);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // Links that belong to one run of an event, not to the next
  // ───────────────────────────────────────────────────────────────────────────

  /*
   * `onlineUrl` is revealed only to ticket holders. Copying it hands last run's meeting link to
   * this run's buyers (and keeps it live for last run's). Agreed for `EVENT_NOT_COPIED`; the
   * column-by-column test above excludes it via `EVENT_NOT_COPIED`; this pins the value.
   */
  it("the online meeting link is not copied", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId);
    expect(source.onlineUrl, "fixture must carry a link").not.toBeNull();

    const copyId = await duplicateOk({
      orgId,
      sourceEventId: source.id,
      startsAt: new Date(SRC_START.getTime() + 7 * DAY),
    });
    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.onlineUrl).toBeNull();
  });

  /*
   * `attendeeGroupUrl` (a WhatsApp group invite, say) is only checked where the column exists in
   * the generated client — it comes from another branch's migration. Set through raw SQL so this
   * file typechecks against a client generated without it.
   */
  (HAS_ATTENDEE_GROUP_URL ? it : it.skip)(
    "the attendee group link is not copied",
    async () => {
      const orgId = await makeOrg();
      const source = await makeSourceEvent(orgId);
      await prisma.$executeRawUnsafe(
        `UPDATE "Event" SET "attendeeGroupUrl" = $1 WHERE id = $2`,
        "https://chat.whatsapp.com/fixture",
        source.id
      );

      const copyId = await duplicateOk({
        orgId,
        sourceEventId: source.id,
        startsAt: new Date(SRC_START.getTime() + 7 * DAY),
      });
      const rows = await prisma.$queryRawUnsafe<{ attendeeGroupUrl: string | null }[]>(
        `SELECT "attendeeGroupUrl" FROM "Event" WHERE id = $1`,
        copyId
      );
      expect(rows[0].attendeeGroupUrl).toBeNull();
    }
  );

  // ───────────────────────────────────────────────────────────────────────────
  // A shorter explicit run clamps the deadlines inside it
  // ───────────────────────────────────────────────────────────────────────────

  /*
   * A two-day trip duplicated as a two-hour one: shifted by the start delta, the registration
   * deadline and a tier's sales end land a day after the copy has already ended. Agreed fix: clamp
   * both to `endsAt`. Nulls must stay null, and a deadline already inside the window must not
   * move. A sales window that would *open* at or after the clamped end becomes a one-minute
   * window ending there, so the copy never holds an inverted window the tier routes refuse.
   */
  it("an explicit endsAt clamps registrationClosesAt and tier salesEndAt to it", async () => {
    const orgId = await makeOrg();
    const source = await makeSourceEvent(orgId, {
      registrationClosesAt: new Date(SRC_END.getTime() - HOUR), // inside the 33h source run
    });
    await makeTier(source.id, {
      name: "Late close",
      salesStartAt: new Date(SRC_START.getTime() - DAY),
      salesEndAt: new Date(SRC_END.getTime() - HOUR),
    });
    await makeTier(source.id, { name: "Open-ended", salesStartAt: null, salesEndAt: null });
    await makeTier(source.id, {
      name: "Opens late",
      salesStartAt: new Date(SRC_START.getTime() + 10 * HOUR), // after the copy's 2h run
      salesEndAt: null,
    });
    await makeTier(source.id, {
      name: "Opens late, closes later",
      salesStartAt: new Date(SRC_START.getTime() + 10 * HOUR),
      salesEndAt: new Date(SRC_START.getTime() + 20 * HOUR),
    });

    const startsAt = new Date(SRC_START.getTime() + 7 * DAY);
    const endsAt = new Date(startsAt.getTime() + 2 * HOUR);
    const copyId = await duplicateOk({ orgId, sourceEventId: source.id, startsAt, endsAt });

    const copy = await prisma.event.findUniqueOrThrow({ where: { id: copyId } });
    expect(copy.registrationClosesAt).toEqual(endsAt);

    const tiers = await prisma.ticketType.findMany({ where: { eventId: copyId } });
    const late = tiers.find((t) => t.name === "Late close")!;
    const open = tiers.find((t) => t.name === "Open-ended")!;
    expect(late.salesEndAt).toEqual(endsAt);
    // The start was inside the window and is shifted, not clamped.
    expect(late.salesStartAt).toEqual(new Date(startsAt.getTime() - DAY));
    expect(open.salesEndAt).toBeNull();
    expect(open.salesStartAt).toBeNull();

    const oneMinuteBefore = new Date(endsAt.getTime() - MINUTE);
    const opensLate = tiers.find((t) => t.name === "Opens late")!;
    expect(opensLate.salesStartAt).toEqual(oneMinuteBefore);
    expect(opensLate.salesEndAt).toBeNull();
    const both = tiers.find((t) => t.name === "Opens late, closes later")!;
    expect(both.salesEndAt).toEqual(endsAt);
    expect(both.salesStartAt).toEqual(oneMinuteBefore);
    for (const t of tiers) {
      if (t.salesStartAt && t.salesEndAt) {
        expect(t.salesStartAt.getTime(), t.name).toBeLessThan(t.salesEndAt.getTime());
      }
    }
  });
});
