import { test, expect, request as playwrightRequest, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * Phase 4 of the 2026-12 scanner redesign: search by name, and the accessibility pass.
 *
 * What a screen reader hears, where the keyboard focus goes, and whether Tab can escape a card are
 * not visible in a screenshot and no unit test can reach them — the DOM, focus and `inert` only
 * exist in a browser. Each assertion here is one a sighted mouse user would never notice failing.
 *
 * Also: the order picker's mono code size (a Phase 3 flag), and a 4× CPU-throttled scan, timed,
 * so the 2 s green card is known to hold on a cheap phone.
 *
 * Screenshots: `docs/scanner/screenshots/phase4/`, 390×844 and 360×740.
 */

const TAG = `scana11y-${Date.now().toString(36)}`;
const PIN = "461958";
const LABEL = "Gate 4";
// SCANNER_SHOTS_DIR redirects a run (e.g. the final set) without overwriting this phase's record.
const OUT = resolve(process.cwd(), process.env.SCANNER_SHOTS_DIR ?? "docs/scanner/screenshots/phase4");
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

test.use({
  extraHTTPHeaders: { "x-forwarded-for": "203.0.113.96" },
  serviceWorkers: "block",
  permissions: ["camera"],
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  launchOptions: {
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  },
});

type Seat = { ticketId: string; code: string; name: string };
let eventId: string;
let total = 0;
const orders: Record<string, { reference: string; seats: Seat[] }> = {};

function reference(): string {
  return `EF-${[...randomBytes(6)].map((b) => ALPHABET[b % ALPHABET.length]).join("")}`;
}

test.beforeAll(async ({ request }, testInfo) => {
  test.skip(!hasDatabase, "needs DATABASE_URL");
  testInfo.setTimeout(300_000);
  mkdirSync(OUT, { recursive: true });
  await warmRoutes(String(testInfo.project.use.baseURL));

  const seeded = await seedOrg({
    tag: TAG,
    events: [{ slug: "door", title: "Bengaluru Design Week", tiers: [{ name: "Early Bird", pricePaise: 0, quantityTotal: 80 }] }],
  });
  eventId = seeded.eventIds.door;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });

  async function seedOrder(key: string, people: string[]) {
    const ref = reference();
    const order = await db().order.create({
      data: {
        orgId: seeded.orgId,
        eventId,
        reference: ref,
        status: "PAID",
        buyerName: people[0],
        buyerEmail: `buyer-${key}@${TAG}.test`,
        subtotalPaise: 0,
        totalPaise: 0,
        paidAt: new Date(),
      },
      select: { id: true },
    });
    const seats: Seat[] = [];
    for (const [i, attendeeName] of people.entries()) {
      const code = `${ref}-${String(i + 1).padStart(2, "0")}`;
      const row = await db().ticket.create({
        data: {
          orgId: seeded.orgId,
          eventId,
          orderId: order.id,
          ticketTypeId: tier.id,
          token: randomBytes(32).toString("base64url"),
          code,
          attendeeName,
          attendeeEmail: `${key}-${i}@${TAG}.test`,
          status: "ISSUED",
        },
        select: { id: true },
      });
      seats.push({ ticketId: row.id, code, name: attendeeName });
    }
    total += seats.length;
    orders[key] = { reference: ref, seats };
  }

  await seedOrder("announce", ["Asha Rao"]);
  await seedOrder("search", ["Meera Iyer", "Meenakshi Sundaram"]);
  await seedOrder("searchNarrow", ["Kabir Shah"]);
  await seedOrder("picker", ["Nila Menon", "Tara Das", "Ishaan Pillai"]);
  await seedOrder("slow", ["Dev Throttled"]);

  const res = await request.put(`/api/events/${eventId}/scanner-pin`, {
    headers: identity(seeded.clerkUserId),
    data: { pin: PIN },
  });
  expect(res.status(), "seeding the door PIN").toBe(200);
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

async function signInAtDoor(page: Page): Promise<void> {
  await page.goto("/scan");
  await page.getByLabel("Event ID").fill(eventId);
  await page.getByLabel("Door PIN").fill(PIN);
  await page.getByLabel(/Your name/).fill(LABEL);
  await page.getByRole("button", { name: "Start scanning" }).click();
  await page.waitForURL(`**/scan/${eventId}`);
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuemax", String(total), { timeout: 30_000 });
  await expect(page.getByTestId("sync-chip")).toHaveText(/^Synced$/, { timeout: 15_000 });
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
}

const field = (page: Page) => page.getByRole("textbox", { name: /type the ticket code/i });
const card = (page: Page) => page.getByTestId("verdict-card");
const announcer = (page: Page) => page.getByTestId("verdict-announcer");

/** Keyboard only: focus the field, type, Enter. */
async function typeAndEnter(page: Page, code: string) {
  await field(page).focus();
  await page.keyboard.type(code);
  await page.keyboard.press("Enter");
}

const focusInsideCard = (page: Page) =>
  page.evaluate(() => !!document.activeElement?.closest('[data-testid="verdict-card"]'));

test("the verdict is announced from one always-mounted live region, and cleared between cards", async ({ page }) => {
  test.setTimeout(120_000);
  const seat = orders.announce.seats[0];
  await signInAtDoor(page);

  // Present (and empty) before any scan: a region inserted already filled is not reliably read.
  await expect(announcer(page)).toHaveAttribute("aria-live", "assertive");
  await expect(announcer(page)).toHaveText("");
  // Exactly one assertive region in the scanner, so two never talk over each other. (Next.js
  // adds its own route announcer outside <main>; that one speaks only on navigation.)
  expect(await page.locator('main [aria-live="assertive"]').count()).toBe(1);

  await typeAndEnter(page, seat.code);
  await expect(announcer(page)).toHaveText(new RegExp(`^Admit\\. ${seat.name}\\.`), { timeout: 15_000 });
  await expect(card(page)).toHaveCount(0, { timeout: 10_000 });
  await expect(announcer(page)).toHaveText("");

  await typeAndEnter(page, seat.code);
  await expect(announcer(page)).toHaveText(
    new RegExp(`^Already in\\. ${seat.name}\\. First check-in \\d\\d:\\d\\d · .*, scanned by ${LABEL}\\.$`),
    { timeout: 15_000 }
  );
});

test("a card takes the focus, the page behind is inert, Esc dismisses, and focus returns to the field", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInAtDoor(page);
  const typo = `${orders.picker.reference}-09`;

  await typeAndEnter(page, typo);
  await expect(card(page)).toHaveAttribute("data-tone", "refuse", { timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Back to scanning" })).toBeFocused();
  expect(await field(page).evaluate((el) => el.closest("[inert]") !== null), "the field is inert behind the card").toBe(
    true
  );
  // Tab around: focus never leaves the card for something it is covering.
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    expect(await focusInsideCard(page), `Tab ${i + 1} stayed inside the card`).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(card(page)).toHaveCount(0);
  await expect(field(page)).toBeFocused();
  // The typo stays in the box to be corrected, not retyped.
  await expect(field(page)).toHaveValue(typo.replace(/^EF-/, ""));
  expect(await field(page).evaluate((el) => el.closest("[inert]") === null)).toBe(true);
});

test("order picker and exit sheet work from the keyboard alone, and hand the focus back", async ({ page }) => {
  test.setTimeout(120_000);
  await signInAtDoor(page);
  const order = orders.picker;

  await typeAndEnter(page, order.reference);
  const sheet = page.getByRole("dialog", { name: `Order ${order.reference}` });
  await expect(sheet).toBeVisible({ timeout: 15_000 });
  // Focus is trapped in the sheet; walk to the first checkbox and untick it with Space.
  let onCheckbox = false;
  for (let i = 0; i < 6 && !onCheckbox; i++) {
    await page.keyboard.press("Tab");
    onCheckbox = await page.evaluate(
      () => (document.activeElement as HTMLInputElement | null)?.type === "checkbox"
    );
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
  }
  expect(onCheckbox, "a checkbox is reachable by Tab").toBe(true);
  await page.keyboard.press("Space");
  await expect(sheet.getByRole("button", { name: "Check in 2 people" })).toBeVisible();

  // Phase 3 flag: the code under each name renders at its declared size.
  const codeSize = await sheet
    .getByText(order.seats[0].code, { exact: true })
    .evaluate((el) => ({ size: getComputedStyle(el).fontSize, family: getComputedStyle(el).fontFamily }));
  test.info().annotations.push({ type: "picker-code-font", description: JSON.stringify(codeSize) });
  expect(codeSize.size).toBe("14px");

  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(field(page)).toBeFocused();
  // Cancelling checked nobody in.
  expect(
    await db().ticket.count({ where: { id: { in: order.seats.map((s) => s.ticketId) }, checkedInAt: { not: null } } })
  ).toBe(0);

  const exitButton = page.getByRole("button", { name: "Exit scanner" });
  await exitButton.focus();
  await page.keyboard.press("Enter");
  const exit = page.getByRole("dialog", { name: "Exit the scanner?" });
  await expect(exit).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(exit).toHaveCount(0);
  await expect(exitButton).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`/scan/${eventId}$`));
});

