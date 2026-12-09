import { test, expect, request as playwrightRequest, type Browser, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { db, disconnect, hasDatabase, identity, purge, seedOrg } from "./helpers";

/**
 * The verdict cards, order picker and exit sheet (2026-12 scanner redesign, Phase 3), plus the
 * two-phone door that proposal A (docs/scanner/PROPOSAL-progress.md) exists for.
 *
 * Screenshots go to `docs/scanner/screenshots/phase3/` at 390×844 and 360×740. Like Phase 2's
 * they are artefacts, not golden images; the floors (no overflow, 44 px targets, 13 px text) are
 * what is asserted on each captured state.
 *
 * Fixtures are real multi-ticket orders with `EF-XXXXXX` references in the checkout alphabet, so
 * the resolver's order-code path (`normalizeScanInput` → `order_match`) is the one exercised.
 */

const TAG = `scanvrd-${Date.now().toString(36)}`;
const PIN = "730416";
// SCANNER_SHOTS_DIR redirects a run (e.g. the final set) without overwriting this phase's record.
const OUT = resolve(process.cwd(), process.env.SCANNER_SHOTS_DIR ?? "docs/scanner/screenshots/phase3");
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const VIEWPORTS = [
  { name: "390x844", width: 390, height: 844 },
  { name: "360x740", width: 360, height: 740 },
] as const;

test.use({
  extraHTTPHeaders: { "x-forwarded-for": "203.0.113.97" },
  serviceWorkers: "block",
  permissions: ["camera"],
  launchOptions: {
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  },
});

type Seat = { ticketId: string; code: string; name: string };
type Group = { reference: string; seats: Seat[]; mealCode: string | null };
let eventId: string;
let groups: Record<string, Group>;
let totalTickets = 0;

function reference(): string {
  const bytes = randomBytes(6);
  return `EF-${[...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("")}`;
}

test.beforeAll(async ({ request }, testInfo) => {
  test.skip(!hasDatabase, "needs DATABASE_URL");
  testInfo.setTimeout(300_000);
  mkdirSync(OUT, { recursive: true });
  await warmRoutes(String(testInfo.project.use.baseURL));

  const seeded = await seedOrg({
    tag: TAG,
    events: [
      {
        slug: "door",
        title: "Bengaluru Design Week",
        tiers: [{ name: "Early Bird", pricePaise: 0, quantityTotal: 50 }],
      },
    ],
  });
  eventId = seeded.eventIds.door;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });

  async function seedGroup(key: string, names: string[], withMeal: boolean): Promise<Group> {
    const ref = reference();
    const order = await db().order.create({
      data: {
        orgId: seeded.orgId,
        eventId,
        reference: ref,
        status: "PAID",
        buyerName: names[0],
        buyerEmail: `buyer-${key}@${TAG}.test`,
        subtotalPaise: 0,
        totalPaise: 0,
        paidAt: new Date(),
      },
      select: { id: true },
    });
    const seats: Seat[] = [];
    for (const [i, attendeeName] of names.entries()) {
      const code = `${ref}-${String(i + 1).padStart(2, "0")}`;
      const t = await db().ticket.create({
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
      seats.push({ ticketId: t.id, code, name: attendeeName });
    }
    let mealCode: string | null = null;
    if (withMeal) {
      mealCode = `${seats[seats.length - 1].code}-M`;
      await db().mealCoupon.create({
        data: { orgId: seeded.orgId, eventId, ticketId: seats[seats.length - 1].ticketId, code: mealCode },
      });
    }
    totalTickets += seats.length;
    return { reference: ref, seats, mealCode };
  }

  groups = {
    "390x844": await seedGroup("wide", ["Asha Rao", "Girish Hiremath", "Meera Iyer"], true),
    "360x740": await seedGroup("narrow", ["Kabir Shah", "Nila Menon", "Tara Das"], true),
    twoPhone: await seedGroup("pair", ["Ishaan Pillai"], false),
  };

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

async function signInAtDoor(page: Page, label: string): Promise<void> {
  await page.goto("/scan");
  await page.getByLabel("Event ID").fill(eventId);
  await page.getByLabel("Door PIN").fill(PIN);
  await page.getByLabel(/Your name/).fill(label);
  await page.getByRole("button", { name: "Start scanning" }).click();
  await page.waitForURL(`**/scan/${eventId}`);
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuemax", String(totalTickets), {
    timeout: 30_000,
  });
  await expect(page.getByTestId("sync-chip")).toHaveText(/^Synced$/, { timeout: 15_000 });
}

async function typeCode(page: Page, code: string): Promise<void> {
  await page.getByRole("textbox", { name: /type the ticket code/i }).fill(code);
  await page.getByRole("button", { name: "Check in", exact: true }).click();
}

const card = (page: Page) => page.getByTestId("verdict-card");
const word = (page: Page) => page.getByTestId("verdict-word");

async function layoutOffenders(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const overflowX = document.documentElement.scrollWidth - vw;
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    // Behind an open sheet or a full-screen card the page is covered; measure only what is on top.
    const top =
      document.querySelector('[role="dialog"]') ?? document.querySelector('[data-testid="verdict-card"]') ?? document.body;
    const shortTargets: string[] = [];
    for (const el of top.querySelectorAll("button, a[href], input:not([type=checkbox]), select")) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 43.5) shortTargets.push(`${el.tagName} "${(el.textContent ?? "").trim().slice(0, 30)}" ${Math.round(r.height)}px`);
    }
    const smallText: string[] = [];
    const walker = document.createTreeWalker(top, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = (n.textContent ?? "").trim();
      const el = n.parentElement;
      if (!t || !el || !visible(el) || el.closest("[aria-hidden=true]")) continue;
      const size = parseFloat(getComputedStyle(el).fontSize);
      if (size < 12.9) smallText.push(`"${t.slice(0, 30)}" ${size}px`);
    }
    return { overflowX, shortTargets, smallText };
  });
}

