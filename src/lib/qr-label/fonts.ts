import * as fontkit from "fontkit";
import type { Font } from "fontkit";

import { MONO_FONT_BASE64, TITLE_FONT_BASE64 } from "./font-data";

/**
 * The two faces the caption is drawn with, parsed once per process.
 *
 * `font-data.ts` carries `import "server-only"`, so importing this module from a client
 * component is a build error rather than 73 KB of base64 in the browser bundle.
 *
 * ── Why a `Font`, and not a font *file* handed to a rasterizer ───────────────
 *
 * Nothing downstream ever sees a font. `svg.ts` asks these objects for glyph outlines and
 * advance widths and emits `<path>` elements only. That is the whole reason the renderer is
 * deterministic across Windows and Vercel: we rasterize with sharp, whose SVG backend is
 * librsvg, and an SVG containing `<text>` sends librsvg through pango/fontconfig — whose
 * family matching is *fuzzy*. An unresolvable family renders tofu instead of throwing, so a
 * try/catch fallback never fires and garbage captions reach production. With zero `<text>`
 * nodes that code path is never entered, and the lambda needs no font configuration at all.
 */
export type LabelFonts = {
  /**
   * Source Sans 3 SemiBold — line 1, the event title.
   *
   * **Not the heading face.** DESIGN.md §3 puts headings in Plus Jakarta Sans, which is not
   * vendored here: it would be a third subsetted face and ~35 KB of base64 for one line of
   * type. The caption is a *label on an object*, not a page heading, and the Body face reads
   * correctly as one at 25 px. Naming it here so the divergence is a recorded decision rather
   * than something a reader has to discover by comparing this file against the design tokens.
   */
  title: Font;
  /** JetBrains Mono Medium — lines 2 and 3. DESIGN.md §3: every number is mono. */
  mono: Font;
};

let cached: LabelFonts | null = null;

function parse(base64: string, which: string): Font {
  const font = fontkit.create(Buffer.from(base64, "base64"));
  // `create()` also accepts .ttc collections; ours are single faces, and a FontCollection
  // has no `layout`, which would fail much later and much less clearly.
  if (!("layout" in font) || typeof font.layout !== "function") {
    throw new Error(`qr-label: ${which} font parsed as a collection, not a face`);
  }
  return font;
}

/**
 * Synchronous and memoized. Parsing ~55 KB of TrueType is sub-millisecond; the cost worth
 * caring about is `import "fontkit"` itself (~330 ms cold), and that is paid at module
 * evaluation — i.e. when the route's module graph loads, before the handler runs — because
 * the import above is static rather than dynamic.
 *
 * Throws on a corrupt font. Callers in `index.ts` turn that into a `null` render and today's
 * plain QR, because an unlabelled QR scans and a missing one does not.
 */
export function loadLabelFonts(): LabelFonts {
  if (cached) return cached;
  cached = { title: parse(TITLE_FONT_BASE64, "title"), mono: parse(MONO_FONT_BASE64, "mono") };
  return cached;
}
