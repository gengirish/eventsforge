import { test, expect, request as playwrightRequest, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { db, disconnect, hasDatabase, identity, purge, seedOrg, seedTicket } from "./helpers";

/**
 * The door scanner's phone layout (2026-12 redesign, Phase 2) at the two widths the brief names:
 * 390×844 (a current mid-size phone) and 360×740 (the small Android floor).
 *
 * Two jobs:
 *
 * 1. **Screenshots**, written to `docs/scanner/screenshots/phase2/`, for the phase report. They
 *    are artefacts, not golden images — nothing compares pixels, because a fake camera's test
 *    pattern moves frame to frame.
 * 2. **Layout floors the brief sets**, asserted on every captured state: no horizontal overflow,
 *    every visible button and text field at least 44 px tall, no visible text under 13 px, and the
 *    manual-entry bar inside the viewport. Those are the properties a screenshot shows a human and
 *    a reviewer cannot be trusted to measure by eye.
 *
 * Chromium's fake media device stands in for the camera, so the live viewfinder (corner brackets,
 * aim hint) is what renders. The "camera blocked" state is produced by making `getUserMedia`
 * reject with `NotAllowedError`, which is exactly what a refused permission prompt does — a
 * launch flag cannot un-grant a permission the fake UI auto-accepts.
 */

const TAG = `scanlay-${Date.now().toString(36)}`;
const PIN = "582047";
const LABEL = "Gate 2 Ravi";
// SCANNER_SHOTS_DIR redirects a run (e.g. the final set) without overwriting this phase's record.
const OUT = resolve(process.cwd(), process.env.SCANNER_SHOTS_DIR ?? "docs/scanner/screenshots/phase2");

const VIEWPORTS = [
  { name: "390x844", width: 390, height: 844 },
  { name: "360x740", width: 360, height: 740 },
] as const;

test.use({
  extraHTTPHeaders: { "x-forwarded-for": "203.0.113.98" },
  serviceWorkers: "block",
  permissions: ["camera"],
  launchOptions: {
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  },
});

type Door = { eventId: string; tickets: { ticketId: string; code: string; name: string }[] };
let door: Door;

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
  const eventId = seeded.eventIds.door;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });

  const names = ["Asha Rao", "Girish Hiremath", "Meera Iyer", "Kabir Shah"];
  const tickets = [];
  for (const [i, attendeeName] of names.entries()) {
    const t = await seedTicket({
      tag: TAG,
      orgId: seeded.orgId,
      eventId,
      ticketTypeId: tier.id,
      attendeeName,
      suffix: `t${i}`,
    });
    // A meal coupon on two of them, so Food coupon mode has something to scan.
    if (i < 2) {
      await db().mealCoupon.create({
        data: { orgId: seeded.orgId, eventId, ticketId: t.ticketId, code: `${t.code}-M` },
      });
    }
    tickets.push({ ticketId: t.ticketId, code: t.code, name: attendeeName });
  }

  const res = await request.put(`/api/events/${eventId}/scanner-pin`, {
    headers: identity(seeded.clerkUserId),
    data: { pin: PIN },
  });
  expect(res.status(), "seeding the door PIN").toBe(200);
  door = { eventId, tickets };
});

test.afterAll(async () => {
  if (hasDatabase) await purge(TAG);
  await disconnect();
});

async function signInAtDoor(page: Page): Promise<void> {
  await page.goto("/scan");
  await page.getByLabel("Event ID").fill(door.eventId);
  await page.getByLabel("Door PIN").fill(PIN);
  await page.getByLabel(/Your name/).fill(LABEL);
  await page.getByRole("button", { name: "Start scanning" }).click();
  await page.waitForURL(`**/scan/${door.eventId}`);
  await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "4", { timeout: 30_000 });
  await expect(page.getByTestId("sync-chip")).toHaveText(/^Synced$/, { timeout: 15_000 });
}

/**
 * The brief's floors, measured in the page. Returns offenders rather than asserting inside the
 * page, so a failure names the element.
 */
