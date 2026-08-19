import type { Font } from "fontkit";
import QRCode from "qrcode";

import { layoutFor, type CaptionLine, type LabelGeometry, type LabelScale } from "./geometry";
import { loadLabelFonts, type LabelFonts } from "./fonts";

/**
 * The three *ticket* lines under the symbol.
 *
 * This is the *single definition of the caption*: the wallet page and the ticket email build
 * one of these and hand it to the same renderer, so the two surfaces cannot drift into
 * saying different things about the same ticket.
 *
 * A fourth line — the platform credit — is drawn under these and is deliberately **not** a
 * field here: it is constant ink, identical on every plate, and nothing a caller supplies may
 * change it. See `PLATFORM_CREDIT`.
 */
export type TicketLabel = {
  /** Line 1 — the event title. */
  title: string;
  /** Line 2 — e.g. `"SAT 05 SEPT · 09:30 IST"`, formatted in the *event's* IANA zone. */
  stamp: string;
  /** Line 3 — `"{attendee} · {tier} · {code}"`. */
  ident: string;
};

/* ─────────────────────────────── number formatting ─────────────────────────── */

/**
 * Three decimals is well below a device pixel at every scale we render, and it keeps the
 * path data compact. A non-finite number here would be written into the markup as the string
 * `NaN`, and librsvg — the rasterizer inside sharp, which is what `index.ts` renders with —
 * stops parsing a path at the first token it cannot read and draws whatever preceded it,
 * without erroring. A caption line that silently loses half its glyphs is indistinguishable
 * from a font problem, so this throws instead.
 */
function n(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`qr-label: non-finite coordinate ${value}`);
  return Number(value.toFixed(3)).toString();
}

/* ──────────────────────────────── the symbol ──────────────────────────────── */

/**
 * The whole symbol as one `<path>`, built by run-length-encoding horizontal dark runs.
 *
 * Deliberately **not** a regex over `QRCode.toString({ type: "svg" })`. That output is
 * stroke-based, carries half-pixel Y offsets to make the strokes land on module centres, and
 * its exact `d` format is an implementation detail of the library. Coupling the geometry of
 * a bearer credential to a string another package happens to emit is how a dependency bump
 * becomes a symbol that no longer decodes.
 *
 * Emitted in *module* coordinates. The caller wraps it in `scale(U)`, so the path is
 * identical at every scale and every coordinate in it is an integer.
 */
function symbolPath(modules: { size: number; data: Uint8Array }): string {
  const { size, data } = modules;
  const parts: string[] = [];

  for (let row = 0; row < size; row++) {
    let col = 0;
    while (col < size) {
      if (!data[row * size + col]) {
        col++;
        continue;
      }
      const start = col;
      while (col < size && data[row * size + col]) col++;
      parts.push(`M${start} ${row}h${col - start}v1h-${col - start}z`);
    }
  }

  return parts.join("");
}

/* ─────────────────────────────── text measuring ───────────────────────────── */

function advance(font: Font, text: string, sizePx: number): number {
  return font.layout(text).advanceWidth * (sizePx / font.unitsPerEm);
}

/**
 * The mark that says "this was cut", chosen by *coverage* rather than by assumption.
 *
 * `…` is in the generated subset today (`scripts/build-label-fonts.mjs` lists U+2026 in
 * `EXTRA`), and nothing but this function pins that relationship. Every other glyph on the
 * plate goes through the coverage filter; an ellipsis appended afterwards would be the one
 * piece of ink that could reach the PNG as `.notdef` without anything having checked it.
 * `...` is the fallback because it is Basic Latin, and if a face cannot draw a full stop the
 * caption has nothing left worth drawing.
 */
function truncationMark(font: Font): string {
  if (coversText(font, "…")) return "…";
  if (coversText(font, "...")) return "...";
  return "";
}