test("search by name: finds by any word's start, picks through the resolver, and works offline", async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  await signInAtDoor(page);
  const meera = orders.search.seats[0];

  await page.getByRole("button", { name: "Search by name" }).click();
  const sheet = page.getByRole("dialog", { name: "Search by name" });
  await expect(sheet).toBeVisible();
  const box = sheet.getByRole("searchbox", { name: "Attendee name" });
  await expect(box).toBeFocused();
  await page.keyboard.type("m");
  await expect(sheet.getByTestId("name-search-summary")).toHaveText("Type at least 2 letters of a name.");
  await page.keyboard.type("ee");
  await expect(sheet.getByTestId("name-search-summary")).toHaveText("2 matches");
  // Alphabetical within a rank: Meenakshi before Meera. One more letter narrows to Meera.
  await page.keyboard.type("r");
  await expect(sheet.getByTestId("name-search-summary")).toHaveText("1 match");
  await expect(sheet.getByRole("button", { name: /Meera Iyer/ })).toContainText("Not in");
  await page.screenshot({ path: resolve(OUT, "390x844-01-search-results.png") });

  // Pick from the keyboard: Tab to the first result, Enter.
  await page.keyboard.press("Tab");
  await expect(sheet.getByRole("button", { name: /Meera Iyer/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(sheet).toHaveCount(0);
  await expect(card(page)).toHaveAttribute("data-tone", "admit", { timeout: 15_000 });
  await expect(card(page)).toContainText(meera.name);
  await expect
    .poll(async () => (await db().ticket.findUniqueOrThrow({ where: { id: meera.ticketId } })).checkedInAt, {
      timeout: 30_000,
    })
    .not.toBeNull();
  await expect(card(page)).toHaveCount(0, { timeout: 10_000 });

  // Offline: the list is on the phone, so search still works, and knows who is in.
  await context.setOffline(true);
  await expect(page.getByTestId("sync-chip")).toHaveText(/^Offline/, { timeout: 10_000 });
  await page.getByRole("button", { name: "Search by name" }).click();
  await page.keyboard.type("iyer");
  await expect(sheet.getByRole("button", { name: /Meera Iyer/ })).toContainText(/In \d\d:\d\d/);
  await sheet.getByRole("button", { name: /Meera Iyer/ }).click();
  // The resolver, not the search, decides: she is already in.
  await expect(card(page)).toHaveAttribute("data-tone", "repeat", { timeout: 15_000 });
  await page.getByRole("button", { name: "Back to scanning" }).click();

  // "Not on this list" offers it too.
  await typeAndEnter(page, `${orders.search.reference}-07`);
  await expect(card(page)).toHaveAttribute("data-tone", "refuse", { timeout: 15_000 });
  // Scoped to the card: Playwright's role query still sees the (inert) manual-bar button behind it.
  await card(page).getByRole("button", { name: "Search by name" }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("searchbox", { name: "Attendee name" })).toBeFocused();
  await page.keyboard.press("Escape");
  await context.setOffline(false);
});

for (const vp of [
  { name: "390x844", width: 390, height: 844 },
  { name: "360x740", width: 360, height: 740 },
] as const) {
  test(`screenshots at ${vp.name}: search sheet and the not-on-list card with Search by name`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await signInAtDoor(page);
    await page.getByRole("button", { name: "Search by name" }).click();
    await page.keyboard.type("sha");
    await expect(page.getByTestId("name-search-summary")).toHaveText(/match/);
    await page.screenshot({ path: resolve(OUT, `${vp.name}-02-search-sheet.png`) });
    await page.keyboard.press("Escape");

    await typeAndEnter(page, `${orders.searchNarrow.reference}-05`);
    await expect(card(page)).toHaveAttribute("data-tone", "refuse", { timeout: 15_000 });
    const search = card(page).getByRole("button", { name: "Search by name" });
    await expect(search).toBeVisible();
    // Both buttons in the shared row meet the 44 px floor at this width.
    for (const b of [search, card(page).getByRole("button", { name: "Back to scanning" })]) {
      expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await page.screenshot({ path: resolve(OUT, `${vp.name}-03-not-on-list-search.png`) });
  });
}

/**
 * A cheap Android phone, roughly: 4× CPU throttling through the DevTools protocol. Times the
 * scan from Enter to the card, and how long the green card actually stays. Recorded as
 * annotations for the phase report; the bounds are deliberately loose — this is a canary for a
 * card that never appears or vanishes instantly, not a benchmark.
 */
test("throttled 4× CPU: the green card appears promptly and stays about two seconds", async ({ page }) => {
  test.setTimeout(150_000);
  await signInAtDoor(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  try {
    await field(page).fill(orders.slow.seats[0].code);
    const t0 = Date.now();
    await page.keyboard.press("Enter");
    await expect(card(page)).toHaveAttribute("data-tone", "admit", { timeout: 15_000 });
    const t1 = Date.now();
    await expect(card(page)).toHaveCount(0, { timeout: 15_000 });
    const t2 = Date.now();
    const timing = { enterToCardMs: t1 - t0, cardVisibleMs: t2 - t1 };
    test.info().annotations.push({ type: "throttled-4x", description: JSON.stringify(timing) });
    console.log("[throttled-4x]", JSON.stringify(timing));
    // Under `next dev` at 4× most of this is development-mode React; the production figure is
    // measured by scripts/measure-scan-throttled.ts. This bound only catches a card that never comes.
    expect(timing.enterToCardMs).toBeLessThan(12_000);
    expect(timing.cardVisibleMs).toBeGreaterThan(1_500);
    expect(timing.cardVisibleMs).toBeLessThan(6_000);
  } finally {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  }
});

/** Compile the routes this file hits before any test's clock starts — see scanner-rescan.spec.ts. */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: { "x-forwarded-for": "198.51.100.96" } });
  async function apiIsRouted(label: string, send: () => Promise<{ headers(): Record<string, string> }>) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const res = await send().catch(() => null);
      if ((res?.headers()["content-type"] ?? "").includes("application/json")) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`[warm-up] ${label} never answered as a route; the dev server is not ready`);
  }
  try {
    await ctx.get("/scan", { timeout: 120_000 }).catch(() => null);
    await ctx.get("/scan/warm-up-not-an-event", { timeout: 120_000 }).catch(() => null);
    await apiIsRouted("PUT scanner-pin", () => ctx.put("/api/events/warm-up/scanner-pin", { data: {} }));
    await apiIsRouted("POST scan auth", () => ctx.post("/api/scan/warm-up/auth", { data: {} }));
    await apiIsRouted("GET manifest", () => ctx.get("/api/events/warm-up/manifest"));
    await apiIsRouted("GET manifest delta", () => ctx.get("/api/events/warm-up/manifest/delta?since=2026-01-01T00:00:00.000Z"));
    await apiIsRouted("POST checkin", () => ctx.post("/api/tickets/warm-up/checkin", { data: {} }));
  } finally {
    await ctx.dispose();
  }
}
