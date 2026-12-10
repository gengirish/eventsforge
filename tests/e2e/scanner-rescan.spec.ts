import {
  test,
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { db, disconnect, hasDatabase, identity, purge, seedOrg, seedTicket } from "./helpers";

/**
 * The door, driven through the real scanner UI — the half `scanner.spec.ts` cannot see.
 *
 * ── Why this file exists ──────────────────────────────────────────────────────
 *
 * QA, production, 06/12/2026: PIN entered, list downloaded ("1 on the list"), the operator typed
 * `EF-25LZ7G-01` and got **Let them in**. Typed it again: **Let them in**. The header read
 * "Online · 1 waiting to sync" for as long as anyone watched.
 *
 * Every API assertion in `scanner.spec.ts` was green throughout, and still is: the server's
 * conditional UPDATE answered 409 with the original time and scanner exactly as designed. The
 * defect was entirely in the client — it gave the server 900 ms, production answered in ~2 s,
 * so every scan fell through to a provisional green; and it only consulted its own record of
 * earlier scans while `navigator.onLine` was false, so a rescan on a slow-but-working connection
 * had no evidence against it at all. An API spec cannot reach that. Only a browser with the
 * latency put back can.
 *
 * So the first test re-introduces production latency with `page.route`, and every test reads
 * the verdict the operator would read, then checks the database to prove the latch closed once.
 *
 * ── Shape ─────────────────────────────────────────────────────────────────────
 *
 * One organization, event, ticket and door PIN **per test**, so a failure in one cannot leave a
 * checked-in ticket behind for the next, and the tests stay independent (not serial) — every
 * one of them should be read on its own when it fails. Each test signs in through the PIN
 * screen, because the label typed there is what the amber card has to name.
 */

const TAG = `scanre-${Date.now().toString(36)}`;
const PIN = "731905";
const LABEL = "Gate 7 Priya";

/** The latency QA measured in production. Comfortably past the old 900 ms budget. */
const PROD_LATENCY_MS = 2000;

/**
 * Its own rate-limit bucket. `/api/scan/[eventId]/auth` allows 10 exchanges per IP per minute,
 * and every spec otherwise arrives from the same local address — see `scanner.spec.ts` for the
 * run where sharing a bucket failed with 429 only alongside another file.
 *
 * Service workers are blocked: `page.route()` does not see requests a service worker handles,
 * and this file's whole method is intercepting the check-in request. (`PwaRegister` does not
 * register one under `next dev` anyway; this makes that independent of the build mode.)
 */
test.use({
  extraHTTPHeaders: { "x-forwarded-for": "203.0.113.97" },
  serviceWorkers: "block",
});

type Door = { orgId: string; eventId: string; ticketId: string; code: string };

let seq = 0;
let ownerId = "";

test.beforeAll(async ({}, testInfo) => {
  test.skip(!hasDatabase, "needs DATABASE_URL");
  testInfo.setTimeout(300_000);
  await warmRoutes(String(testInfo.project.use.baseURL));
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

/**
 * A fresh door: org, PUBLISHED free event, one ISSUED ticket, and a PIN set through the real
 * endpoint (MANAGER+) rather than hashed by hand.
 */
async function seedDoor(request: APIRequestContext, attendeeName: string): Promise<Door> {
  seq += 1;
  const tag = `${TAG}-${seq}`;
  const seeded = await seedOrg({
    tag,
    events: [{ slug: "door", title: `Rescan Door ${seq}`, tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 10 }] }],
  });
  ownerId = seeded.clerkUserId;
  const eventId = seeded.eventIds.door;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });
  const ticket = await seedTicket({
    tag,
    orgId: seeded.orgId,
    eventId,
    ticketTypeId: tier.id,
    attendeeName,
    suffix: "t",
  });

  const res = await request.put(`/api/events/${eventId}/scanner-pin`, {
    headers: identity(ownerId),
    data: { pin: PIN },
  });
  expect(res.status(), "seeding the door PIN").toBe(200);

  return { orgId: seeded.orgId, eventId, ticketId: ticket.ticketId, code: ticket.code };
}

/**
 * Sign in exactly as a volunteer does, and wait until the list is on the phone.
 *
 * "1 on the list" is the precondition QA had, and it is waited for rather than assumed: a scan
 * typed before the manifest lands is refused "No attendee list", which is a different test. Since
 * the 2026-12 redesign that fact is the progress bar's maximum of 1.
 */