/**
 * Truncate by *measurement*, never by character count.
 *
 * A character budget is wrong in both directions with a proportional face — "WWWWWWWWWW"
 * and "iiiiiiiiii" are the same length and nothing like the same width — and an event title
 * that overflows the plate would run out over the edge of the image rather than being
 * clipped by a container, because there is no container.
 *
 * Trailing whitespace is dropped before the ellipsis, which is what stops `"Chamber …"`, and
 * so is a dangling separator — line 3 is built as `"{attendee} · {tier} · {code}"`, so cutting
 * mid-string otherwise yields `"Subramaniam ·…"`, which reads as a rendering fault rather
 * than an abbreviation.
 *
 * **A bare mark is not an abbreviation.** `lo` starts at zero and `clip(0)` is never itself
 * width-checked, so a line made entirely of separators (`"· · · "`), or one so narrow that not
 * even a single character plus the mark fits, would otherwise return `"…"` — which conveys
 * nothing and reads as a rendering fault. An empty string drops the line and keeps its slot,
 * which is what the rest of this module already does with text it cannot draw.
 *
 * Iteration is over code *points*: `text.slice()` splits surrogate pairs, and half an astral
 * character is a `.notdef` that then trips the coverage gate for a reason that has nothing to
 * do with the actual text.
 *
 * Not `textLength`/`lengthAdjust` — there is no `<text>` element for them to apply to, and
 * they produce condensed mush on real overflow anyway.
 */
export function fitToWidth(font: Font, text: string, sizePx: number, maxPx: number): string {
  if (advance(font, text, sizePx) <= maxPx) return text;

  const ch = [...text];
  const mark = truncationMark(font);
  // Trimming can only make a candidate narrower, so the binary search's invariant holds.
  const body = (upTo: number) => ch.slice(0, upTo).join("").replace(/[\s·•\-–—]+$/u, "");
  const clip = (upTo: number) => `${body(upTo)}${mark}`;

  let lo = 0;
  let hi = ch.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (advance(font, clip(mid), sizePx) <= maxPx) lo = mid;
    else hi = mid - 1;
  }

  const kept = body(lo);
  return kept.length === 0 ? "" : `${kept}${mark}`;
}

/**
 * True when the face can draw every glyph the string needs.
 *
 * Counts `.notdef` (glyph id 0) in the laid-out run rather than asking
 * `hasGlyphForCodePoint`. The two disagree in the case that matters: a `cmap` entry can map
 * a codepoint to a glyph that is itself `.notdef`, and shaping can also *produce* `.notdef`
 * for a sequence whose individual characters all mapped. What reaches the PNG is the run.
 */
export function coversText(font: Font, text: string): boolean {
  if (text.length === 0) return true;
  return font.layout(text).glyphs.every((g) => g.id !== 0);
}

/**
 * Per-code-point coverage, memoized per face.
 *
 * The filter below asks this once per character of every caption line on every render, and the
 * answer for a given face and code point can never change — the faces are frozen base64 in
 * `font-data.ts`. A `WeakMap` so a replaced face is collectable rather than pinned.
 */
const coverageMemo = new WeakMap<Font, Map<string, boolean>>();

function coversCodePoint(font: Font, cp: string): boolean {
  let memo = coverageMemo.get(font);
  if (!memo) {
    memo = new Map();
    coverageMemo.set(font, memo);
  }
  const hit = memo.get(cp);
  if (hit !== undefined) return hit;
  const ok = coversText(font, cp);
  memo.set(cp, ok);
  return ok;
}

