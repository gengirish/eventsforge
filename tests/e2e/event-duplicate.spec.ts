import { expect, request as playwrightRequest, test, type Page } from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg, seedTicket } from "./helpers";

/**
 * Event duplication — the "Duplicate" dialog on `/dashboard/events/[id]` and
 * `POST /api/events/[id]/duplicate` behind it — plus the `?setup=` notice on the same page.
 *
 * What only this layer can decide:
 *
 *   - **The prefill is wall-clock arithmetic in the event's own zone.** The London fixture starts
 *     at 09:30 GMT exactly one week before the next UK spring clock change (the last Sunday of
 *     March, 01:00 UTC), so a week later is the morning the clocks go forward. A prefill done on
 *     instants instead of calendar days lands on 10:30 local, and the copy that saves from it
 *     starts an hour late. Both the dialog value and the stored instant are asserted.
 *   - **What the copy does NOT carry.** Orders, sold/held counters, the door PIN, the join link
 *     and the holder-only group link are all asserted absent on the stored row, not just on the
 *     screen — a copied PIN hash is invisible in the UI and lets last run's volunteers scan this
 *     run's door.
 *   - **One submit, one copy.** A double-click is the everyday way a second event appears.
 *   - **The role floor and tenant scope over the wire.** 403 for SCANNER, 404 (never 403) for
 *     another org's id, 401 for nobody.
 */

const TAG = `dup-${Date.now().toString(36)}`;

let orgId = "";
let ownerId = "";
let scannerId = "";
let sourceId = ""; // IST, two tiers, a scoped question, a promo, an order, a PIN, links
let londonId = ""; // Europe/London, across the spring DST change
let bareId = ""; // DRAFT, no tiers — the `?setup=tier` unresolved case
let tieredDraftId = ""; // DRAFT, one tier — the `?setup=tier` resolved case
let upiDraftId = ""; // DRAFT on UPI_VPA — must copy as UPI_VPA
let connectDraftId = ""; // DRAFT on RAZORPAY_CONNECT — must copy as RAZORPAY_CONNECT
let outsiderEventId = "";
let tierAId = "";
let tierBId = "";

const SOURCE_TITLE = `Weekly Trek ${TAG}`;

/*
 * Every date here is computed from the clock, never written as a literal.
 *
 * The duplicate route refuses a copy that starts in the past (`START_IN_PAST_MESSAGE`), and the
 * dialog prefills source + 7 days. Literal dates therefore turn this whole file red the week they
 * pass — it used to hardcode January and March 2027. What must stay fixed is the *shape*: a source
 * comfortably in the future, and a London source exactly one week before a UK clock change.
 */
const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of an instant's UTC calendar day. Only used on instants built with `Date.UTC`. */
function utcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The calendar date `days` from now in Asia/Kolkata, as `[year, monthIndex, day]`. */
function istDayFromNow(days: number): [number, number, number] {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(Date.now() + days * DAY_MS));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return [get("year"), get("month") - 1, get("day")];
}

/** UK summer time starts at 01:00 UTC on the last Sunday of March. */
function ukDstStart(year: number): Date {
  const lastOfMarch = new Date(Date.UTC(year, 2, 31, 1, 0));
  return new Date(lastOfMarch.getTime() - lastOfMarch.getUTCDay() * DAY_MS);
}

// 09:30 IST (04:00 UTC) on a day about two months out. IST has no DST, so +7 days is exactly
// 7 × 24h and the copy keeps 09:30.
const [srcY, srcM, srcD] = istDayFromNow(60);
const SOURCE_STARTS = new Date(Date.UTC(srcY, srcM, srcD, 4, 0));
/** What the dialog prefills: the source's IST calendar date plus seven days. */
const SOURCE_COPY_DATE = utcDate(new Date(Date.UTC(srcY, srcM, srcD + 7)));
const SOURCE_COPY_STARTS_ISO = new Date(SOURCE_STARTS.getTime() + 7 * DAY_MS).toISOString();
/** A start for API-driven copies that is safely in the future whenever this runs. */
const FUTURE_COPY_STARTS_ISO = new Date(SOURCE_STARTS.getTime() + 14 * DAY_MS).toISOString();

