import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { db, disconnect, hasDatabase, purge, seedOrg } from "./helpers";

/**
 * `/t/[token]` — the attendee's ticket.
 *
 * Attendees have no accounts, so this page *is* the product for them and the token in the URL
 * is the only credential. That makes most of what matters here negative: what the page must
 * not show, and what a token that does not resolve must not confirm.
 *
 * The one positive assertion that carries weight is the QR. It has to be there, it has to be an
 * image the holder can screenshot, and — critically — the bearer token must not be inside it.
 */

const TAG = `wallet-${Date.now()}`;
const ONLINE_URL = "https://meet.example.com/holders-only-joining-link";

type Seeded = { token: string; code: string; ticketId: string };

let venueTicket: Seeded;
let onlineTicket: Seeded;
let refundedTicket: Seeded;
let checkedInTicket: Seeded;
let cancelledEventTicket: Seeded;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/** One PAID order with one ticket on the given event. */
async function seedTicket(opts: {
  eventId: string;
  orgId: string;
  ticketTypeId: string;
  attendeeName: string;
  status?: "ISSUED" | "REFUNDED" | "VOIDED";
  checkedInAt?: Date;
  suffix: string;
}): Promise<Seeded> {
  const reference = `${TAG}-${opts.suffix}`.toUpperCase().slice(0, 40);
  const order = await db().order.create({
    data: {
      orgId: opts.orgId,
      eventId: opts.eventId,
      reference,
      status: "PAID",
      buyerName: "Order Buyer",
      // Deliberately distinctive: the page must not render the *buyer's* contact details.
      buyerEmail: `buyer-secret-${opts.suffix}@${TAG}.test`,
      buyerPhone: "+919999900000",
      subtotalPaise: 0,
      totalPaise: 0,
    },
    select: { id: true },
  });

  const token = randomBytes(32).toString("base64url");
  const ticket = await db().ticket.create({
    data: {
      orgId: opts.orgId,
      eventId: opts.eventId,
      orderId: order.id,
      ticketTypeId: opts.ticketTypeId,
      token,
      code: `${reference}-01`,
      attendeeName: opts.attendeeName,
      attendeeEmail: `attendee-${opts.suffix}@${TAG}.test`,
      status: opts.status ?? "ISSUED",
      checkedInAt: opts.checkedInAt ?? null,
    },
    select: { id: true, code: true },
  });

  return { token, code: ticket.code, ticketId: ticket.id };
}