/**
 * `text` reduced to the characters this face can actually draw, in their original order.
 *
 * ── Why this is per character and not per line ──────────────────────────────
 *
 * It used to be per line: a line the face could not draw in full was dropped in full, with one
 * fallback rung on line 3. That premise was that "tier names and ticket codes are ASCII by
 * construction", and it is false — `TicketType.name` is `z.string().trim().min(1).max(120)`
 * with no charset restriction and `Event.title` is the same shape. Measured consequences on
 * ordinary Indian input: `"Asha Menon · ₹500 Tier · MF7K2Q-01"` lost the *whole line
 * including the ticket code*, and an event titled `"Fest 🎉 2026"` rendered no title at all.
 * Losing the code is the expensive half — it is what `POST /api/tickets/[id]/checkin` manual
 * entry needs when a camera will not focus (PRODUCTION-HARDENING §1.7).
 *
 * ── The three steps, in order, and why each ─────────────────────────────────
 *
 * **NFC first.** `"Zoë"` decomposed has no precomposed glyph and its combining diaeresis
 * is not in the subset; `"Zoë"` composed is a single covered glyph. Normalising recovers a
 * whole class of names that arrive decomposed from an iOS keyboard or a copy-paste, and costs
 * nothing on text that is already composed.
 *
 * **Then drop what the face cannot draw**, and collapse the whitespace runs that leaves. Without
 * the collapse, `"Fest 🎉 2026"` becomes `"Fest  2026"` — a double space that reads as a typo.
 *
 * **Then re-assert on the joined result.** Shaping can produce `.notdef` for a *sequence* whose
 * characters individually mapped, which is precisely what `coversText` exists to catch, so the
 * filter's own output is checked rather than trusted. Nothing is ever transliterated: guessing
 * a romanisation of somebody's name is worse than omitting it.
 *
 * An empty result means the line is **dropped and its slot kept** — the canvas height is a
 * function of the geometry, not the content, so every ticket for an event is the same size and
 * the email `<img>` dimensions stay right.
 */
export function coverableSubset(font: Font, text: string): string {
  // Whitespace is normalised before the filter as well as after it, so a tab or a newline in a
  // pasted event title becomes a space rather than depending on whether the face maps it.
  const source = text.normalize("NFC").replace(/\s+/gu, " ");

  let kept = "";
  for (const ch of source) if (coversCodePoint(font, ch)) kept += ch;

  const collapsed = kept.replace(/ {2,}/g, " ").trim();
  return coversText(font, collapsed) ? collapsed : "";
}

/**
 * The `TicketLabel.ident` separator: space, U+00B7, space.
 *
 * A contract, not a styling choice — see CLAUDE.md. Both callers build line 3 with exactly this
 * string, and the filter below splits on exactly this string.
 */
const IDENT_SEPARATOR = " · ";

/* ────────────────────────────── the platform credit ───────────────────────── */

/**
 * Line 4: who made the thing you are holding.
 *
 * **Baked into the pixels, like everything else on this plate, and for the same reason.** The
 * product tells people to screenshot the QR and keep it, so the image spends most of its life
 * away from the page and the email that carried it. Branding placed *beside* the image — a
 * caption on `/t/[token]`, a footer in the mail — is exactly the ink that does not survive that
 * trip, which is the argument `src/lib/qr-label/` already makes about the attendee's own name.
 *
 * Three properties, each chosen against something specific:
 *
 * **It is not a `TicketLabel` field.** An organizer-supplied string in this slot would be a
 * free-text line rendered onto a credential, and the plate has no room for the question of who
 * is allowed to write there. It is a module constant; callers cannot reach it.
 *
 * **It is the smallest type on the plate and it is grey.** DESIGN.md §7.1 gives the QR plate to
 * the scanner rather than to the brand, and the rule survives here: this line must never take
 * attention from `Ticket.code`, which is what a door operator retypes when a camera will not
 * focus. Grey ink at 1.15 modules is legible and subordinate.
 *
 * **It still goes through the coverage gate.** ASCII in a Latin-1 subset cannot fail today, but
 * the check costs nothing and the alternative is our own name being the one string on the plate
 * that could reach a PNG as `.notdef` — the exact failure `truncationMark()` exists to prevent
 * for the ellipsis.
 */
export const PLATFORM_CREDIT = "Powered by IntelliForge";

/**
 * The credit's ink. Grey, not black: subordinate to every line above it.
 *
 * Light enough to read as a footer, dark enough to survive the 16-colour palette quantization
 * in `index.ts` — a lighter value gets collapsed toward the white plate and the line disappears
 * on the email attachment, where it is drawn at 9.2 px.
 */
const BRAND_INK = "#7a7a7a";