// The first UK spring clock change whose preceding Sunday is still comfortably ahead of now.
let dstYear = new Date().getUTCFullYear();
while (ukDstStart(dstYear).getTime() - 7 * DAY_MS < Date.now() + 2 * DAY_MS) dstYear += 1;
const UK_DST_START = ukDstStart(dstYear);
// 09:30 GMT (= 09:30 UTC) on the Sunday exactly one week before the clocks go forward.
const LONDON_STARTS = new Date(
  Date.UTC(dstYear, 2, UK_DST_START.getUTCDate() - 7, 9, 30)
);
/** +7 calendar days: the very Sunday BST starts. */
const LONDON_COPY_DATE = utcDate(UK_DST_START);
/** 09:30 BST on that Sunday is 08:30 UTC. 09:30 UTC would read 10:30 on the wall clock. */
const LONDON_COPY_STARTS_ISO = new Date(
  Date.UTC(dstYear, 2, UK_DST_START.getUTCDate(), 8, 30)
).toISOString();

/**
 * A label matched from its start. A required field's label also carries an aria-hidden "*" and a
 * visually hidden " (required)", so `exact: true` misses it while a bare substring is too loose.
 */
function labelled(text: string): RegExp {
  const escaped = text.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
  return new RegExp("^" + escaped + "(?![A-Za-z])");
}

// Not serial: every test here stands on the seed alone, so one failure must not hide the rest.
// (A failure restarts the worker, which re-imports this file and seeds under a fresh TAG.)
test.describe.configure({ timeout: 120_000 });
test.skip(!hasDatabase, "DATABASE_URL is not set");