async function capture(page: Page, viewport: string, state: string) {
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  await page.screenshot({ path: resolve(OUT, `${viewport}-${state}.png`) });
  const o = await layoutOffenders(page);
  expect(o.overflowX, `${state}: horizontal overflow`).toBeLessThanOrEqual(0);
  expect(o.shortTargets, `${state}: targets under 44 px`).toEqual([]);
  expect(o.smallText, `${state}: text under 13 px`).toEqual([]);
}

for (const vp of VIEWPORTS) {
  test.describe(`at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, hasTouch: true, isMobile: true });

    test("verdict cards, order picker and the exit sheet", async ({ page, context }) => {
      test.setTimeout(180_000);
      const g = groups[vp.name];
      const label = `Gate ${vp.name === "390x844" ? 1 : 2}`;
      await signInAtDoor(page, label);

      // Proposal B: the event is named in the top bar.
      await expect(page.getByText("Bengaluru Design Week").first()).toBeVisible();

      // ── Admit ────────────────────────────────────────────────────────────
      // The real 2 s auto-clear: the asserts and the capture run inside it, then it must clear.
      await typeCode(page, g.seats[0].code);
      await expect(card(page)).toHaveAttribute("data-tone", "admit", { timeout: 15_000 });
      await expect(word(page)).toHaveText("Admit");
      await expect(card(page)).toContainText(g.seats[0].name);
      await expect(card(page)).toContainText("Ticket 1 of 3 on this order");
      await expect(card(page)).toContainText("tap anywhere to scan now");
      await capture(page, vp.name, "01-admit");
      await expect(card(page)).toHaveCount(0, { timeout: 10_000 });

      // ── Already in (this phone's own record) ─────────────────────────────
      await typeCode(page, g.seats[0].code);
      await expect(card(page)).toHaveAttribute("data-tone", "repeat", { timeout: 15_000 });
      await expect(word(page)).toHaveText("Already in");
      await expect(card(page)).toContainText(`Scanned by${label}`);
      await expect(card(page)).toContainText("Stays until you tap");
      await capture(page, vp.name, "02-already-in");
      // Nothing clears an amber card but a tap — still there well past the green card's 2 s.
      await page.waitForTimeout(3_000);
      await expect(card(page)).toBeVisible();
      await page.getByRole("button", { name: "Back to scanning" }).click();
      await expect(card(page)).toHaveCount(0);

      // ── Order picker ─────────────────────────────────────────────────────
      await typeCode(page, g.reference);
      const sheet = page.getByRole("dialog", { name: `Order ${g.reference}` });
      await expect(sheet).toBeVisible({ timeout: 15_000 });
      const first = sheet.getByRole("checkbox", { name: new RegExp(g.seats[0].name) });
      await expect(first).toBeDisabled();
      await expect(sheet).toContainText(/In \d\d:\d\d/);
      await expect(sheet.getByRole("checkbox", { name: new RegExp(g.seats[1].name) })).toBeChecked();
      await expect(sheet.getByRole("checkbox", { name: new RegExp(g.seats[2].name) })).toBeChecked();
      await capture(page, vp.name, "03-order-picker");
      // Untick one and re-tick it: the count follows the boxes.
      await sheet.getByRole("checkbox", { name: new RegExp(g.seats[2].name) }).uncheck();
      await expect(sheet.getByRole("button", { name: "Check in 1 person" })).toBeVisible();
      await sheet.getByRole("checkbox", { name: new RegExp(g.seats[2].name) }).check();
      await sheet.getByRole("button", { name: "Check in 2 people" }).click();
      await expect(card(page)).toHaveAttribute("data-tone", "admit", { timeout: 15_000 });
      await expect(card(page)).toContainText(`All 2 on ${g.reference} checked in.`);
      await capture(page, vp.name, "04-order-batch-admit");
      await expect(card(page)).toHaveCount(0, { timeout: 10_000 });
      // The server latched all three, once each (the first by the single scan above).
      await expect
        .poll(
          () =>
            db().ticket.count({
              where: { id: { in: g.seats.map((s) => s.ticketId) }, checkedInAt: { not: null } },
            }),
          { timeout: 30_000 }
        )
        .toBe(3);

      // ── Wrong mode: a meal coupon at the door ────────────────────────────
      await typeCode(page, g.mealCode!);
      await expect(card(page)).toHaveAttribute("data-tone", "info", { timeout: 15_000 });
      await expect(word(page)).toHaveText("Wrong mode");
      await capture(page, vp.name, "05-wrong-mode");
      await page.getByRole("button", { name: "Switch to Food coupon" }).click();
      await expect(card(page)).toHaveCount(0);
      await expect(page.getByRole("radio", { name: /Food coupon/ })).toBeChecked();
      await page.getByRole("radio", { name: /Entry/ }).click();

      // ── Not on this list, offline, with "Did you mean" ───────────────────
      await context.setOffline(true);
      await expect(page.getByTestId("sync-chip")).toHaveText(/^Offline/, { timeout: 10_000 });
      const typo = `${g.reference}-04`;
      await typeCode(page, typo);
      await expect(card(page)).toHaveAttribute("data-tone", "refuse", { timeout: 15_000 });
      await expect(word(page)).toHaveText("Not on this list");
      await expect(card(page)).toContainText("Before turning them away");
      await expect(card(page)).toContainText("Did you mean");
      await expect(page.getByRole("button", { name: "Use this" })).toHaveCount(3);
      await capture(page, vp.name, "06-not-on-list");
      // "Use this" runs the suggested code through the same resolver: already in, so amber.
      await page.getByRole("button", { name: "Use this" }).first().click();
      await expect(card(page)).toHaveAttribute("data-tone", "repeat", { timeout: 15_000 });
      await page.getByRole("button", { name: "Back to scanning" }).click();
      await context.setOffline(false);

      // ── Exit asks first, in a sheet ──────────────────────────────────────
      await page.getByRole("button", { name: "Exit scanner" }).click();
      const exit = page.getByRole("dialog", { name: "Exit the scanner?" });
      await expect(exit).toBeVisible();
      await capture(page, vp.name, "07-exit-sheet");
      await exit.getByRole("button", { name: "Keep scanning" }).click();
      await expect(exit).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/scan/${eventId}$`));
    });
  });
}

