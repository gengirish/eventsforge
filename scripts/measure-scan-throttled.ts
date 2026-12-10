/**
 * Times a scan on a **production build**, at normal speed and at 4× CPU throttling — roughly a
 * cheap Android phone.
 *
 *   DATABASE_URL=<loopback throwaway> npx tsx scripts/measure-scan-throttled.ts \
 *     [--base http://localhost:3200] [--runs 5] [--keep]
 *
 * Why a script: the Playwright config always boots `next dev`, and development-mode React is
 * several times slower than production — `scanner-a11y.spec.ts` measured 7 s from Enter to the
 * card at 4× under `next dev`, which says nothing about a phone at a door. This runs against
 * `next build && next start` and prints, per CPU rate, the median and worst of:
 *
 *   enterToCardMs   Enter in the manual field → the green card in the DOM
 *   cardVisibleMs   the green card in the DOM → gone (should be ~ADMIT_RESUME_MS, 2000)
 *
 * Every sample is a fresh ticket, so each one is a real admit through record-then-send.
 * Seeds its own org, event, tickets and PIN; refuses a non-loopback DATABASE_URL; purges unless
 * `--keep`.
 */
import { randomBytes, scryptSync } from "node:crypto";
import { chromium, type Page } from "@playwright/test";
import { db, disconnect, purge, seedOrg, seedTicket } from "../tests/e2e/helpers";

const args = process.argv.slice(2);
const arg = (name: string, fallback: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const BASE = arg("--base", "http://localhost:3200");
const RUNS = Number(arg("--runs", "5"));
const KEEP = args.includes("--keep");
const PIN = "827364";
const TAG = `scanperf-${Date.now().toString(36)}`;
const RATES = [1, 4];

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

async function oneScan(page: Page, code: string) {
  const card = page.getByTestId("verdict-card");
  await page.getByRole("textbox", { name: /type the ticket code/i }).fill(code);
  const t0 = Date.now();
  await page.keyboard.press("Enter");
  await card.waitFor({ state: "attached", timeout: 20_000 });
  const t1 = Date.now();
  const tone = await card.getAttribute("data-tone");
  await card.waitFor({ state: "detached", timeout: 20_000 });
  const t2 = Date.now();
  return { tone, enterToCardMs: t1 - t0, cardVisibleMs: t2 - t1 };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function main() {
  refuseRemoteDb();
  const seeded = await seedOrg({
    tag: TAG,
    events: [{ slug: "door", title: "Perf Door", tiers: [{ name: "General", pricePaise: 0, quantityTotal: 100 }] }],
  });
  const eventId = seeded.eventIds.door;
  const tier = await db().ticketType.findFirstOrThrow({ where: { eventId }, select: { id: true } });
  const codes: string[] = [];
  for (let i = 0; i < RUNS * RATES.length + 1; i++) {
    const t = await seedTicket({ tag: TAG, orgId: seeded.orgId, eventId, ticketTypeId: tier.id, attendeeName: `Perf ${i}`, suffix: `p${i}` });
    codes.push(t.code);
  }
  await db().event.update({ where: { id: eventId }, data: { scannerPinHash: hashPin(PIN), scannerPinSetAt: new Date() } });

  const browser = await chromium.launch();
  const results: Record<string, unknown> = {};
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      extraHTTPHeaders: { "x-forwarded-for": "203.0.113.41" },
    });
    const page = await context.newPage();
    await page.goto(`${BASE}/scan`);
    await page.getByLabel("Event ID").fill(eventId);
    await page.getByLabel("Door PIN").fill(PIN);
    await page.getByLabel(/Your name/).fill("Perf");
    await page.getByRole("button", { name: "Start scanning" }).click();
    await page.waitForURL(`**/scan/${eventId}`);
    await page.getByRole("progressbar").waitFor({ timeout: 30_000 });
    // Warm-up scan, not counted: first-use JIT and the first request on the connection.
    await oneScan(page, codes.pop()!);

    const cdp = await context.newCDPSession(page);
    for (const rate of RATES) {
      await cdp.send("Emulation.setCPUThrottlingRate", { rate });
      const samples = [];
      for (let i = 0; i < RUNS; i++) samples.push(await oneScan(page, codes.pop()!));
      const enter = samples.map((s) => s.enterToCardMs);
      const visible = samples.map((s) => s.cardVisibleMs);
      results[`${rate}x`] = {
        tones: [...new Set(samples.map((s) => s.tone))],
        enterToCardMs: { median: median(enter), worst: Math.max(...enter) },
        cardVisibleMs: { median: median(visible), shortest: Math.min(...visible) },
      };
    }
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    console.log(JSON.stringify({ base: BASE, runs: RUNS, results }, null, 2));
  } finally {
    await browser.close();
    if (!KEEP) await purge(TAG);
    await disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