test.beforeAll(async () => {
  if (!hasDatabase) return;

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Wallet Org ${TAG}`,
    events: [
      {
        slug: "venue",
        title: `Venue Event ${TAG}`,
        venueName: "Fixture Hall",
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: 50 }],
      },
      {
        slug: "online",
        title: `Online Event ${TAG}`,
        isOnline: true,
        onlineUrl: ONLINE_URL,
        tiers: [{ name: "Seat", pricePaise: 0, quantityTotal: 50 }],
      },
      {
        slug: "off",
        title: `Cancelled Event ${TAG}`,
        status: "CANCELLED",
        tiers: [{ name: "General", pricePaise: 0, quantityTotal: 50 }],
      },
    ],
  });

  const tiers = await db().ticketType.findMany({
    where: { eventId: { in: Object.values(seeded.eventIds) } },
    select: { id: true, eventId: true },
  });
  const tierFor = (eventId: string) => tiers.find((t) => t.eventId === eventId)!.id;

  const venueId = seeded.eventIds.venue;
  const onlineId = seeded.eventIds.online;
  const offId = seeded.eventIds.off;

  venueTicket = await seedTicket({
    eventId: venueId, orgId: seeded.orgId, ticketTypeId: tierFor(venueId),
    attendeeName: "Asha Venue", suffix: "venue",
  });
  onlineTicket = await seedTicket({
    eventId: onlineId, orgId: seeded.orgId, ticketTypeId: tierFor(onlineId),
    attendeeName: "Ravi Online", suffix: "online",
  });
  refundedTicket = await seedTicket({
    eventId: onlineId, orgId: seeded.orgId, ticketTypeId: tierFor(onlineId),
    attendeeName: "Refunded Holder", status: "REFUNDED", suffix: "refunded",
  });
  checkedInTicket = await seedTicket({
    eventId: venueId, orgId: seeded.orgId, ticketTypeId: tierFor(venueId),
    attendeeName: "Already In", checkedInAt: new Date(), suffix: "checkedin",
  });
  cancelledEventTicket = await seedTicket({
    eventId: offId, orgId: seeded.orgId, ticketTypeId: tierFor(offId),
    attendeeName: "Called Off", suffix: "cancelled",
  });
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

// ─────────────────────────────────────────────────────────────────────────────

test("a valid ticket renders with a scannable QR", async ({ page }) => {
  test.setTimeout(120_000);

  await page.goto(`/t/${venueTicket.token}`);

  await expect(page.getByRole("heading", { name: `Venue Event ${TAG}` })).toBeVisible();
  await expect(page.getByText("Asha Venue")).toBeVisible();
  await expect(page.getByText(venueTicket.code)).toBeVisible();
  await expect(page.getByText("Fixture Hall")).toBeVisible();

  // The QR is a real, rendered image — not a placeholder and not a client-side fetch.
  const qr = page.getByRole("img", { name: /Entry code for Asha Venue/i });
  await expect(qr).toBeVisible();
  const src = await qr.getAttribute("src");
  expect(src?.startsWith("data:image/png;base64,")).toBe(true);
  expect((src ?? "").length).toBeGreaterThan(500);

  // Screenshot-friendly instruction, because that is how it will actually be used.
  await expect(page.getByText(/works without a connection/i)).toBeVisible();
});

test("the QR never contains the bearer token", async ({ page }) => {
  await page.goto(`/t/${venueTicket.token}`);

  // The token authorises the *page*; the QR authorises *entry*. Conflating them would mean a
  // photograph of a screen at the door hands over a permanent, re-showable ticket link.
  const html = await page.content();
  const qrSrc = await page.getByRole("img", { name: /Entry code/i }).getAttribute("src");
  expect(qrSrc).not.toContain(venueTicket.token);

  // The signed payload itself must not be sitting in the markup either.
  expect(html).not.toContain(`v1.${venueTicket.ticketId}.`);
});

test("the page never exposes the buyer's contact details", async ({ page }) => {
  await page.goto(`/t/${venueTicket.token}`);
  const html = await page.content();

  // The attendee is shown; the purchaser's email and phone are a different person's data
  // whenever a ticket was bought on someone else's behalf.
  expect(html).toContain("Asha Venue");
  expect(html).not.toContain("buyer-secret-venue");
  expect(html).not.toContain("+919999900000");
});

test("an unknown token 404s without confirming anything", async ({ page }) => {
  const res = await page.goto(`/t/${"z".repeat(43)}`);
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { name: "We could not find that ticket" })).toBeVisible();

  // Short and empty tokens are refused the same way, not with a different error.
  expect((await page.goto("/t/short"))?.status()).toBe(404);
});

test("a ticket page is never indexable", async ({ page }) => {
  await page.goto(`/t/${venueTicket.token}`);
  // A ticket in a search index is a ticket anyone can use.
  const robots = await page.locator('meta[name="robots"]').getAttribute("content");
  expect(robots).toContain("noindex");
  expect(robots).toContain("nofollow");
});

test("an online ticket shows the joining link only while it is valid", async ({ page }) => {
  await page.goto(`/t/${onlineTicket.token}`);
  await expect(page.getByRole("link", { name: ONLINE_URL })).toBeVisible();

  // Refunded: the ticket is shown so the holder understands what happened, but it stops being
  // a working joining link. /e/[slug] never had this URL at all.
  await page.goto(`/t/${refundedTicket.token}`);
  await expect(page.getByText("This ticket was refunded")).toBeVisible();
  expect(await page.content()).not.toContain(ONLINE_URL);
  await expect(page.getByRole("img", { name: /Entry code/i })).toHaveCount(0);
});

test("a checked-in ticket says so rather than looking broken", async ({ page }) => {
  await page.goto(`/t/${checkedInTicket.token}`);

  // A holder who refreshes after being scanned should see that it worked. The replay defence
  // lives in the check-in endpoint, not in hiding this.
  await expect(page.getByText("Checked in", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: /Entry code/i })).toBeVisible();
});

test("a ticket for a cancelled event explains itself and stops admitting", async ({ page }) => {
  await page.goto(`/t/${cancelledEventTicket.token}`);

  // `exact` because the page says this twice and means two different things: the banner headline
  // ("This event was cancelled") and the admission line beneath it ("This event was cancelled."),
  // whose trailing full stop is what tells the two apart. Without it the query matches both and
  // Playwright's strict mode fails on the ambiguity rather than on the behaviour.
  await expect(page.getByText("This event was cancelled", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: /Entry code/i })).toHaveCount(0);
  await expect(page.getByText(/refund/i)).toBeVisible();
});