/**
 * Proposal A's whole reason: phone A admits somebody; phone B, once it has synced, both counts
 * them and — with no signal at all — refuses a second admission with amber evidence naming the
 * other phone, instead of a provisional green the server would overturn later.
 */
test("two phones: B's progress moves after A admits, and B's offline rescan is amber from the list", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const seat = groups.twoPhone.seats[0];
  const a = await phone(browser);
  const b = await phone(browser);
  try {
    await signInAtDoor(a.page, "Gate A");
    await signInAtDoor(b.page, "Gate B");
    const before = Number(await b.page.getByRole("progressbar").getAttribute("aria-valuenow"));

    await typeCode(a.page, seat.code);
    await expect(card(a.page)).toHaveAttribute("data-tone", "admit", { timeout: 15_000 });
    await expect
      .poll(async () => (await db().ticket.findUniqueOrThrow({ where: { id: seat.ticketId } })).checkedInAt, {
        timeout: 30_000,
      })
      .not.toBeNull();

    // A reconnect is one of the things that asks for a delta; it stands in for the minute poll.
    await b.context.setOffline(true);
    await b.context.setOffline(false);
    await expect(b.page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", String(before + 1), {
      timeout: 20_000,
    });
    await expect(b.page.getByText(/at this event · as of \d\d:\d\d/)).toBeVisible();

    await b.context.setOffline(true);
    await expect(b.page.getByTestId("sync-chip")).toHaveText(/^Offline/, { timeout: 10_000 });
    await typeCode(b.page, seat.code);
    await expect(card(b.page)).toHaveAttribute("data-tone", "repeat", { timeout: 15_000 });
    await expect(word(b.page)).toHaveText("Already in");
    await expect(card(b.page)).toContainText("Scanned byGate A");
    await expect(card(b.page)).toContainText("Recorded onEvent list · synced");
    await b.page.screenshot({ path: resolve(OUT, "390x844-08-two-phone-amber.png") });
    // Nothing queued on B: amber is a refusal, never a check-in.
    await expect(b.page.getByTestId("sync-chip")).toHaveText(/^Offline$/);
  } finally {
    await a.context.close();
    await b.context.close();
  }
});

async function phone(browser: Browser) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: "block",
    permissions: ["camera"],
    extraHTTPHeaders: { "x-forwarded-for": `203.0.113.${100 + Math.floor(Math.random() * 100)}` },
  });
  return { context, page: await context.newPage() };
}

/** Compile the routes this file hits before any test's clock starts — see scanner-rescan.spec.ts. */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.97" },
  });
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
    await apiIsRouted("GET manifest delta", () =>
      ctx.get("/api/events/warm-up/manifest/delta?since=2026-01-01T00:00:00.000Z")
    );
    await apiIsRouted("POST checkin", () => ctx.post("/api/tickets/warm-up/checkin", { data: {} }));
  } finally {
    await ctx.dispose();
  }
}