async function signInAtDoor(page: Page, door: Door): Promise<void> {
  await page.goto("/scan");
  await page.getByLabel("Event ID").fill(door.eventId);
  await page.getByLabel("Door PIN").fill(PIN);
  await page.getByLabel(/Your name/).fill(LABEL);
  await page.getByRole("button", { name: "Start scanning" }).click();
  await page.waitForURL(`**/scan/${door.eventId}`);
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "1", { timeout: 30_000 });
  await expect(syncLine(page)).toHaveText(/^Synced$/, { timeout: 15_000 });
}

/** The sync chip in the top bar: "Synced", "1 waiting", "Offline · 1 waiting". */
function syncLine(page: Page) {
  return page.getByTestId("sync-chip");
}

/** The full-screen verdict card. (Not a role="status" since Phase 4 — the announcer is.) */
function verdict(page: Page) {
  return page.getByTestId("verdict-card");
}

/**
 * The card's tone — `admit` / `repeat` / `refuse` / `info`. Asserted as well as the words, because
 * the word is drawn in capitals by CSS and `innerText` reports it transformed ("ADMIT"), while
 * the tone is what the card actually is.
 */
function verdictTone(page: Page) {
  return page.getByTestId("verdict-card");
}

/** The card's text as written (not as CSS-uppercased), for substring checks. */
async function verdictText(page: Page): Promise<string> {
  return ((await verdict(page).textContent()) ?? "").trim();
}

/** Type a code into the camera-denied fallback, which is exactly what QA did. */
async function typeCode(page: Page, code: string): Promise<void> {
  // The form is labelled "Check in by ticket code" too, so a bare getByLabel is ambiguous. The
  // field shows a fixed "EF-" in front; a filled-in leading "EF-" is dropped from the box and the
  // resolver normalises it back, so the full printed code is what a volunteer may type.
  await page.getByRole("textbox", { name: /type the ticket code/i }).fill(code);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
}

/**
 * Let the previous verdict clear before the next scan, so the next assertion cannot be satisfied
 * by the card that is already on screen. It auto-clears after `ADMIT_RESUME_MS` (2 s).
 */
async function waitForVerdictToClear(page: Page): Promise<void> {
  await expect(verdict(page)).toBeHidden({ timeout: 10_000 });
}

/** Add production latency to the check-in route, and only to it. */
async function slowCheckins(page: Page, ms: number): Promise<void> {
  await page.route("**/api/tickets/*/checkin", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    // The client may have aborted while we waited (that is the bug). Continuing an aborted
    // request throws; the server then simply never saw it, which is what production did too.
    await route.continue().catch(() => undefined);
  });
}

async function ticketRow(ticketId: string) {
  return db().ticket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { checkedInAt: true, checkInSource: true, status: true },
  });
}

/** Poll until the server has recorded the check-in, and return the recorded instant. */
async function waitForCheckin(ticketId: string, timeout = 40_000): Promise<Date> {
  await expect
    .poll(async () => (await ticketRow(ticketId)).checkedInAt !== null, {
      timeout,
      message: "the server never recorded the check-in",
    })
    .toBe(true);
  return (await ticketRow(ticketId)).checkedInAt as Date;
}

/** "19:42", the way the scanner formats it — the venue's wall clock. */
function wallClock(at: Date): string {
  return at.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
}

/**
 * The amber card must name *when* and *by whom*: its evidence rows read "First check-in" with
 * `HH:mm · <relative>` (omitted when the time is unknown) and "Scanned by <who>". When a time is
 * shown it must be the recorded one, give or take the minute boundary a locally-remembered scan
 * time may straddle.
 */
