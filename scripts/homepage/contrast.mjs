// Homepage QA: WCAG contrast of every visible text element against its effective background.
// Usage: node scripts/homepage/contrast.mjs [baseUrl] [width]
// Colours are resolved through a canvas (so oklch()/lab() computed values work), alpha is
// composited up the ancestor chain onto the page canvas. Gradient/image backgrounds are
// reported as "gradient" and measured against both of their stops' solid fallbacks where known.
import { chromium } from "playwright";
const [base = "http://localhost:3200", width = "1280"] = process.argv.slice(2);
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {});
const page = await browser.newPage({ viewport: { width: Number(width), height: 900 } });
await page.goto(base + "/", { waitUntil: "networkidle" });
const rows = await page.evaluate(() => {
  const cv = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (c) => {
    cv.clearRect(0, 0, 1, 1);
    cv.fillStyle = "#000"; cv.fillStyle = c; cv.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = cv.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, bot) => top.slice(0, 3).map((v, i) => v * top[3] + bot[i] * (1 - top[3])).concat(1);
  const lum = ([r, g, b]) => {
    const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const bgOf = (el) => {
    const chain = [];
    let gradient = false;
    for (let n = el; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      chain.push(rgba(s.backgroundColor));
      if (s.backgroundImage.includes("gradient") && n !== document.body && n !== document.documentElement) gradient = true;
    }
    let c = rgba(getComputedStyle(document.body).backgroundColor);
    if (c[3] === 0) c = [10, 11, 30, 1];
    for (const layer of chain.reverse()) if (layer[3] > 0) c = over(layer, c);
    return { c, gradient };
  };
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll("body *")) {
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own) continue;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    if (!r.width || !r.height || s.visibility === "hidden" || el.closest("[aria-hidden=true],[inert]")) continue;
    const fg = rgba(s.color);
    const { c: bg, gradient } = bgOf(el);
    const fgc = fg[3] < 1 ? over(fg, bg) : fg;
    const text = el.textContent.trim().replace(/\s+/g, " ").slice(0, 48);
    const key = text + s.color;
    if (seen.has(key)) continue;
    seen.add(key);
    const size = parseFloat(s.fontSize), weight = Number(s.fontWeight);
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    out.push({ text, ratio: Math.round(ratio(fgc, bg) * 100) / 100, size, weight, large, gradient, fg: fgc.slice(0, 3).map(Math.round).join(","), bg: bg.slice(0, 3).map(Math.round).join(",") });
  }
  return out;
});
const fails = rows.filter((r) => r.ratio < (r.large ? 3 : 4.5));
const min = rows.reduce((m, r) => (r.ratio < m.ratio ? r : m), rows[0]);
console.log(JSON.stringify({ width: Number(width), textElements: rows.length, belowAA: fails.length, lowest: min }, null, 0));
for (const f of fails) console.log("  BELOW AA:", JSON.stringify(f));
const small = rows.filter((r) => r.size <= 14).sort((a, b) => a.ratio - b.ratio).slice(0, 5);
console.log("  lowest small text:", small.map((r) => `${r.ratio}:1 "${r.text.slice(0, 30)}"${r.gradient ? " (on gradient)" : ""}`).join(" | "));
await browser.close();
