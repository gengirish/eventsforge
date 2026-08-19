import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * Marketing consent — `recordMarketingConsent()` and the gate in `notify()`.
 *
 * The load-bearing property is not "a promotional send is blocked". It is that **blocking it
 * changes nothing about a ticket**. Transactional consent ("send me my ticket") and marketing
 * consent ("tell me what else is on") are different permissions in fact and in law, and the
 * failure mode of collapsing them is silent in both directions: the first ticket somebody buys
 * signs them up for promotion, and the unsubscribe they eventually click takes their ticket
 * delivery with it. Nobody reports the second one — they just never get their QR.
 *
 * `tests/setup-env.ts` strips `AGENTMAIL_API_KEY`, so nothing here can send real email. That is
 * what makes the distinction observable: a *refused* promotional send produces **no outcome and
 * no `NotificationLog` row at all**, while an *attempted* transactional one produces a FAILED
 * row. "Attempted" and "refused" are therefore different states rather than two shades of the
 * same red, which is exactly the difference this file asserts.
 *
 * DB-gated, per the house convention. `NotificationPreference` is keyed by contact and has no
 * `orgId` (attendees have no accounts), so every fixture address is unique to this run and the
 * rows are deleted explicitly rather than by an org cascade.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `consent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let prisma: PrismaClient;
let notifications: typeof import("@/lib/notifications");

/** Unique per call, so no two assertions can read each other's consent row. */
let addressCounter = 0;
function freshEmail() {
  addressCounter += 1;
  return `buyer-${addressCounter}-${TAG}@example.test`;
}
function freshPhone() {
  addressCounter += 1;
  // E.164, and distinct per call. Never a real range.
  return `+9155${String(10_000_000 + addressCounter).slice(0, 8)}`;
}

describe.skipIf(!RAW_DATABASE_URL)("marketing consent (real Postgres)", () => {
  let orgId: string;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    notifications = await import("@/lib/notifications");
    await prisma.$queryRaw`SELECT 1`;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
  }, 120_000);

  afterAll(async () => {
    await prisma.notificationPreference.deleteMany({ where: { email: { contains: TAG } } });
    await prisma.notificationPreference.deleteMany({ where: { phone: { startsWith: "+9155" } } });
    await prisma.organization.deleteMany({ where: { slug: TAG } });
    await prisma?.$disconnect();
  }, 120_000);

  beforeEach(async () => {
    await prisma.notificationLog.deleteMany({ where: { orgId } });
  });

  const MESSAGE = { subject: "What else is on", text: "Three events near you" };

  async function logsFor(email: string) {
    return prisma.notificationLog.findMany({ where: { orgId, toEmail: email } });
  }

  // -------------------------------------------------------------------------
  // The gate
  // -------------------------------------------------------------------------

  it("sends nothing promotional to somebody with no consent row at all", async () => {
    const email = freshEmail();
    const result = await notifications.notify(
      { orgId, email, name: "Asha" },
      "EVENT_REMINDER_24H",
      MESSAGE,
      { kind: "PROMOTIONAL" }
    );

    expect(result.delivered).toBe(false);
    // Refused before any channel is touched — not a FAILED row that would make a working
    // integration look broken to whoever reads the log.
    expect(result.outcomes).toEqual([]);
    expect(await logsFor(email)).toHaveLength(0);
  }, 60_000);

  it("sends nothing promotional to somebody whose row says false", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: false });

    const result = await notifications.notify({ orgId, email }, "EVENT_REMINDER_24H", MESSAGE, {
      kind: "PROMOTIONAL",
    });
    expect(result.outcomes).toEqual([]);
    expect(await logsFor(email)).toHaveLength(0);
  }, 60_000);

  /**
   * THE assertion of this file. The same person, the same address, no consent — and their
   * ticket still goes out.
   */
  it("still delivers a TRANSACTIONAL ticket to that same un-consented person", async () => {
    const email = freshEmail();
    // Establish the refusal first, on this exact address, so the comparison is like-for-like.
    const promo = await notifications.notify({ orgId, email }, "EVENT_REMINDER_24H", MESSAGE, {
      kind: "PROMOTIONAL",
    });
    expect(promo.outcomes).toEqual([]);

    const ticket = await notifications.notify({ orgId, email }, "TICKET_ISSUED", {
      subject: "Your ticket",
      text: "Here it is",
    });

    // Attempted, on the email channel, and logged. (It fails only because AgentMail is stripped
    // for the test run — the point is that the marketing gate never entered the picture.)
    expect(ticket.outcomes.map((o) => o.channel)).toEqual(["EMAIL"]);
    const rows = await logsFor(email);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("TICKET_ISSUED");
  }, 60_000);

  it("treats a call with no kind as transactional", async () => {
    // The default matters more than the enum: every existing caller omits `kind`, and a default
    // of PROMOTIONAL would silently stop every ticket email in the product.
    const email = freshEmail();
    const result = await notifications.notify({ orgId, email }, "TICKET_ISSUED", MESSAGE);
    expect(result.outcomes.map((o) => o.channel)).toEqual(["EMAIL"]);
    expect(await logsFor(email)).toHaveLength(1);
  }, 60_000);

  it("lets a promotional send through once consent is recorded", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: true });

    const result = await notifications.notify({ orgId, email }, "EVENT_REMINDER_24H", MESSAGE, {
      kind: "PROMOTIONAL",
    });
    expect(result.outcomes.map((o) => o.channel)).toEqual(["EMAIL"]);
    expect(await logsFor(email)).toHaveLength(1);
  }, 60_000);

  it("stops promotional sends again the moment consent is withdrawn, and never the ticket", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: true });
    await notifications.recordMarketingConsent({ email, optIn: false });

    const promo = await notifications.notify({ orgId, email }, "EVENT_REMINDER_24H", MESSAGE, {
      kind: "PROMOTIONAL",
    });
    expect(promo.outcomes).toEqual([]);

    // An unsubscribe that also stops a ticket is the failure nobody reports; they just never
    // get their QR.
    const ticket = await notifications.notify({ orgId, email }, "TICKET_ISSUED", {
      subject: "Your ticket",
      text: "Here it is",
    });
    expect(ticket.outcomes.map((o) => o.channel)).toEqual(["EMAIL"]);
  }, 60_000);

  it("does not let one person's consent cover another address", async () => {
    const consented = freshEmail();
    const stranger = freshEmail();
    await notifications.recordMarketingConsent({ email: consented, optIn: true });

    const result = await notifications.notify({ orgId, email: stranger }, "EVENT_REMINDER_24H", MESSAGE, {
      kind: "PROMOTIONAL",
    });
    expect(result.outcomes).toEqual([]);
  }, 60_000);

  it("refuses a promotional send to a recipient with no address at all", async () => {
    const result = await notifications.notify({ orgId }, "EVENT_REMINDER_24H", MESSAGE, {
      kind: "PROMOTIONAL",
    });
    expect(result).toEqual({ delivered: false, outcomes: [] });
  }, 60_000);

  it("honours consent given by phone for a recipient reached by phone", async () => {
    const phone = freshPhone();
    await notifications.recordMarketingConsent({ phone, optIn: true });

    const result = await notifications.notify(
      { orgId, phone, whatsappOptIn: true },
      "EVENT_REMINDER_24H",
      { ...MESSAGE, short: "short form" },
      { kind: "PROMOTIONAL" }
    );
    expect(result.outcomes.map((o) => o.channel)).toEqual(["WHATSAPP"]);
  }, 60_000);

  it("keeps marketing consent and WhatsApp opt-in as separate permissions", async () => {
    const email = freshEmail();
    const phone = freshPhone();
    await notifications.recordMarketingConsent({ email, phone, optIn: true });

    // Agreeing to hear about future events is not agreeing to be messaged on WhatsApp.
    const result = await notifications.notify(
      { orgId, email, phone, whatsappOptIn: false },
      "EVENT_REMINDER_24H",
      MESSAGE,
      { kind: "PROMOTIONAL" }
    );
    expect(result.outcomes.map((o) => o.channel)).toEqual(["EMAIL"]);
    expect(await prisma.notificationLog.count({ where: { orgId, channel: "WHATSAPP" } })).toBe(0);
  }, 60_000);

  // -------------------------------------------------------------------------
  // recordMarketingConsent — the only writer
  // -------------------------------------------------------------------------

  it("writes the flag and the timestamp together", async () => {
    const email = freshEmail();
    const at = new Date("2026-08-19T09:30:00.000Z");
    const result = await notifications.recordMarketingConsent({ email, optIn: true, now: at });
    expect(result).toEqual({ ok: true });

    const row = await prisma.notificationPreference.findUniqueOrThrow({ where: { email } });
    expect(row.marketingOptIn).toBe(true);
    // A flag with no timestamp cannot answer "when, and on which form?" a year later — which is
    // the half of a consent record that makes it defensible.
    expect(row.marketingOptInAt).toEqual(at);
  }, 60_000);

  it("defaults the timestamp to now rather than leaving it null", async () => {
    const email = freshEmail();
    const before = Date.now();
    await notifications.recordMarketingConsent({ email, optIn: true });
    const row = await prisma.notificationPreference.findUniqueOrThrow({ where: { email } });
    expect(row.marketingOptInAt).not.toBeNull();
    expect(row.marketingOptInAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
  }, 60_000);

  it("clears the flag on withdrawal", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: true });
    await notifications.recordMarketingConsent({ email, optIn: false });

    const row = await prisma.notificationPreference.findUniqueOrThrow({ where: { email } });
    expect(row.marketingOptIn).toBe(false);
  }, 60_000);

  it("upserts rather than colliding when the same address is recorded twice", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: true });
    const second = await notifications.recordMarketingConsent({ email, optIn: true });
    expect(second).toEqual({ ok: true });
    expect(await prisma.notificationPreference.count({ where: { email } })).toBe(1);
  }, 60_000);

  it("records phone alongside email without needing a composite key", async () => {
    const email = freshEmail();
    const phone = freshPhone();
    await notifications.recordMarketingConsent({ email, phone, optIn: true });
    const row = await prisma.notificationPreference.findUniqueOrThrow({ where: { email } });
    expect(row.phone).toBe(phone);
  }, 60_000);

  it("writes a phone-only row when that is all the caller has", async () => {
    const phone = freshPhone();
    await notifications.recordMarketingConsent({ phone, optIn: true });
    const row = await prisma.notificationPreference.findUniqueOrThrow({ where: { phone } });
    expect(row.marketingOptIn).toBe(true);
    expect(row.marketingOptInAt).not.toBeNull();
    expect(row.email).toBeNull();
  }, 60_000);

  it("refuses a call with neither an email nor a phone, without throwing", async () => {
    const result = await notifications.recordMarketingConsent({ optIn: true });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();

    const blank = await notifications.recordMarketingConsent({
      email: "   ",
      phone: "",
      optIn: true,
    });
    expect(blank.ok).toBe(false);
  }, 60_000);

  it("returns an error rather than throwing when the write fails", async () => {
    // Callers are a checkout checkbox and a preference centre; an exception on either is a 500
    // over a tickbox. Provoked by claiming a phone number that already belongs to a *different*
    // row — `email` and `phone` are independent uniques, so the email-keyed upsert cannot
    // resolve it and Postgres raises P2002.
    const phone = freshPhone();
    await notifications.recordMarketingConsent({ phone, optIn: true });

    const result = await notifications.recordMarketingConsent({
      email: freshEmail(),
      phone,
      optIn: true,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  }, 60_000);

  // -------------------------------------------------------------------------
  // The constraint behind it
  // -------------------------------------------------------------------------

  it("has NotificationPreference_marketing_consent_dated armed in the database", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: false });

    // The application always writes the pair together. This is what makes that true of every
    // future writer as well: a later edit that sets the flag and forgets the timestamp destroys
    // the only record that anybody agreed.
    await expect(
      prisma.$executeRaw`UPDATE "NotificationPreference" SET "marketingOptIn" = true, "marketingOptInAt" = NULL WHERE "email" = ${email}`
    ).rejects.toThrow();

    // And the row is untouched by the refused write.
    const row = await prisma.notificationPreference.findUniqueOrThrow({ where: { email } });
    expect(row.marketingOptIn).toBe(false);
  }, 60_000);

  it("allows opting out to leave a timestamp behind — the CHECK constrains only consent", async () => {
    const email = freshEmail();
    await notifications.recordMarketingConsent({ email, optIn: true });
    await expect(
      prisma.$executeRaw`UPDATE "NotificationPreference" SET "marketingOptIn" = false WHERE "email" = ${email}`
    ).resolves.toBeGreaterThan(0);
  }, 60_000);

  it("keeps the consent date through a withdrawal, and refreshes it on re-consent", async () => {
    // An unsubscribe withdraws permission; it does not retract history. The timestamp is the only
    // evidence this person ever agreed, and it matters most precisely when somebody later disputes
    // having agreed — so clearing it on opt-out destroys the record at the worst moment.
    // `NotificationPreference_marketing_consent_dated` is asymmetric (flag=false OR stamp NOT NULL)
    // to permit exactly this; the test above proves the CHECK allows it, this one proves we use it.
    const email = `consent-history-${Date.now()}@example.test`;

    const agreedAt = new Date("2026-08-01T10:00:00.000Z");
    await notifications.recordMarketingConsent({ email, optIn: true, now: agreedAt });

    await notifications.recordMarketingConsent({ email, optIn: false });
    const afterOptOut = await prisma.notificationPreference.findUniqueOrThrow({
      where: { email },
      select: { marketingOptIn: true, marketingOptInAt: true },
    });
    expect(afterOptOut.marketingOptIn).toBe(false);
    expect(afterOptOut.marketingOptInAt).toEqual(agreedAt);

    // Re-consenting overwrites with the newer date — that is the one that governs from now on.
    const againAt = new Date("2026-08-15T09:00:00.000Z");
    await notifications.recordMarketingConsent({ email, optIn: true, now: againAt });
    const afterReconsent = await prisma.notificationPreference.findUniqueOrThrow({
      where: { email },
      select: { marketingOptIn: true, marketingOptInAt: true },
    });
    expect(afterReconsent.marketingOptIn).toBe(true);
    expect(afterReconsent.marketingOptInAt).toEqual(againAt);
  }, 60_000);
});