/**
 * Sequential JSON warm-up, the shape `registration-file.spec.ts` and `event-composer.spec.ts`
 * established: an uncompiled route under `next dev` answers Next's own HTML 404, which would
 * satisfy every status assertion in the guard tests below without the handler having run.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: identity(ownerId) });
  try {
    for (let attempt = 0; attempt < 12; attempt++) {
      const res = await ctx.get(`/dashboard/events/${sourceId}`, { timeout: 60_000 }).catch(() => null);
      if (res?.ok()) break;
    }
    for (let attempt = 0; attempt < 120; attempt++) {
      const res = await ctx
        .post("/api/events/warm-up-not-an-event/duplicate", { data: {} })
        .catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error("[warm-up] POST /api/events/[id]/duplicate never answered as a route");
  } finally {
    await ctx.dispose();
  }
}

test.beforeAll(async ({ baseURL }) => {
  test.setTimeout(360_000);
  if (!hasDatabase) return;
  const prisma = db();

  const seeded = await seedOrg({
    tag: TAG,
    orgName: `Duplicate Org ${TAG}`,
    events: [
      {
        slug: "src",
        title: SOURCE_TITLE,
        paymentMode: "GATEWAY",
        tiers: [
          { name: "Adult", pricePaise: 50_000, quantityTotal: 40, quantitySold: 3 },
          { name: "Child", pricePaise: 20_000, quantityTotal: 20, quantityHeld: 2 },
        ],
      },
      {
        slug: "london",
        title: `London Walk ${TAG}`,
        paymentMode: "GATEWAY",
        tiers: [{ name: "Walker", pricePaise: 10_000, quantityTotal: 15 }],
      },
      { slug: "bare", title: `Bare Draft ${TAG}`, status: "DRAFT", tiers: [] },
      {
        slug: "tiered",
        title: `Tiered Draft ${TAG}`,
        status: "DRAFT",
        tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }],
      },
      // The two live rails. Only GATEWAY is rewritten on copy (retired 2026-12-04); a copy that
      // forced *every* rail to UPI_VPA would pass the UPI case, so the Connect case is the one
      // that can tell "rewrite the retired rail" from "always UPI".
      {
        slug: "upi",
        title: `Upi Draft ${TAG}`,
        status: "DRAFT",
        paymentMode: "UPI_VPA",
        tiers: [{ name: "GA", pricePaise: 30_000, quantityTotal: 10 }],
      },
      {
        slug: "connect",
        title: `Connect Draft ${TAG}`,
        status: "DRAFT",
        paymentMode: "RAZORPAY_CONNECT",
        tiers: [{ name: "GA", pricePaise: 30_000, quantityTotal: 10 }],
      },
    ],
  });
  orgId = seeded.orgId;
  ownerId = seeded.clerkUserId;
  sourceId = seeded.eventIds.src;
  londonId = seeded.eventIds.london;
  bareId = seeded.eventIds.bare;
  tieredDraftId = seeded.eventIds.tiered;
  upiDraftId = seeded.eventIds.upi;
  connectDraftId = seeded.eventIds.connect;
  scannerId = await seedAdmin({ tag: TAG, orgId, role: "SCANNER" });

  const tiers = await prisma.ticketType.findMany({
    where: { eventId: sourceId },
    select: { id: true, name: true },
  });
  tierAId = tiers.find((t) => t.name === "Adult")!.id;
  tierBId = tiers.find((t) => t.name === "Child")!.id;

  // Everything the copy must NOT carry, stated on the source so its absence means something.
  await prisma.event.update({
    where: { id: sourceId },
    data: {
      startsAt: SOURCE_STARTS,
      endsAt: new Date(SOURCE_STARTS.getTime() + 8 * 3_600_000),
      timezone: "Asia/Kolkata",
      onlineUrl: "https://meet.example.test/last-run",
      attendeeGroupUrl: "https://chat.whatsapp.com/LastRunGroup",
      scannerPinHash: "fixture-not-a-real-hash",
      scannerPinSetAt: new Date(),
    },
  });
  await prisma.event.update({
    where: { id: londonId },
    data: {
      startsAt: LONDON_STARTS,
      endsAt: new Date(LONDON_STARTS.getTime() + 3 * 3_600_000),
      timezone: "Europe/London",
    },
  });

  // One question scoped to the Child tier, one for every tier.
  await prisma.registrationField.createMany({
    data: [
      { eventId: sourceId, label: "Guardian phone", type: "TEXT", ticketTypeIds: [tierBId], sortOrder: 0 },
      { eventId: sourceId, label: "T-shirt size", type: "TEXT", ticketTypeIds: [], sortOrder: 1 },
    ],
  });
  await prisma.promoCode.create({
    data: {
      orgId,
      eventId: sourceId,
      code: "TREKGANG",
      type: "FLAT_PER_TICKET",
      valuePaise: 5_000,
      minQuantity: 4,
      maxRedemptions: 10,
      redemptions: 3,
      active: true,
    },
  });
  await seedTicket({
    tag: TAG,
    orgId,
    eventId: sourceId,
    ticketTypeId: tierAId,
    attendeeName: "Past Trekker",
    suffix: "src1",
    totalPaise: 50_000,
    razorpayPaymentId: `pay_${TAG}src1`,
    paymentModeSnapshot: "GATEWAY",
  });

  const other = await seedOrg({
    tag: `${TAG}-other`,
    orgName: `Outsider Org ${TAG}`,
    events: [{ slug: "ev", title: `Outsider Event ${TAG}`, tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 5 }] }],
  });
  outsiderEventId = other.eventIds.ev;

  await warmRoutes(baseURL!);
});

test.afterAll(async () => {
  if (hasDatabase) {
    await purge(`${TAG}-other`);
    await purge(TAG);
  }
  await disconnect();
});

async function openEvent(page: Page, eventId: string, query = "") {
  await page.setExtraHTTPHeaders(identity(ownerId));
  await page.goto(`/dashboard/events/${eventId}${query}`);
  // The editor rendered, rather than the dashboard error boundary (which has no <h1>).
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
}

async function openDialog(page: Page, eventId: string) {
  await openEvent(page, eventId);
  await page.getByRole("button", { name: "Duplicate", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

async function eventsInOrg(): Promise<number> {
  return db().event.count({ where: { orgId } });
}

// ─────────────────────────────────────────────────────────────────────────────
// The dialog
// ─────────────────────────────────────────────────────────────────────────────

test("the dialog opens with every control labelled and the date a week on, same time of day", async ({ page }) => {
  const dialog = await openDialog(page, sourceId);

  for (const label of ["New start date", "Start time", "Title"]) {
    await expect(dialog.getByLabel(labelled(label))).toBeVisible();
  }
  // 09:30 IST on the source day → seven calendar days later, still 09:30.
  await expect(dialog.getByLabel(labelled("New start date"))).toHaveValue(SOURCE_COPY_DATE);
  await expect(dialog.getByLabel(labelled("Start time"))).toHaveValue("09:30");
  await expect(dialog.getByLabel(labelled("Title"))).toHaveValue(SOURCE_TITLE);
});

test("a London event keeps 09:30 local across the spring clock change, in the prefill and in the copy", async ({ page }) => {
  const dialog = await openDialog(page, londonId);

  await expect(dialog.getByLabel(labelled("New start date"))).toHaveValue(LONDON_COPY_DATE);
  await expect(dialog.getByLabel(labelled("Start time"))).toHaveValue("09:30");
  await expect(dialog.getByText("Local time in Europe/London.")).toBeVisible();

  const title = `London Walk next week ${TAG}`;
  await dialog.getByLabel(labelled("Title")).fill(title);
  await dialog.getByRole("button", { name: "Duplicate event" }).click();
  await page.waitForURL((url) => /\/dashboard\/events\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(londonId), {
    timeout: 60_000,
  });

  const copy = await db().event.findFirstOrThrow({
    where: { orgId, title },
    select: { startsAt: true, endsAt: true, timezone: true, status: true },
  });
  // 09:30 BST on the day the clocks go forward is 08:30 UTC. 09:30 UTC would be 10:30 on the
  // wall clock.
  expect(copy.startsAt.toISOString()).toBe(LONDON_COPY_STARTS_ISO);
  // The fixture really does straddle the change: a week on the calendar, an hour short of a
  // week on the clock. If this ever fails the fixture, not the product, has drifted.
  expect(copy.startsAt.getTime() - LONDON_STARTS.getTime()).toBe(7 * DAY_MS - 3_600_000);
  // The source's three-hour duration is kept.
  expect(copy.endsAt.getTime() - copy.startsAt.getTime()).toBe(3 * 3_600_000);
  expect(copy.timezone).toBe("Europe/London");
  expect(copy.status).toBe("DRAFT");
});

test("the dialog says promo codes start off and names what is not copied", async ({ page }) => {
  const dialog = await openDialog(page, sourceId);
  const text = (await dialog.innerText()).replace(/\s+/g, " ");

  expect(text).toMatch(/promo codes start switched off/i);
  expect(text).toMatch(/door PIN/i);
  expect(text).toMatch(/online join link/i);
  expect(text).toMatch(/attendee group link/i);
  // ...and that those three sit in the "are not" sentence, not the "are copied" one.
  expect(text).toMatch(/the door PIN, the online join link and the attendee group link are not/i);
});

test("submitting copies configuration into a DRAFT and none of the history", async ({ page }) => {
  const before = await eventsInOrg();
  const dialog = await openDialog(page, sourceId);
  await dialog.getByRole("button", { name: "Duplicate event" }).click();

  await page.waitForURL((url) => /\/dashboard\/events\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(sourceId), {
    timeout: 60_000,
  });
  const newId = new URL(page.url()).pathname.split("/").pop()!;
  expect(newId).not.toBe(sourceId);
  expect(await eventsInOrg()).toBe(before + 1);

  const prisma = db();
  const copy = await prisma.event.findUniqueOrThrow({
    where: { id: newId },
    include: {
      ticketTypes: { orderBy: { sortOrder: "asc" } },
      fields: { orderBy: { sortOrder: "asc" } },
      promoCodes: true,
      orders: { select: { id: true } },
      tickets: { select: { id: true } },
    },
  });

  // The page landed on the copy and says what it is.
  await expect(page.getByRole("heading", { name: SOURCE_TITLE, level: 1 })).toBeVisible();

  expect(copy.orgId).toBe(orgId);
  expect(copy.status).toBe("DRAFT");
  expect(copy.publishedAt).toBeNull();
  // Default title: unchanged in the dialog, so the server keeps the source's.
  expect(copy.title).toBe(SOURCE_TITLE);
  expect(copy.startsAt.toISOString()).toBe(SOURCE_COPY_STARTS_ISO);
  expect(copy.slug).not.toBe(`${TAG}-src`);

  // The source sells on the retired gateway (a straggler); a copy is a NEW event, and no new
  // event may land on GATEWAY (`GATEWAY_RETIRED`, 2026-12-04). It lands on Direct UPI — as a
  // DRAFT, so publishing it still has to clear the collection-VPA check.
  expect(copy.paymentMode).toBe("UPI_VPA");

  // Tiers: same configuration, counters from zero.
  expect(copy.ticketTypes.map((t) => [t.name, t.pricePaise, t.quantityTotal])).toEqual([
    ["Adult", 50_000, 40],
    ["Child", 20_000, 20],
  ]);
  for (const t of copy.ticketTypes) {
    expect(t.quantitySold).toBe(0);
    expect(t.quantityHeld).toBe(0);
    expect([tierAId, tierBId]).not.toContain(t.id);
  }

  // The scoped question now points at the COPY's Child tier, never the source's.
  const newChild = copy.ticketTypes.find((t) => t.name === "Child")!;
  const scoped = copy.fields.find((f) => f.label === "Guardian phone")!;
  expect(scoped.ticketTypeIds).toEqual([newChild.id]);
  const unscoped = copy.fields.find((f) => f.label === "T-shirt size")!;
  expect(unscoped.ticketTypeIds).toEqual([]);

  // The promo travels switched off, with its terms and a fresh tally.
  expect(copy.promoCodes).toHaveLength(1);
  const promo = copy.promoCodes[0];
  expect(promo).toMatchObject({
    code: "TREKGANG",
    type: "FLAT_PER_TICKET",
    valuePaise: 5_000,
    minQuantity: 4,
    maxRedemptions: 10,
    active: false,
  });
  expect(promo.redemptions).toBe(0);

  // History and credentials stay behind.
  expect(copy.orders).toHaveLength(0);
  expect(copy.tickets).toHaveLength(0);
  expect(copy.scannerPinHash).toBeNull();
  expect(copy.scannerPinSetAt).toBeNull();
  expect(copy.onlineUrl).toBeNull();
  expect((copy as unknown as { attendeeGroupUrl: string | null }).attendeeGroupUrl).toBeNull();

  // And the source is untouched.
  const source = await prisma.event.findUniqueOrThrow({
    where: { id: sourceId },
    include: { promoCodes: true, ticketTypes: true },
  });
  expect(source.status).toBe("PUBLISHED");
  // Duplicating must not migrate the straggler itself — it keeps selling where it was.
  expect(source.paymentMode).toBe("GATEWAY");
  expect(source.promoCodes[0].active).toBe(true);
  expect(source.ticketTypes.find((t) => t.id === tierAId)!.quantitySold).toBe(3);
});

test("a double-click on submit creates exactly one copy", async ({ page }) => {
  const title = `Double click run ${TAG}`;
  const dialog = await openDialog(page, sourceId);
  await dialog.getByLabel(labelled("Title")).fill(title);

  let posts = 0;
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/events\/[^/]+\/duplicate$/.test(new URL(req.url()).pathname)) posts += 1;
  });

  await dialog.getByRole("button", { name: "Duplicate event" }).dblclick();
  await page.waitForURL((url) => /\/dashboard\/events\/[^/]+$/.test(url.pathname) && !url.pathname.endsWith(sourceId), {
    timeout: 60_000,
  });
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  // Any second POST would already be in flight by now; give it time to land before counting.
  await page.waitForTimeout(3_000);

  expect(posts).toBe(1);
  expect(await db().event.count({ where: { orgId, title } })).toBe(1);
});

test("an API refusal is shown verbatim and the dialog stays open", async ({ page }) => {
  const message = `Every slug for this title is taken (${TAG}) — try a different title`;
  await page.route(/\/api\/events\/[^/]+\/duplicate$/, (route) =>
    route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({ success: false, error: message }),
    })
  );

  const before = await eventsInOrg();
  const dialog = await openDialog(page, sourceId);
  await dialog.getByRole("button", { name: "Duplicate event" }).click();

  await expect(dialog.getByRole("alert")).toHaveText(message);
  await expect(dialog).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/dashboard/events/${sourceId}`);
  // The button is live again, so the organizer can edit and retry.
  await expect(dialog.getByRole("button", { name: "Duplicate event" })).toBeEnabled();
  await expect(dialog.getByLabel(labelled("Title"))).toBeEnabled();
  expect(await eventsInOrg()).toBe(before);
});

test("a copy keeps a live rail: UPI_VPA stays UPI_VPA, RAZORPAY_CONNECT stays RAZORPAY_CONNECT", async ({
  request,
}) => {
  for (const [sourceEventId, rail] of [
    [upiDraftId, "UPI_VPA"],
    [connectDraftId, "RAZORPAY_CONNECT"],
  ] as const) {
    const title = `Rail copy ${rail} ${TAG}`;
    const res = await request.post(`/api/events/${sourceEventId}/duplicate`, {
      headers: identity(ownerId),
      data: { startsAt: FUTURE_COPY_STARTS_ISO, title },
    });
    expect(res.status(), await res.text()).toBe(201);

    const copy = await db().event.findFirstOrThrow({
      where: { orgId, title },
      select: { id: true, paymentMode: true, status: true },
    });
    expect(copy.id).not.toBe(sourceEventId);
    expect(copy.status).toBe("DRAFT");
    expect(copy.paymentMode).toBe(rail);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Who may call it
// ─────────────────────────────────────────────────────────────────────────────

test("the duplicate route: SCANNER 403, another org's event 404, nobody 401", async ({ request }) => {
  const body = { data: { startsAt: FUTURE_COPY_STARTS_ISO } };
  const before = await db().event.count({ where: { slug: { startsWith: TAG } } });

  const asScanner = await request.post(`/api/events/${sourceId}/duplicate`, {
    headers: identity(scannerId),
    ...body,
  });
  expect(asScanner.headers()["content-type"]).toContain("application/json");
  expect(asScanner.status()).toBe(403);

  const crossOrg = await request.post(`/api/events/${outsiderEventId}/duplicate`, {
    headers: identity(ownerId),
    ...body,
  });
  expect(crossOrg.headers()["content-type"]).toContain("application/json");
  expect(crossOrg.status()).toBe(404);
  expect(await crossOrg.text()).not.toContain(`Outsider Event ${TAG}`);

  const anonymous = await request.post(`/api/events/${sourceId}/duplicate`, body);
  expect(anonymous.headers()["content-type"]).toContain("application/json");
  expect(anonymous.status()).toBe(401);

  // None of the three wrote anything.
  expect(await db().event.count({ where: { slug: { startsWith: TAG } } })).toBe(before);
});

// ─────────────────────────────────────────────────────────────────────────────
// The `?setup=` notice
// ─────────────────────────────────────────────────────────────────────────────

const NOTICE_TITLE = "Your event was created, but one step did not finish";

test("?setup carrying arbitrary text renders no notice and none of the text", async ({ page }) => {
  const injected = `Your account is suspended call 555 ${TAG}`;
  await openEvent(page, bareId, `?setup=${encodeURIComponent(injected)}`);
  await expect(page.getByRole("heading", { name: `Bare Draft ${TAG}`, level: 1 })).toBeVisible();

  await expect(page.getByText(NOTICE_TITLE)).toHaveCount(0);
  await expect(page.getByText(injected)).toHaveCount(0);
});

test("?setup=tier on an event with no tiers renders the server-owned copy", async ({ page }) => {
  await openEvent(page, bareId, "?setup=tier");

  const notice = page.getByRole("alert").filter({ hasText: NOTICE_TITLE });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(
    "The first ticket type did not save. Add one below so the event has something to sell."
  );
});

test("?setup=tier on an event that has a tier renders nothing and drops the query", async ({ page }) => {
  await openEvent(page, tieredDraftId, "?setup=tier");
  await expect(page.getByRole("heading", { name: `Tiered Draft ${TAG}`, level: 1 })).toBeVisible();

  await expect(page.getByText(NOTICE_TITLE)).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).searchParams.has("setup"), { timeout: 15_000 }).toBe(false);
  expect(new URL(page.url()).pathname).toBe(`/dashboard/events/${tieredDraftId}`);
});
