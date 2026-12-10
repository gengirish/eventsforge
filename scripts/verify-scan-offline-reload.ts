/**
 * Proves an offline reload of `/scan/<eventId>` opens the scanner, not `/offline`.
 *
 *   DATABASE_URL=<loopback throwaway> npx tsx scripts/verify-scan-offline-reload.ts \
 *     [--base http://localhost:3200] [--keep]
 *
 * Needs a **production build** (`next build && next start`): `PwaRegister` registers the service
 * worker only when NODE_ENV is "production", so no `next dev` run — and therefore no Playwright
 * spec under this repo's config, which always boots `next dev` — can observe the fix. That is why
 * this is a script and not a spec.
 *
 * Two runs, each in a fresh browser context, each signing in through `/scan` exactly as a
 * volunteer does (the client-side `router.replace()` that never produces a navigation the worker
 * could cache — the path the bug lived on):
 *
 *   control  the cached copy of the scanner page is deleted before going offline. That is the
 *            state every phone was in before 2026-12-09, and the reload is expected to land on
 *            `/offline`. If it does not, the check below is not testing anything.
 *   fixed    the page is left as the scanner warmed it. The reload must render the scanner, with
 *            its attendee list read back from IndexedDB (the progress bar's maximum is 1).
 *
 * Seeds its own org, event, ticket and PIN, and refuses a non-loopback DATABASE_URL — it writes.
 * The rows are purged at the end unless `--keep`.
 */
import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { db, disconnect, purge, seedOrg, seedTicket } from "../tests/e2e/helpers";

const args = process.argv.slice(2);
const BASE = args.includes("--base") ? args[args.indexOf("--base") + 1] : "http://localhost:3200";
const KEEP = args.includes("--keep");
const PIN = "640213";
const TAG = `scanoff-${Date.now().toString(36)}`;
const CACHE = "ef-scan-pages-v1";
const OUT = resolve(process.cwd(), "docs/scanner/screenshots/phase2");

function refuseRemoteDb(): void {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error(`Refusing to seed a non-loopback database (${host}).`);
  }
}

/** Same format as `hashScannerPin()` in src/lib/auth.ts: `scrypt:<saltHex>:<hashHex>`. */
function hashPin(pin: string): string {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString("hex")}:${scryptSync(pin, salt, 64).toString("hex")}`;
}

type Outcome = {
  run: string;
  landedOn: "scanner" | "offline-page" | "other";
  chip: string | null;
  /** What the reloaded document reports — the chip is driven by it. */
  navigatorOnLine: boolean | null;
  ok: boolean;
};

async function run(browser: Browser, eventId: string, mode: "control" | "fixed"): Promise<Outcome> {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    extraHTTPHeaders: { "x-forwarded-for": mode === "control" ? "203.0.113.31" : "203.0.113.32" },
  });
  const page = await context.newPage();
  try {
    // Install the worker and let it take control, as the first visit to /scan does.
    await page.goto(`${BASE}/scan`);
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) await page.reload();

    await page.getByLabel("Event ID").fill(eventId);
    await page.getByLabel("Door PIN").fill(PIN);
    await page.getByLabel(/Your name/).fill(`Offline ${mode}`);
    await page.getByRole("button", { name: "Start scanning" }).click();
    await page.waitForURL(`**/scan/${eventId}`);
    await page.getByRole("progressbar").waitFor({ timeout: 30_000 });

    const cached = () =>
      page.evaluate(
        async ([name, path]) => !!(await (await caches.open(name)).match(location.origin + path)),
        [CACHE, `/scan/${eventId}`] as const
      );
    for (let i = 0; i < 40 && !(await cached()); i++) await page.waitForTimeout(250);
    const warmed = await cached();
    if (mode === "fixed" && !warmed) throw new Error("the scanner page never reached the cache");

    if (mode === "control") {
      await page.evaluate(
        async ([name, path]) => void (await (await caches.open(name)).delete(location.origin + path)),
        [CACHE, `/scan/${eventId}`] as const
      );
    }

    await context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => null);
    await page.waitForTimeout(2_000);
    await page.screenshot({ path: resolve(OUT, `offline-reload-${mode}.png`) });

    const chipLocator = page.getByTestId("sync-chip");
    const chip = (await chipLocator.count()) ? (await chipLocator.textContent())?.trim() ?? null : null;
    const navigatorOnLine = await page.evaluate(() => navigator.onLine).catch(() => null);
    const body = (await page.textContent("body")) ?? "";
    const landedOn: Outcome["landedOn"] = chip
      ? "scanner"
      : /offline/i.test(body) && !(await page.getByRole("progressbar").count())
        ? "offline-page"
        : "other";
    // The claim under test is "the scanner opens, with its list". Not the chip: Playwright's
    // `setOffline()` does not reach `navigator.onLine` in a document loaded after it (measured:
    // `true` even on the control's /offline page), so the chip can read "Synced" here — which is
    // also exactly what a phone on wifi-with-no-internet shows. Printed, not asserted.
    const listSize = landedOn === "scanner" ? await page.getByRole("progressbar").getAttribute("aria-valuemax") : null;
    const ok = mode === "control" ? landedOn === "offline-page" : landedOn === "scanner" && listSize === "1";
    return { run: mode, landedOn, chip, navigatorOnLine, ok };
  } finally {
    await context.close();
  }
}

async function main(): Promise<void> {
  refuseRemoteDb();
  mkdirSync(OUT, { recursive: true });

  const seeded = await seedOrg({
    tag: TAG,
    events: [{ slug: "door", title: "Offline Reload Door", tiers: [{ name: "GA", pricePaise: 0, quantityTotal: 5 }] }],
  });
  const eventId = seeded.eventIds.door;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });
  await seedTicket({ tag: TAG, orgId: seeded.orgId, eventId, ticketTypeId: tier.id, attendeeName: "Asha Rao", suffix: "t" });
  await db().event.update({ where: { id: eventId }, data: { scannerPinHash: hashPin(PIN), scannerPinSetAt: new Date() } });

  const browser = await chromium.launch();
  const results: Outcome[] = [];
  try {
    results.push(await run(browser, eventId, "control"));
    results.push(await run(browser, eventId, "fixed"));
  } finally {
    await browser.close();
    if (!KEEP) await purge(TAG);
    await disconnect();
  }

  for (const r of results) {
    console.log(
      `${r.ok ? "PASS" : "FAIL"}  ${r.run.padEnd(8)} landed on ${r.landedOn}` +
        `${r.chip ? ` · chip "${r.chip}"` : ""} · navigator.onLine=${r.navigatorOnLine}`
    );
  }
  console.log(`tag ${TAG} · base ${BASE}`);
  if (results.some((r) => !r.ok)) process.exit(1);
}

main().catch(async (err) => {
  console.error(err);
  await disconnect().catch(() => undefined);
  process.exit(1);
});
