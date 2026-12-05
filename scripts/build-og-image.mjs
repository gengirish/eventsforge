// Regenerates public/og-default.png — the fallback social card (OG_DEFAULT_IMAGE).
//
//   node scripts/build-og-image.mjs            # writes public/og-default.png
//   node scripts/build-og-image.mjs --out x.png
//
// Until 2026-12-05 the card was a hand-made PNG with no source, and it carried the retired
// host `eventsforge.intelliforge.tech` in its pixels. This script is now its source: change the
// copy or the domain HERE and re-run, never edit the PNG. 1200×630 CSS px at 2× (2400×1260),
// matching the previous file. Fonts come from Google Fonts (the same three families
// src/app/layout.tsx loads); the script waits for them and fails rather than ship a fallback face.
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DOMAIN = "eventsforge.app"; // canonical host is www.eventsforge.app (next.config.ts)
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : "public/og-default.png";
const mark = readFileSync(resolve("public/brand/mark.svg"), "utf8").replace(/<!--[\s\S]*?-->/g, "");

const html = `<!doctype html><html><head>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@800&family=Source+Sans+3:wght@400&family=JetBrains+Mono:wght@700&display=block" rel="stylesheet">
<style>
  *{margin:0;box-sizing:border-box}
  body{width:1200px;height:630px;overflow:hidden;background:#0a0b1e;color:#e5e7eb;position:relative;
    background-image:linear-gradient(rgba(99,102,241,.06) 1px,transparent 1px),linear-gradient(90deg,rgba(99,102,241,.06) 1px,transparent 1px);
    background-size:32px 32px}
  .glow{position:absolute;left:120px;top:-60px;width:620px;height:620px;border-radius:50%;
    background:radial-gradient(circle,rgba(99,102,241,.30),rgba(99,102,241,0) 65%)}
  .wrap{position:relative;padding:72px 72px 0}
  .brand{display:flex;align-items:center;gap:28px}
  .brand svg{width:76px;height:76px;filter:drop-shadow(0 8px 24px rgba(0,0,0,.5))}
  .word{font:800 52px/1 'Plus Jakarta Sans';letter-spacing:-.02em}
  .word b{color:#f59e0b;font-weight:800}
  h1{margin-top:64px;font:800 72px/1.06 'Plus Jakarta Sans';letter-spacing:-.035em;max-width:900px}
  p{margin-top:22px;font:400 28px/1.4 'Source Sans 3';color:#a8b0c0;max-width:640px}
  .url{position:absolute;left:72px;bottom:56px;font:700 24px/1 'JetBrains Mono';color:#a685ff}
</style></head><body>
<div class="glow"></div>
<div class="wrap">
  <div class="brand">${mark}<span class="word">Events<b>Forge</b></span></div>
  <h1>Ticketing and registrations for events in India.</h1>
  <p>Sell tickets, collect what you need at signup, and check people in at the door from a phone that works without signal.</p>
</div>
<div class="url">${DOMAIN}</div>
</body></html>`;

const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 2 });
await page.setContent(html, { waitUntil: "networkidle" });
const ok = await page.evaluate(async () => {
  await document.fonts.ready;
  return ["800 52px 'Plus Jakarta Sans'", "400 30px 'Source Sans 3'", "700 24px 'JetBrains Mono'"].every((f) => document.fonts.check(f));
});
if (!ok) {
  console.error("Fonts did not load; refusing to write a card in a fallback face.");
  process.exit(1);
}
await page.screenshot({ path: out });
await browser.close();
console.log("wrote", out);
