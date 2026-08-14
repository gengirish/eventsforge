#!/usr/bin/env node
/**
 * Subset the two label fonts and emit them as base64 constants in
 * `src/lib/qr-label/font-data.ts`.
 *
 * ── Why the fonts are compiled into a .ts module ─────────────────────────────
 *
 * `src/lib/qr-label` bakes a caption into the ticket PNG, and it renders *paths* — every
 * glyph is converted to outlines by fontkit before the SVG is handed to sharp. That means
 * the font bytes have to be readable from a Vercel lambda, from a cron route, from the
 * Razorpay webhook, and from vitest, identically.
 *
 * `fs.readFileSync` plus `outputFileTracingIncludes` would work, but the keys are per-route
 * and the email path is reachable from at least three of them; a forgotten key is a
 * prod-only ENOENT that the renderer's own null-fallback swallows into a silently
 * unlabelled QR. `new URL('./x.ttf', import.meta.url)` is worse — it can resolve to a
 * `/_next/static/…` URL rather than a filesystem path, i.e. it works locally and 404s in
 * production. Base64 in a module has no `fs`, no `cwd`, no tracing, no bundler conditions.
 * Same philosophy as `sync-zxing-wasm.mjs`: make the mismatch structurally impossible
 * rather than hope a tracer catches it.
 *
 * ── Why it is not a build step ───────────────────────────────────────────────
 *
 * Unlike `sync-zxing-wasm.mjs` this is NOT wired into `postinstall` or `build`. Its output
 * is committed. The inputs (`assets/fonts/*.ttf`) change roughly never, and running a
 * wasm subsetter on every install to reproduce a byte-identical file buys nothing.
 * Run it by hand when a font is replaced:
 *
 *     node scripts/build-label-fonts.mjs
 *
 * ── Why it verifies itself ───────────────────────────────────────────────────
 *
 * A subsetter that silently drops `cmap` produces a font that still *parses* and lays every
 * string out as `.notdef` — a ticket covered in tofu. That is not hypothetical: fontkit's
 * own `createSubset()` does exactly this (it targets PDF embedding), which is why this
 * script uses `subset-font` (harfbuzz-wasm) instead. So the script re-parses its own base64
 * output, asserts glyph coverage across the whole target range, lays out a real caption, and
 * exits non-zero on any failure. A silent regression here reaches production as garbage
 * pixels on a bearer credential.
 */

import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const subsetFont = require("subset-font");
const fontkit = require("fontkit");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "src", "lib", "qr-label", "font-data.ts");

/* ────────────────────────────── target charset ────────────────────────────── */

/**
 * Basic Latin, Latin-1 Supplement, Latin Extended-A, plus the punctuation the caption
 * builder itself emits (`·` separators, `…` from the measured truncation) and the curly
 * quotes and dashes that arrive in real event titles.
 *
 * **U+20B9 RUPEE SIGN is not optional.** Every price in this product is INR, `TicketType.name`
 * is a free string with no charset restriction, and `"₹499 Early Bird"` is an ordinary tier
 * name rather than an exotic one. The render-time filter in `svg.ts` drops a code point the
 * face cannot draw, so a rupee sign absent from the subset silently becomes `"499 Early Bird"`
 * — a price with no currency, on a ticket. U+2122 and U+2192 are here because they are free:
 * both upstream faces already carry them, and both turn up in real event titles.
 *
 * Note the asymmetry the verifier reports on every run: **JetBrains Mono has no ₹ upstream**,
 * so it survives on the title line (Source Sans 3) and is still filtered out of lines 2 and 3.
 * That is an upstream gap, not a subsetting one; fixing it needs a mono face that carries the
 * glyph, or per-glyph fallback across the two faces.
 *
 * Deliberately no Devanagari/Tamil/CJK: those are handled at *render* time by the coverage
 * gate in `svg.ts`, which drops the characters it cannot draw rather than drawing tofu.
 * Widening the subset is not the fix for them — a second font is (see the plan's "Broader
 * Indic support" note).
 */
const RANGES = [
  [0x0020, 0x007e],
  [0x00a0, 0x00ff],
  [0x0100, 0x017f],
];
const EXTRA = [
  0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2026,
  0x2122, // ™ — trademark, in real event titles
  0x2192, // → — "A → B" billings
  0x20b9, // ₹ — see above; absent from JetBrains Mono upstream
];

