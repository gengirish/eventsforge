// Homepage QA: sticky mobile CTA behaviour. Usage: node scripts/homepage/sticky-check.mjs [baseUrl] [outDir]
// At each width, scrolls through the page and records whether the sticky bar is visible, its
// height, whether it overlaps any footer link, and how many primary buttons are in view.
import { chromium } from "playwright";
const [base = "http://localhost:3200", out] = process.argv.slice(2);
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
for (const w of [320, 390, 768]) {
  const page = await browser.newPage({ viewport: { width: w, height: 700 }, hasTouch: true });
  await page.goto(base + "/", { waitUntil: "networkidle" });
  const total = await page.evaluate(() => document.documentElement.scrollHeight);
  const rows = [];
  for (let y = 0; y <= total; y += 350) {
    await page.evaluate((y) => window.scrollTo(0, y), y);
    await page.waitForTimeout(260);
    rows.push(
      await page.evaluate(() => {
        const bar = document.querySelector("div.fixed.inset-x-0.bottom-0");
        const visible = bar && getComputedStyle(bar).visibility === "visible" && getComputedStyle(bar).display !== "none";
        const br = bar?.getBoundingClientRect();
        const overlapsFooterLink = visible
          ? [...document.querySelectorAll("footer a")].some((a) => {
              const r = a.getBoundingClientRect();
              return r.bottom > br.top && r.top < br.bottom && r.height > 0;
            })
          : false;
        const primaries = [...document.querySelectorAll('[data-variant="default"]')].filter((e) => {
          const r = e.getBoundingClientRect();
          const s = getComputedStyle(e);
          let hidden = false;
          for (let n = e; n; n = n.parentElement) if (getComputedStyle(n).visibility === "hidden") hidden = true;
          return r.height > 0 && r.bottom > 0 && r.top < innerHeight && s.display !== "none" && !hidden;
        }).length;
        const btn = bar?.querySelector("a");
        return { y: scrollY, visible: !!visible, btnH: visible ? Math.round(btn.getBoundingClientRect().height) : null, overlapsFooterLink, primariesInView: primaries };
      })
    );
    if (out && rows.at(-1).visible && !rows.some((r, i) => i < rows.length - 1 && r.visible))
      await page.screenshot({ path: `${out}/sticky-${w}.png` });
  }
  const vis = rows.filter((r) => r.visible);
  console.log(w, JSON.stringify({
    positions: rows.length, visibleAt: vis.length, btnHeight: vis[0]?.btnH ?? null,
    everOverlapsFooterLink: rows.some((r) => r.overlapsFooterLink),
    maxPrimariesInView: Math.max(...rows.map((r) => r.primariesInView)),
    hiddenAtTop: !rows[0].visible, hiddenAtBottom: !rows.at(-1).visible,
  }));
  await page.close();
}
await browser.close();