function assertAttribution(text: string, who: string, recordedAt: Date): void {
  expect.soft(text, "the amber card must name the scanner").toContain(`Scanned by${who}`);
  const timed = text.match(/First check-in\s*(\d{2}:\d{2})/);
  if (timed) {
    const allowed = [-60_000, 0, 60_000].map((d) => wallClock(new Date(recordedAt.getTime() + d)));
    expect.soft(allowed, `the amber time ${timed[1]} must be the recorded check-in time`).toContain(timed[1]);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. The QA repro
// ─────────────────────────────────────────────────────────────────────────────

test("scan then rescan at production latency: the rescan is amber, and the ticket is checked in once", async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const door = await seedDoor(request, "Asha Latency");
  await signInAtDoor(page, door);
  await slowCheckins(page, PROD_LATENCY_MS);

  await typeCode(page, door.code);
  await expect(verdict(page)).toContainText("Admit", { timeout: 10_000 });
  await expect(verdictTone(page)).toHaveAttribute("data-tone", "admit");
  await waitForVerdictToClear(page);

  await typeCode(page, door.code);
  // The bug: this read green a second time.
  await expect(verdict(page)).toBeVisible({ timeout: 10_000 });
  await expect(verdictTone(page), "a rescan must be amber").toHaveAttribute("data-tone", "repeat");
  const second = await verdictText(page);
  expect.soft(second, "a rescan must never be green").not.toMatch(/^Admit|Saved on this phone/);
  expect.soft(second).toContain("Already in");

  // Header: never "waiting to sync" while online and the server is answering. Checked BEFORE the
  // database poll on purpose — the client's 30 s backstop drain eventually clears the queue, so
  // asserting this after waiting on the database would pass over exactly the state QA saw.
  await expect(syncLine(page), "an online scanner must not sit on unsynced scans").toHaveText(
    /^Synced$/,
    { timeout: 10_000 }
  );

  // Exactly one check-in, and the second scan did not move it.
  const firstAt = await waitForCheckin(door.ticketId);
  const row = await ticketRow(door.ticketId);
  expect(row.checkedInAt?.getTime(), "the second scan must not rewrite checkedInAt").toBe(firstAt.getTime());
  expect(row.checkInSource).toBe(`pin:${LABEL}`);
  expect(
    await db().ticket.count({ where: { eventId: door.eventId, checkedInAt: { not: null } } }),
    "exactly one check-in on this event"
  ).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. The fast path, where the server's 409 is the evidence
// ─────────────────────────────────────────────────────────────────────────────

test("scan then rescan with no added latency: amber, naming the time and the scanner label", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const door = await seedDoor(request, "Bala Fast");
  await signInAtDoor(page, door);

  await typeCode(page, door.code);
  await expect(verdict(page)).toContainText("Admit", { timeout: 10_000 });
  await expect(verdictTone(page)).toHaveAttribute("data-tone", "admit");
  const firstAt = await waitForCheckin(door.ticketId, 15_000);
  await waitForVerdictToClear(page);

  await typeCode(page, door.code);
  await expect(verdict(page)).toBeVisible({ timeout: 10_000 });
  await expect(verdictTone(page), "a rescan must be amber").toHaveAttribute("data-tone", "repeat");
  const amber = await verdictText(page);
  expect.soft(amber, "a rescan must never be green").not.toMatch(/^Admit|Saved on this phone/);
  expect.soft(amber).toContain("Already in");
  assertAttribution(amber, LABEL, firstAt);

  const row = await ticketRow(door.ticketId);
  expect(row.checkedInAt?.getTime(), "the second scan must not rewrite checkedInAt").toBe(firstAt.getTime());
  expect(row.checkInSource).toBe(`pin:${LABEL}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. A code that is not ours
// ─────────────────────────────────────────────────────────────────────────────

test("an unknown code is refused, never green, and changes nothing", async ({ page, request }) => {
  test.setTimeout(90_000);
  const door = await seedDoor(request, "Chit Untouched");
  await signInAtDoor(page, door);

  const FAKE = "EF-ZZZZZZ-01";
  await typeCode(page, FAKE);
  await expect(verdict(page)).toBeVisible({ timeout: 10_000 });
  await expect(verdictTone(page), "an unknown code must never read green").toHaveAttribute("data-tone", "refuse");
  const text = await verdictText(page);
  expect(text, "a refusal must be a refusal, with a reason").toMatch(/Do not admit|Not on this list/);

  expect(await db().ticket.count({ where: { code: FAKE } }), "no ticket may exist for a fake code").toBe(0);
  const row = await ticketRow(door.ticketId);
  expect(row.checkedInAt, "the real ticket on this event must be untouched").toBeNull();
  expect(
    await db().ticket.count({ where: { eventId: door.eventId, checkedInAt: { not: null } } })
  ).toBe(0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Offline, then signal returns
// ─────────────────────────────────────────────────────────────────────────────

test("offline: green-but-unsynced, a rescan is amber, and reconnecting flushes without a click", async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const door = await seedDoor(request, "Dev Offline");
  await signInAtDoor(page, door);

  await context.setOffline(true);
  await expect(syncLine(page)).toHaveText(/^Offline/, { timeout: 10_000 });

  await typeCode(page, door.code);
  await expect(verdict(page)).toContainText("Admit", { timeout: 10_000 });
  await expect(verdictTone(page)).toHaveAttribute("data-tone", "admit");
  await expect(verdict(page)).toContainText("Saved on this phone · not yet synced");
  await expect(syncLine(page)).toHaveText(/^Offline · 1 waiting$/, { timeout: 10_000 });
  await waitForVerdictToClear(page);

  // Same person, still no signal: this phone's own record is the only evidence, and it is enough.
  await typeCode(page, door.code);
  await expect(verdict(page)).toBeVisible({ timeout: 10_000 });
  await expect(verdictTone(page), "a rescan must be amber").toHaveAttribute("data-tone", "repeat");
  const amber = await verdictText(page);
  expect.soft(amber, "an offline rescan must never be green").not.toMatch(/^Admit|Saved on this phone/);
  expect.soft(amber).toContain("Already in");
  expect(await ticketRow(door.ticketId).then((r) => r.checkedInAt), "nothing reached the server offline").toBeNull();
  await expect(syncLine(page), "the rescan must not queue a second entry").toHaveText(
    /^Offline · 1 waiting$/
  );

  await context.setOffline(false);
  // No click: the reconnect itself must drain the queue.
  await expect(syncLine(page)).toHaveText(/^Synced$/, { timeout: 15_000 });
  const row = await ticketRow(door.ticketId);
  expect(row.checkedInAt, "the flushed check-in must reach the database").not.toBeNull();
  expect(row.checkInSource).toBe(`pin:${LABEL}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. A failing sync is visible, and recoverable by hand
// ─────────────────────────────────────────────────────────────────────────────

test("a sync failure is shown with a Sync now button, and Sync now recovers", async ({ page, request }) => {
  test.setTimeout(120_000);
  const door = await seedDoor(request, "Eve Failing");
  await signInAtDoor(page, door);

  const failing = "**/api/tickets/*/checkin";
  await page.route(failing, (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ success: false, error: "Something went wrong" }),
    })
  );

  await typeCode(page, door.code);
  await expect(verdict(page)).toBeVisible({ timeout: 10_000 });
  await expect(syncLine(page)).toHaveText(/^1 waiting$/, { timeout: 10_000 });

  // "Online · 1 waiting to sync" alone is what QA stared at with no idea anything was wrong.
  const syncError = page.getByTestId("sync-error");
  await expect(syncError, "a failing sync must be said out loud").toBeVisible({ timeout: 35_000 });
  await expect(syncError).toHaveAttribute("role", "alert");
  const syncNow = page.getByRole("button", { name: "Sync now", exact: true });
  await expect(syncNow).toBeVisible();
  expect(await ticketRow(door.ticketId).then((r) => r.checkedInAt)).toBeNull();

  await page.unroute(failing);
  await syncNow.click();
  await expect(syncLine(page)).toHaveText(/^Synced$/, { timeout: 15_000 });
  await expect(syncError).toBeHidden();
  const row = await ticketRow(door.ticketId);
  expect(row.checkedInAt).not.toBeNull();
  expect(row.checkInSource).toBe(`pin:${LABEL}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// Harness
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compile every route this file touches before any assertion depends on one.
 *
 * Same discriminator as `registration-file.spec.ts`: under `next dev` a route that has not been
 * produced yet answers Next's own HTML 404, and a warm-up request that merely *fired* proves
 * nothing. Every handler here is wrapped in `withApiErrors()`, so `application/json` — whatever
 * the status — is proof the handler ran. Here a cold route is worse than a false 404: a first
 * check-in that spends 20 s compiling is exactly the slow-server condition test 1 injects on
 * purpose, and would make every other test look like it.
 *
 * Bogus ids and a throwaway client address: this must compile routes and change nothing, and
 * the PIN exchange is rate limited per IP.
 */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.97" },
  });

  async function apiIsRouted(
    label: string,
    send: () => Promise<{ headers(): Record<string, string> }>
  ): Promise<void> {
    for (let attempt = 0; attempt < 80; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }

  try {
    // Pages: compile time only.
    await ctx.get("/scan", { timeout: 120_000 }).catch(() => null);
    await ctx.get("/scan/warm-up-not-an-event", { timeout: 120_000 }).catch(() => null);

    await apiIsRouted("PUT /api/events/[id]/scanner-pin", () =>
      ctx.put("/api/events/warm-up/scanner-pin", { data: {} })
    );
    await apiIsRouted("POST /api/scan/[eventId]/auth", () =>
      ctx.post("/api/scan/warm-up/auth", { data: {} })
    );
    await apiIsRouted("GET /api/events/[id]/manifest", () => ctx.get("/api/events/warm-up/manifest"));
    await apiIsRouted("GET /api/events/[id]/manifest/delta", () =>
      ctx.get("/api/events/warm-up/manifest/delta?since=2026-01-01T00:00:00.000Z")
    );
    await apiIsRouted("POST /api/tickets/[id]/checkin", () =>
      ctx.post("/api/tickets/warm-up/checkin", { data: {} })
    );
  } finally {
    await ctx.dispose();
  }
}