const TARGET_CODEPOINTS = (() => {
  const cps = [];
  for (const [lo, hi] of RANGES) for (let c = lo; c <= hi; c++) cps.push(c);
  cps.push(...EXTRA);
  return cps;
})();

const TARGET_TEXT = TARGET_CODEPOINTS.map((c) => String.fromCodePoint(c)).join("");

/* ─────────────────────────────── the two fonts ────────────────────────────── */

/**
 * Two families because DESIGN.md §3 puts *every number* in JetBrains Mono: the title is
 * read, the date / tier / ticket code are scanned by a human comparing them against a
 * screen. Weights are the design tokens' own — Source Sans 3 SemiBold (600), JetBrains Mono
 * Medium (500). The *families* are not a full match: §3 assigns headings to Plus Jakarta
 * Sans, and line 1 uses the Body face instead. See `LabelFonts` in `src/lib/qr-label/fonts.ts`
 * for why a caption is not a heading.
 *
 * Google Fonts ships both only as `wght` variable fonts, so they are *instanced* to a fixed
 * weight during subsetting rather than shipped variable and left to a default instance —
 * fontkit would render the 400 default and nobody would notice until the ticket looked thin.
 */
const FONTS = [
  {
    constName: "TITLE_FONT_BASE64",
    label: "Source Sans 3 SemiBold",
    file: "SourceSans3-VariableFont_wght.ttf",
    weight: 600,
    license: "assets/fonts/OFL-SourceSans3.txt",
  },
  {
    constName: "MONO_FONT_BASE64",
    label: "JetBrains Mono Medium",
    file: "JetBrainsMono-VariableFont_wght.ttf",
    weight: 500,
    license: "assets/fonts/OFL-JetBrainsMono.txt",
  },
];

/**
 * Dropped after subsetting.
 *
 * `fpgm` / `prep` / `cvt ` / `gasp` are TrueType hinting: instructions for a grid-fitting
 * rasterizer. We emit Bézier outlines into an SVG and let sharp's librsvg scan-convert them, so
 * none of it is ever executed. (harfbuzz already emits zero glyph-level instruction bytes
 * for these two faces — the script asserts that below rather than assuming it.)
 *
 * `GSUB` goes for a sharper reason than size: JetBrains Mono's programming ligatures live
 * there, and fontkit applies `liga`/`calt` by default. A ticket code is not source code —
 * `->` inside a reference must stay two glyphs. Removing the table is a stronger guarantee
 * than hoping the right feature flags are passed at every call site. `GPOS`/`GDEF` stay:
 * that is kerning, which the title wants.
 *
 * `STAT` and `BASE` describe style axes and baseline metrics for a variable/multi-script
 * font that no longer exists after instancing.
 */
const DROP_TABLES = new Set(["fpgm", "prep", "cvt ", "gasp", "GSUB", "STAT", "BASE", "DSIG"]);

/* ──────────────────────────── sfnt table surgery ──────────────────────────── */

function readTableDirectory(buf) {
  const numTables = buf.readUInt16BE(4);
  const tables = [];
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    tables.push({
      tag: buf.toString("latin1", rec, rec + 4),
      offset: buf.readUInt32BE(rec + 8),
      length: buf.readUInt32BE(rec + 12),
    });
  }
  return tables;
}

function checksum(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i += 4) sum = (sum + buf.readUInt32BE(i)) >>> 0;
  return sum >>> 0;
}