/**
 * Line 3, filtered **per segment** rather than per line.
 *
 * `"{attendee} · {tier} · {code}"` is three independent facts, and one of them being
 * undrawable says nothing about the other two. So each segment is filtered on its own, empty
 * ones are dropped, and what survives is rejoined:
 *
 *     "अमित · कुमार · General · MF7K2Q-01"   →  "General · MF7K2Q-01"
 *     "Asha Menon · ₹500 Tier · MF7K2Q-01"   →  "Asha Menon · 500 Tier · MF7K2Q-01"
 *
 * This replaces a `withoutLeadingSegment()` rung that split on the *first* separator only, so a
 * name containing the separator left non-Latin residue behind and the fallback failed too —
 * the first row above dropped the entire line, ticket code included.
 *
 * The second row is not a typo: `₹` is in the generated subset, but **JetBrains Mono has no
 * U+20B9 upstream**, and lines 2 and 3 are mono (DESIGN.md §3). So a rupee sign survives on the
 * title line and is filtered out of this one. Closing that needs a mono face that carries the
 * glyph, or per-glyph fallback across the two faces — not a wider subset.
 *
 * `Ticket.code` is `${order.reference}-NN`, generated server-side from a fixed alphabet, so the
 * segment that matters at a door survives every input the other two can carry.
 */
function coverableIdent(font: Font, text: string): string {
  const segments = text
    .split(IDENT_SEPARATOR)
    .map((segment) => coverableSubset(font, segment))
    .filter((segment) => segment.length > 0);

  // The separator is ink too. It is Latin-1 and in the subset, but the join must not be the one
  // place that assumes so.
  const joiner = coversCodePoint(font, "·") ? IDENT_SEPARATOR : " ";

  // Re-assert across the joins, for the same reason `coverableSubset` re-asserts across the
  // filter. Dropping from the *left* on failure keeps the ticket code, which is the one segment
  // a door operator retypes.
  const kept = [...segments];
  while (kept.length > 0) {
    const joined = kept.join(joiner);
    if (coversText(font, joined)) return joined;
    kept.shift();
  }
  return "";
}

/* ──────────────────────────────── glyph outlines ───────────────────────────── */

/**
 * One caption line as a `<g>` of per-glyph `<path>` elements.
 *
 * `scale(s, -s)` flips font units (Y-up, origin on the baseline) into SVG's Y-down space, so
 * glyph outlines go in untouched and no per-glyph Y arithmetic exists to get wrong.
 *
 * No `shape-rendering` here on purpose — see `composeTicketQrSvg`.
 */
function textGroup(font: Font, text: string, line: CaptionLine, x: number): string {
  if (text.length === 0) return "";

  const run = font.layout(text);
  const scale = line.size / font.unitsPerEm;

  let pen = 0;
  const paths: string[] = [];
  run.glyphs.forEach((glyph, i) => {
    const position = run.positions[i];
    const d = glyph.path.toSVG();
    // Spaces have no outline. Emitting `<path d="">` is legal and pointless.
    if (d) {
      const dx = pen + (position?.xOffset ?? 0);
      const dy = position?.yOffset ?? 0;
      paths.push(`<path transform="translate(${n(dx)} ${n(dy)})" d="${d}"/>`);
    }
    pen += position?.xAdvance ?? glyph.advanceWidth;
  });

  if (paths.length === 0) return "";
  return (
    `<g transform="translate(${n(x)} ${n(line.baseline)}) scale(${n(scale)} ${n(-scale)})">` +
    `${paths.join("")}</g>`
  );
}

/* ─────────────────────────────────── compose ───────────────────────────────── */

export type ComposedSvg = { svg: string; width: number; height: number };

