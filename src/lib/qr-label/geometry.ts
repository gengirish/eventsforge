/**
 * The measured layout of a labelled ticket QR.
 *
 * Every number here is in *modules* — the QR's own unit — and multiplied by an integer
 * scale at the end. That is deliberate: the symbol's legibility is a property of module
 * counts, not pixels, so a layout expressed in modules stays correct when the payload grows
 * from version 5 to version 6 and `N` changes underneath it.
 *
 * ── Three things this file encodes, all of them load-bearing ────────────────
 *
 * **`QUIET = 4`.** ISO/IEC 18004 requires four modules of light margin on every side. The
 * app's existing plain QR uses `margin: 1` and survives only because `bg-white p-3` on the
 * `<img>` supplies the rest optically. The moment a caption lives *inside* the image, that
 * external padding stops helping the bottom edge — the caption is the new neighbour of the
 * symbol, and it is ink.
 *
 * **First caption ink sits five modules below the last dark row**, not four. One full module
 * of slack past the mandatory quiet zone, so a hairline that lands a pixel early, or a
 * rasterizer that rounds outward, still cannot touch the margin.
 *
 * **`U` is an integer and `qrcode`'s `width:` option is never used.** Today's
 * `width: 528 / margin: 1 / N: 37` works out to 13.538 px per module, and `qrcode`'s
 * nearest-neighbour floor emits modules unevenly 13 or 14 px wide. An integer `U` produces
 * zero antialiased pixels inside the symbol; a fractional one produces a grid a cheap
 * scanner has to guess at. `tests/unit/qr-label.test.ts` asserts the pixel consequence
 * rather than the constant, because the constant is not what breaks.
 */

/** Bump when any number below moves. Part of the cache key at the call sites. */
export const LAYOUT_VERSION = "qr-label-2";

/** Light margin either side of the symbol, in modules. ISO/IEC 18004. Not negotiable. */
export const QUIET = 4;

/** Pixels per module. 12 → 540×684 for the wallet page, 8 → 360×456 for email. */
export type LabelScale = 8 | 12;

/**
 * Vertical positions below the symbol, in modules, measured from the top of the canvas.
 * `BASE` = `QUIET + N` = the first row after the symbol.
 */
const RULE_Y = 5; // BASE + 5 — a hairline, the first ink under the symbol
const TITLE_BASELINE = 7.6; // BASE + 7.6
const STAMP_BASELINE = 10.0; // BASE + 10.0
const IDENT_BASELINE = 12.1; // BASE + 12.1
const BRAND_BASELINE = 14.1; // BASE + 14.1 — the platform credit, one clear line below the data
const CANVAS_BOTTOM = 16; // BASE + 16 — descender room plus a matching outer margin

/**
 * Type sizes in modules. Ratios chosen so line 1 reads as a title and 2/3 as data.
 *
 * `BRAND_SIZE` is the smallest on the plate and drawn in grey, deliberately: the credit is the
 * only line here that is not about *this ticket*, and it must never compete with the code a
 * door operator retypes. It is still real ink at U=8 (9.2 px) rather than a hairline nobody can
 * read on the email attachment.
 */
const TITLE_SIZE = 2.1;
const STAMP_SIZE = 1.6;
const IDENT_SIZE = 1.5;
const BRAND_SIZE = 1.15;

/** Left/right inset for the rule and the caption, in modules. Aligns with the quiet zone. */
const INSET = 4;

export type CaptionLine = {
  /** Which face draws it — `svg.ts` maps this to a loaded font. */
  font: "title" | "mono";
  /** Baseline y, in px, from the top of the canvas. */
  baseline: number;
  /** Type size in px. */
  size: number;
};

export type LabelGeometry = {
  /** Modules per side of the symbol itself, excluding the quiet zone. */
  modules: number;
  /** Pixels per module. */
  unit: number;
  width: number;
  height: number;
  /** Offset of the symbol's first dark-capable module, in px. Equal on x and y. */
  symbolOffset: number;
  /** Bottom edge of the region that must stay pixel-exact: quiet zone + symbol. */
  symbolBandBottom: number;
  rule: { x: number; y: number; width: number; height: number };
  /** Widest a caption line may draw before it is truncated by measurement. */
  textMaxWidth: number;
  /** Left edge of every caption line. Lines are left-aligned, not centred. */
  textX: number;
  title: CaptionLine;
  stamp: CaptionLine;
  ident: CaptionLine;
  /** The platform credit. Constant text, so nothing about it varies per ticket. */
  brand: CaptionLine;
};

/**
 * @param modules symbol size `N` (37 for the real payload, but never assumed)
 */
export function layoutFor(modules: number, unit: LabelScale): LabelGeometry {
  if (!Number.isInteger(modules) || modules < 21) {
    throw new Error(`qr-label: implausible module count ${modules}`);
  }
  const base = QUIET + modules;
  const width = (modules + QUIET * 2) * unit;
  const height = (base + CANVAS_BOTTOM) * unit;

  return {
    modules,
    unit,
    width,
    height,
    symbolOffset: QUIET * unit,
    symbolBandBottom: base * unit,
    rule: {
      x: INSET * unit,
      y: (base + RULE_Y) * unit,
      width: width - INSET * 2 * unit,
      // A hairline that rounds to zero is a rule that vanishes at U=8.
      height: Math.max(1, unit / 12),
    },
    textMaxWidth: width - INSET * 2 * unit,
    textX: INSET * unit,
    title: { font: "title", baseline: (base + TITLE_BASELINE) * unit, size: TITLE_SIZE * unit },
    stamp: { font: "mono", baseline: (base + STAMP_BASELINE) * unit, size: STAMP_SIZE * unit },
    ident: { font: "mono", baseline: (base + IDENT_BASELINE) * unit, size: IDENT_SIZE * unit },
    brand: { font: "title", baseline: (base + BRAND_BASELINE) * unit, size: BRAND_SIZE * unit },
  };
}