/** Rebuild an sfnt without `DROP_TABLES`, recomputing every checksum the spec requires. */
function stripTables(buf) {
  const kept = readTableDirectory(buf)
    .filter((t) => !DROP_TABLES.has(t.tag))
    // The spec requires table *records* in ascending tag order.
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
    .map((t) => {
      const data = Buffer.from(buf.subarray(t.offset, t.offset + t.length));
      const padded = Buffer.alloc(Math.ceil(t.length / 4) * 4);
      data.copy(padded);
      return { tag: t.tag, length: t.length, padded };
    });

  // `checkSumAdjustment` is computed over a font whose own field reads zero.
  const head = kept.find((t) => t.tag === "head");
  if (!head) throw new Error("subset font has no head table");
  head.padded.writeUInt32BE(0, 8);

  const numTables = kept.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = 2 ** entrySelector * 16;

  const out = Buffer.alloc(12 + numTables * 16 + kept.reduce((n, t) => n + t.padded.length, 0));
  out.writeUInt32BE(buf.readUInt32BE(0), 0);
  out.writeUInt16BE(numTables, 4);
  out.writeUInt16BE(searchRange, 6);
  out.writeUInt16BE(entrySelector, 8);
  out.writeUInt16BE(numTables * 16 - searchRange, 10);

  let cursor = 12 + numTables * 16;
  kept.forEach((t, i) => {
    const rec = 12 + i * 16;
    out.write(t.tag, rec, 4, "latin1");
    out.writeUInt32BE(checksum(t.padded), rec + 4);
    out.writeUInt32BE(cursor, rec + 8);
    out.writeUInt32BE(t.length, rec + 12);
    t.padded.copy(out, cursor);
    cursor += t.padded.length;
  });

  const headRecord = kept.findIndex((t) => t.tag === "head");
  const headOffset = out.readUInt32BE(12 + headRecord * 16 + 8);
  out.writeUInt32BE((0xb1b0afba - checksum(out)) >>> 0, headOffset + 8);

  return out;
}

/** Total bytes of TrueType instructions across all simple glyphs. Must be zero. */
function instructionBytes(buf) {
  const tables = readTableDirectory(buf);
  const at = (tag) => tables.find((t) => t.tag === tag);
  const head = at("head");
  const longLoca = buf.readInt16BE(head.offset + 50) === 1;
  const numGlyphs = buf.readUInt16BE(at("maxp").offset + 4);
  const loca = at("loca");
  const glyf = at("glyf");
  const locaAt = (i) =>
    longLoca ? buf.readUInt32BE(loca.offset + i * 4) : buf.readUInt16BE(loca.offset + i * 2) * 2;

  let total = 0;
  for (let g = 0; g < numGlyphs; g++) {
    const start = locaAt(g);
    if (locaAt(g + 1) <= start) continue;
    const base = glyf.offset + start;
    const contours = buf.readInt16BE(base);
    if (contours < 0) continue; // composite glyphs store instructions differently; none here
    total += buf.readUInt16BE(base + 10 + contours * 2);
  }
  return total;
}

/* ──────────────────────────────── verification ─────────────────────────────── */

function fail(message) {
  console.error(`\n  FAIL  ${message}\n`);
  process.exit(1);
}

/**
 * Re-parse the *emitted base64* — not the in-memory buffer — and prove the thing can
 * actually draw a caption. Every assertion here corresponds to a way a subsetter upgrade
 * could ship a font that parses and renders nothing.
 */
