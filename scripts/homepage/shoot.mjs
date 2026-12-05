// Homepage QA tool (homepage redesign, 2026-12). Not part of the app.
// Usage: node scripts/homepage/shoot.mjs <baseUrl> <outDir> [label]
// Takes full-page screenshots at 320/390/768/1280, and reports per width:
//   horizontal overflow, primary-button count in the first viewport and whole page,
//   "Sign in" occurrences, zero counters and empty-state text.
import { chromium } from "playwright";
import fs from "node:fs";

const [base = "http://localhost:3200", out = "shots", label = "page"] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const widths = [320, 390, 768, 1280];
const browser = await chromium.launch(
  process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}
);
const report = {};
for (const w of widths) {
  const page = await browser.newPage({ viewport: { width: w, height: w >= 1024 ? 800 : 844 } });
  await page.addInitScript(() => {
    window.__cls = 0;
    new PerformanceObserver((l) => {
      for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value;
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto(base + "/", { waitUntil: "networkidle" });
  await page.screenshot({ path: `${out}/${label}-${w}-fold.png` });
  await page.screenshot({ path: `${out}/${label}-${w}-full.png`, fullPage: true });
  report[w] = await page.evaluate(() => {
    const vh = window.innerHeight;
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
    };
    const primaries = [...document.querySelectorAll('[data-variant="default"]')].filter(visible);
    const text = document.body.innerText;
    return {
      cls: Number(window.__cls.toFixed(4)),
      sampleLabel: /Sample ticket/i.test(document.body.innerText),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      primaryTotal: primaries.length,
      primaryInFold: primaries.filter((e) => e.getBoundingClientRect().top < vh).length,
      primaryHrefs: [...new Set(primaries.map((e) => e.getAttribute("href")))],
      signInLinks: [...document.querySelectorAll('a[href="/sign-in"]')].filter(visible).length,
      zeroCounter: /\b0\s+on sale now\b/i.test(text),
      emptyState: /No events are on sale right now/i.test(text),
      discoveryRelease: /discovery release/i.test(text),
      twoWordName: /Events Forge/.test(text),
    };
  });
  await page.close();
}
await browser.close();
console.log(JSON.stringify(report, null, 1));