/**
 * The labelled QR as an SVG string containing **only** `<rect>` and `<path>` elements.
 *
 * Takes the already-signed *payload*, not a ticket id: signing lives in `src/lib/tickets.ts`
 * and this module must never see `TICKET_SIGNING_SECRET`. It renders whatever bytes it is
 * given.
 *
 * ── Two properties of the markup that are load-bearing ──────────────────────
 *
 * **No `<text>` node, anywhere.** See `fonts.ts` for why. A consequence worth naming: no
 * user-supplied string is ever interpolated into the markup — titles and attendee names
 * become path coordinates long before a serializer sees them — so SVG/XML injection through
 * an event title is structurally impossible rather than escaped-and-hoped.
 *
 * **`shape-rendering="crispEdges"` on the symbol group only.** It disables antialiasing,
 * which is exactly right for a grid of axis-aligned squares on an integer pixel scale and
 * exactly wrong for 18 px type — on the root element it makes the caption unreadable.
 */
export function composeTicketQrSvg(
  payload: string,
  label: TicketLabel,
  scale: LabelScale,
  fonts: LabelFonts = loadLabelFonts()
): ComposedSvg {
  // No `width:` option, ever: it makes `qrcode` scale by nearest-neighbour to a pixel target
  // and emit modules unevenly 13 or 14 px wide. We rasterize from an integer module grid.
  const qr = QRCode.create(payload, { errorCorrectionLevel: "M" });
  const geometry = layoutFor(qr.modules.size, scale);
  const { width, height, unit } = geometry;

  const lines = captionLines(label, geometry, fonts);
  const brand = brandLine(geometry, fonts);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}">` +
    // Pure white plate. Not the brand surface: maximum luminance separation is the only
    // thing a cheap camera in bad light cares about, and this asset's job is to be read by
    // a machine. DESIGN.md §1 already names the QR as where brand yields to the scanner.
    `<rect width="${width}" height="${height}" fill="#ffffff"/>` +
    `<g transform="translate(${geometry.symbolOffset} ${geometry.symbolOffset}) scale(${unit})" ` +
    `fill="#000000" shape-rendering="crispEdges">` +
    `<path d="${symbolPath(qr.modules)}"/>` +
    `</g>` +
    `<rect x="${n(geometry.rule.x)}" y="${n(geometry.rule.y)}" width="${n(geometry.rule.width)}" ` +
    `height="${n(geometry.rule.height)}" fill="#c9c9c9"/>` +
    `<g fill="#000000">${lines}</g>` +
    // Its own group, and the only *type* on the plate that is not black: the credit is a
    // different class of statement from the three lines above it, and the fill says so
    // without needing a second rule or a box.
    `<g fill="${BRAND_INK}">${brand}</g>` +
    `</svg>`;

  return { svg, width, height };
}

/**
 * The credit, measured and fitted like any other line.
 *
 * `fitToWidth` rather than a trusted constant: the canvas is `(N + 8)` modules wide and `N` is
 * whatever the payload encodes to, so a short payload at the email scale gives a narrower plate
 * than the one this string was eyeballed against. It fits at every version we render today; the
 * fit call is what keeps that true rather than assumed.
 */
function brandLine(geometry: LabelGeometry, fonts: LabelFonts): string {
  const text = coverableSubset(fonts.title, PLATFORM_CREDIT);
  return textGroup(
    fonts.title,
    fitToWidth(fonts.title, text, geometry.brand.size, geometry.textMaxWidth),
    geometry.brand,
    geometry.textX
  );
}

function captionLines(label: TicketLabel, geometry: LabelGeometry, fonts: LabelFonts): string {
  const { textMaxWidth: max, textX: x } = geometry;

  const title = coverableSubset(fonts.title, label.title);
  const stamp = coverableSubset(fonts.mono, label.stamp);
  // Line 3 alone is segmented, because it alone is built from three independent facts.
  const ident = coverableIdent(fonts.mono, label.ident);

  return [
    textGroup(fonts.title, fitToWidth(fonts.title, title, geometry.title.size, max), geometry.title, x),
    textGroup(fonts.mono, fitToWidth(fonts.mono, stamp, geometry.stamp.size, max), geometry.stamp, x),
    textGroup(fonts.mono, fitToWidth(fonts.mono, ident, geometry.ident.size, max), geometry.ident, x),
  ].join("");
}