function verify(base64, spec, originalFont) {
  const font = fontkit.create(Buffer.from(base64, "base64"));

  if (!font.unitsPerEm) fail(`${spec.label}: no unitsPerEm — head table is gone`);
  if (typeof font.hasGlyphForCodePoint !== "function") {
    fail(`${spec.label}: no cmap — the subsetter dropped character mapping`);
  }

  // Coverage is asserted against what the *original* face actually contains. A codepoint
  // the upstream font never had is an upstream gap (the render-time coverage gate handles
  // it); a codepoint the original had and the subset lost is a subsetter bug.
  const lost = [];
  const absentUpstream = [];
  for (const cp of TARGET_CODEPOINTS) {
    const inOriginal = originalFont.hasGlyphForCodePoint(cp);
    const inSubset = font.hasGlyphForCodePoint(cp);
    if (inOriginal && !inSubset) lost.push(cp);
    if (!inOriginal) absentUpstream.push(cp);
  }
  if (lost.length > 0) {
    fail(
      `${spec.label}: subsetting lost ${lost.length} codepoint(s) the original had: ` +
        lost
          .slice(0, 12)
          .map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`)
          .join(" ")
    );
  }

  // A cmap hit is not the same as a glyph: `.notdef` (id 0) is what tofu looks like on the
  // way out. Lay out a caption of the shape the renderer actually produces.
  const smoke = "Monsoon Fest 2026 · SAT 05 SEP · 09:30 IST · MF7K2Q-01 · Ünïcode … — ‘q’";
  const run = font.layout(smoke);
  const notdef = run.glyphs.filter((g) => g.id === 0).length;
  if (notdef > 0) fail(`${spec.label}: layout() produced ${notdef} .notdef glyph(s)`);
  if (!(run.advanceWidth > 0)) fail(`${spec.label}: layout() advanceWidth is zero`);
  if (!run.glyphs[0]?.path?.commands?.length) {
    fail(`${spec.label}: first glyph has no outline — glyf/loca are broken`);
  }

  // Ligatures must not fire: a ticket code is not source code.
  const ligatureProbe = font.layout("->=!=--...");
  if (ligatureProbe.glyphs.length !== 10) {
    fail(
      `${spec.label}: "->=!=--..." laid out as ${ligatureProbe.glyphs.length} glyphs, not 10 — ` +
        `a substitution table survived and is rewriting ticket codes`
    );
  }

  const instructions = instructionBytes(Buffer.from(base64, "base64"));
  if (instructions !== 0) fail(`${spec.label}: ${instructions} bytes of hinting survived`);

  return { font, notdef, absentUpstream };
}

/* ──────────────────────────────────── main ────────────────────────────────── */

const emitted = [];

for (const spec of FONTS) {
  const source = readFileSync(join(root, "assets", "fonts", spec.file));
  const original = fontkit.create(source);

  const subset = await subsetFont(source, TARGET_TEXT, {
    targetFormat: "sfnt",
    // Pin `wght`. Shipping the variable font and hoping the default instance is right is
    // how a SemiBold title silently renders at Regular.
    variationAxes: { wght: spec.weight },
    // Without this, harfbuzz keeps every glyph reachable through GSUB — for JetBrains Mono
    // that is the whole ligature set, and it more than doubles the file.
    noLayoutClosure: true,
  });

  const stripped = stripTables(subset);
  const base64 = stripped.toString("base64");
  const { absentUpstream } = verify(base64, spec, original);

  console.log(
    `${spec.label.padEnd(24)} ${source.length.toLocaleString().padStart(9)} B source` +
      ` → ${subset.length.toLocaleString().padStart(7)} B subset` +
      ` → ${stripped.length.toLocaleString().padStart(7)} B stripped` +
      ` → ${base64.length.toLocaleString().padStart(7)} B base64`
  );
  if (absentUpstream.length > 0) {
    console.log(
      `  note: ${absentUpstream.length} target codepoint(s) absent from the upstream face ` +
        `(${absentUpstream
          .map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`)
          .join(" ")}) — the render-time coverage gate handles these.`
    );
  }

  emitted.push({ spec, base64 });
}

const totalBase64 = emitted.reduce((n, e) => n + e.base64.length, 0);

const header = `// GENERATED BY scripts/build-label-fonts.mjs — DO NOT EDIT BY HAND.
//
// Two subsetted, weight-instanced, hinting-stripped TrueType faces, base64-encoded so the
// ticket-label renderer can read them with no filesystem, no bundler tracing and no CDN.
// See the script for why this is a committed .ts module rather than an asset read at runtime.
//
// Sources and licences live in assets/fonts/ (SIL Open Font License 1.1):
${emitted.map((e) => `//   ${e.spec.label.padEnd(24)} assets/fonts/${e.spec.file} @ wght ${e.spec.weight} — ${e.spec.license}`).join("\n")}
//
// Regenerate with:  node scripts/build-label-fonts.mjs

// Without this, one stray client-side import of anything in qr-label/ drags ~${Math.round(totalBase64 / 1024)} KB of
// base64 into the browser bundle. The renderer is server-only by nature — it needs sharp.
import "server-only";
`;

const body = emitted
  .map(
    (e) =>
      `\n/** ${e.spec.label} — subset, wght ${e.spec.weight}, ${e.base64.length.toLocaleString()} base64 chars. */\n` +
      `export const ${e.spec.constName} =\n  "${e.base64}";\n`
  )
  .join("");

writeFileSync(OUT, `${header}${body}`, "utf8");

console.log(`\n${totalBase64.toLocaleString()} B of base64 → src/lib/qr-label/font-data.ts`);