async function layoutOffenders(page: Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    const overflowX = document.documentElement.scrollWidth - vw;

    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const describe = (el: Element) =>
      `${el.tagName.toLowerCase()}[${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 40)}]`;

    const shortTargets: string[] = [];
    for (const el of document.querySelectorAll("button, input:not([type=hidden]), select, textarea, [role=radio]")) {
      if (!visible(el)) continue;
      // An sr-only control is 1×1 by design and is not a touch target.
      const r = el.getBoundingClientRect();
      if (r.width <= 1 && r.height <= 1) continue;
      if (r.height < 43.5) shortTargets.push(`${describe(el)} h=${r.height.toFixed(1)}`);
    }

    const smallText: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.textContent?.trim();
      const parent = n.parentElement;
      if (!text || !parent || !visible(parent)) continue;
      if (parent.closest("[aria-hidden=true]") && !parent.closest("[data-testid=sync-chip]")) continue;
      const size = parseFloat(getComputedStyle(parent).fontSize);
      if (size < 13) smallText.push(`"${text.slice(0, 30)}" ${size}px`);
    }

    const bar = document.querySelector("#scan-manual-code")?.closest("form");
    const barRect = bar?.getBoundingClientRect();
    const manualBarInView = !!barRect && barRect.top >= 0 && barRect.bottom <= vh + 0.5;

    return { overflowX, shortTargets, smallText, manualBarInView };
  });
}

async function capture(page: Page, viewport: string, state: string, opts: { manualBar?: boolean } = {}) {
  // `next dev`'s floating route indicator sits over the manual bar's "EF-" prefix. It is dev-only
  // chrome that no phone at a door will ever see, so it is hidden from the artefact.
  await page.addStyleTag({ content: "nextjs-portal{display:none!important}" });
  await page.screenshot({ path: resolve(OUT, `${viewport}-${state}.png`) });
  const o = await layoutOffenders(page);
  expect(o.overflowX, `${state}: horizontal overflow`).toBeLessThanOrEqual(0);
  expect(o.shortTargets, `${state}: targets under 44 px`).toEqual([]);
  expect(o.smallText, `${state}: text under 13 px`).toEqual([]);
  if (opts.manualBar !== false) expect(o.manualBarInView, `${state}: manual bar in view`).toBe(true);
}

for (const vp of VIEWPORTS) {
  test.describe(`at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height }, hasTouch: true, isMobile: true });

    test("entry, food, sync sheet and history", async ({ page }) => {
      test.setTimeout(120_000);
      // A door phone that has started the camera once before (U13 remembers the tap per device),
      // so the fake camera starts on its own and the viewfinder is what this screenshot shows.
      await page.addInitScript(() => localStorage.setItem("ef.scan.camera", "started"));
      await signInAtDoor(page);

      await expect(page.getByLabel("Camera viewfinder")).toBeVisible({ timeout: 15_000 });
      await capture(page, vp.name, "01-entry-ready");

      // One admit through the manual bar, then let the green card clear itself.
      const ticket = door.tickets[vp.name === "390x844" ? 0 : 1];
      await page.getByRole("textbox", { name: /type the ticket code/i }).fill(ticket.code);
      await page.getByRole("button", { name: "Check in", exact: true }).click();
      await expect(page.getByTestId("verdict-card")).toContainText("Admit", { timeout: 15_000 });
      await capture(page, vp.name, "02-entry-admit-card", { manualBar: false });
      await expect(page.getByTestId("verdict-card")).toHaveCount(0, { timeout: 10_000 });
      await expect(page.getByText(/^Admitted \d\d:\d\d/)).toBeVisible();
      await capture(page, vp.name, "03-entry-after-admit");

      await page.getByRole("button", { name: /Open sync details/ }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(page.getByRole("button", { name: "Re-download list" })).toBeVisible();
      await capture(page, vp.name, "04-sync-sheet", { manualBar: false });
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);

      await page.getByRole("button", { name: "History" }).click();
      await expect(page.getByRole("dialog")).toContainText(ticket.name);
      await capture(page, vp.name, "05-history-sheet", { manualBar: false });
      await page.keyboard.press("Escape");

      await page.getByRole("radio", { name: /Food coupon/ }).click();
      await expect(page.getByText("Scans use meal coupons. Nobody is checked in.")).toBeVisible();
      await expect(page.getByRole("textbox", { name: /type the coupon code/i })).toBeVisible();
      await capture(page, vp.name, "06-food-mode");
    });

    test("camera blocked fallback", async ({ page }) => {
      test.setTimeout(90_000);
      await page.addInitScript(() => {
        const refuse = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: refuse, configurable: true });
      });
      await signInAtDoor(page);
      // Fresh device: nothing calls getUserMedia until the operator asks for the camera (U13).
      await page.getByRole("button", { name: "Start camera" }).click();
      await expect(page.getByText("Camera blocked")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Try the camera again" })).toBeVisible();
      await capture(page, vp.name, "07-camera-blocked");
    });
  });
}

/** Compile the routes this file hits before any test's clock starts — see scanner-rescan.spec.ts. */
async function warmRoutes(baseURL: string): Promise<void> {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    extraHTTPHeaders: { "x-forwarded-for": "198.51.100.98" },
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
