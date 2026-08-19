/**
 * The labelled ticket QR.
 *
 * Four assertions, in priority order. The first guards the whole feature; the third is the
 * one that actually earns its keep.
 *
 * **A decode pass is not the quiet-zone check.** zxing-cpp is far more forgiving than iOS
 * VisionKit or a cheap Android scanner app — in prototyping *every* broken variant decoded,
 * including quiet zone 1 and caption ink one module below the symbol. So the geometry is
 * asserted at the pixel level instead: greyscale the symbol band and require zero
 * intermediate values. That fails the instant someone sets a fractional `U`, reintroduces
 * `qrcode`'s `width:` option, or lets a glyph bounding box creep into the quiet zone.
 *
 * This is the same lesson `scanner.spec.ts` records: the truncated-HMAC bug refused every
 * genuine ticket at a real door while its unit test stayed green on a same-string fixture.
 *
 * No DB and no network — `zxing_reader.wasm` is read off disk out of `node_modules`, because
 * the package's default `locateFile` points at jsDelivr and aborts in Node.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import QRCode from "qrcode";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { prepareZXingModule, readBarcodes } from "zxing-wasm/reader";

import { formatStampLine } from "@/components/format";
import {
  QUIET,
  composeTicketQrSvg,
  coverableSubset,
  coversText,
  fitToWidth,
  layoutFor,
  loadLabelFonts,
  renderLabelledQrDataUri,
  renderLabelledQrPng,
  PLATFORM_CREDIT,
  type TicketLabel,
} from "@/lib/qr-label";

/** Shaped exactly like a real payload: `v1.` + a 25-char cuid + `.` + a 43-char digest. */
const PAYLOAD = "v1.cm7x9k2p0000abcd1efgh234.9f8Xq2LmN4pR7sTvW0yZbC3dE6gH1jK5nP8rS2uV4xY";

/** 37 for the payload above. Never hard-coded — the caption must follow the symbol. */
const MODULES = QRCode.create(PAYLOAD, { errorCorrectionLevel: "M" }).modules.size;

/**
 * Line 2 is **produced by the formatter, never transcribed.** This fixture used to read
 * `"SAT 05 SEP · 09:30 IST"` as a literal, which is how `zoneLabel()` shipped emitting
 * `GMT+5:30` against six documented `IST`s without a single test noticing — and, more
 * quietly, how three doc comments came to say `SEP` for a month `formatDayBlock` renders as
 * `SEPT`. `format.test.ts` asserts the formatter's own output; this file renders whatever it
 * really returns. See `renderLabelledQrPng` callers: both build the stamp this exact way.
 */
const STAMP_ISO = "2026-09-05T04:00:00.000Z";
const STAMP = formatStampLine(STAMP_ISO, "Asia/Kolkata");

/** The one segment of line 3 a door operator retypes into manual check-in. */
const CODE = "MF7K2Q-01";

function label(overrides: Partial<TicketLabel> = {}): TicketLabel {
  return {
    title: "Monsoon Fest 2026",
    stamp: STAMP,
    ident: `Asha Menon · General · ${CODE}`,
    ...overrides,
  };
}

const GEOMETRY = layoutFor(MODULES, 12);

/**
 * The glyph outlines actually drawn on one caption line, or `null` when the line was dropped.
 *
 * Keyed on the baseline `layoutFor` computes, so it reads the same line the geometry defines
 * rather than a positional guess. Each entry is one glyph's path data — comparing these
 * compares *ink*, which is the only thing that survives to the PNG. The symbol group does not
 * match: it carries a one-argument `scale()` and no Y flip.
 */
function captionGlyphs(svg: string, baseline: number): string[] | null {
  const groups = svg.matchAll(
    /<g transform="translate\((-?[\d.]+) (-?[\d.]+)\) scale\((-?[\d.]+) (-?[\d.]+)\)">(.*?)<\/g>/g
  );
  for (const group of groups) {
    if (Number(group[2]) !== baseline) continue;
    return [...group[5].matchAll(/<path [^>]*d="([^"]*)"/g)].map((m) => m[1]);
  }
  return null;
}

/** The ink on line 3 for a caption built from `ident`. */
function identInk(ident: string): string[] | null {
  return captionGlyphs(composeTicketQrSvg(PAYLOAD, label({ ident }), 12).svg, GEOMETRY.ident.baseline);
}

/** The ink on line 1 for a caption built from `title`. */
function titleInk(title: string): string[] | null {
  return captionGlyphs(composeTicketQrSvg(PAYLOAD, label({ title }), 12).svg, GEOMETRY.title.baseline);
}

async function decode(png: Buffer): Promise<string[]> {
  const results = await readBarcodes(new Uint8Array(png), {
    formats: ["QRCode"],
    tryHarder: true,
  });
  return results.map((r) => r.text);
}

/**
 * Locate the zxing reader binary by walking up for the real `node_modules`.
 *
 * It was a bare relative path resolved against `process.cwd()`, which is right only when the
 * install sits in the directory the suite is run from. From a `git worktree` there is no local
 * `node_modules` — Node resolves upward to the parent checkout's — so the read threw ENOENT
 * inside `beforeAll` and took the *whole file* down as a failed suite, reporting zero of its
 * 32 assertions rather than skipping. Mirrors `resolveServerOnlyStub()` in `vitest.config.ts`,
 * which had the same defect for the same reason.
 */
function resolveZXingWasm(): string | null {
  let dir = __dirname;
  for (;;) {
    const candidate = path.join(
      dir,
      "node_modules/zxing-wasm/dist/reader/zxing_reader.wasm"
    );
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

beforeAll(async () => {
  const wasmPath = resolveZXingWasm();
  // Skipped, not failed, when the dependency is genuinely absent — the house convention for
  // every test that needs something the environment may not have (CLAUDE.md "Testing").
  if (!wasmPath) return;
  await prepareZXingModule({
    overrides: {
      wasmBinary: new Uint8Array(readFileSync(wasmPath)).buffer,
    },
    fireImmediately: true,
  });
});

describe("round-trip decode", () => {
  const fixtures: Array<[string, TicketLabel]> = [
    ["a normal caption", label()],
    [
      "a 90-character event title",
      label({
        title:
          "The Great Bengaluru Monsoon Chamber Music Festival & Late Night Coffee Social 2026 Edition",
      }),
    ],
    [
      "an 83-character line 3",
      label({
        ident: "Dr Aishwarya Venkataraman Subramaniam · Premium Reserved Balcony Seat · MF7K2Q-0117",
      }),
    ],
  ];

  for (const [name, fixture] of fixtures) {
    for (const scale of [12, 8] as const) {
      it(`decodes to the exact payload with ${name} at U=${scale}`, async () => {
        const rendered = await renderLabelledQrPng(PAYLOAD, fixture, scale);
        expect(rendered).not.toBeNull();
        await expect(decode(rendered!.png)).resolves.toEqual([PAYLOAD]);
      });
    }
  }

  it("survives a cheap venue camera", async () => {
    const rendered = await renderLabelledQrPng(PAYLOAD, label(), 12);
    const degraded = await sharp(rendered!.png)
      .resize({ width: 160 })
      .blur(0.9)
      .jpeg({ quality: 40 })
      .toBuffer();
    await expect(decode(degraded)).resolves.toEqual([PAYLOAD]);
  });
});

describe("module fidelity", () => {
  for (const scale of [12, 8] as const) {
    it(`has zero antialiased pixels in the quiet zone and symbol at U=${scale}`, async () => {
      const rendered = await renderLabelledQrPng(PAYLOAD, label(), scale);
      const { data, info } = await sharp(rendered!.png)
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

      const bandBottom = (MODULES + QUIET) * scale;
      let symbolGrey = 0;
      let captionGrey = 0;
      for (let y = 0; y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          const v = data[y * info.width * info.channels + x * info.channels];
          if (v > 20 && v < 235) {
            if (y < bandBottom) symbolGrey++;
            else captionGrey++;
          }
        }
      }

      expect(symbolGrey).toBe(0);
      // The mirror assertion: `shape-rendering="crispEdges"` must be scoped to the symbol
      // group. On the root it would zero this number too — and make 18px type unreadable.
      expect(captionGrey).toBeGreaterThan(200);
    });
  }

  it("leaves the bottom quiet zone empty — no caption ink above BASE + 5 modules", async () => {
    const rendered = await renderLabelledQrPng(PAYLOAD, label(), 12);
    const geometry = layoutFor(MODULES, 12);
    const { data, info } = await sharp(rendered!.png)
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    let ink = 0;
    for (let y = geometry.symbolBandBottom; y < geometry.rule.y; y++) {
      for (let x = 0; x < info.width; x++) {
        if (data[y * info.width * info.channels + x * info.channels] < 250) ink++;
      }
    }
    expect(ink).toBe(0);
  });
});

describe("coverage gate", () => {
  it("drops an uncoverable line rather than drawing tofu", () => {
    const fonts = loadLabelFonts();
    expect(coversText(fonts.mono, "अमित कुमार")).toBe(false);

    const composed = composeTicketQrSvg(
      PAYLOAD,
      label({ ident: "अमित कुमार · General · MF7K2Q-02" }),
      12,
      fonts
    );
    // Degrades to tier + code: both are ASCII by construction, and the code is what a door
    // operator types into the manual-entry fallback.
    const ascii = composeTicketQrSvg(PAYLOAD, label({ ident: "General · MF7K2Q-02" }), 12, fonts);
    expect(composed.svg).toBe(ascii.svg);
  });

  it("keeps the slot when a line is dropped entirely, so the canvas never changes size", async () => {
    const cjk = await renderLabelledQrPng(PAYLOAD, label({ title: "モンスーン・フェス" }), 12);
    const latin = await renderLabelledQrPng(PAYLOAD, label(), 12);
    expect([cjk!.width, cjk!.height]).toEqual([latin!.width, latin!.height]);
  });

  it("still decodes with an uncoverable attendee name", async () => {
    const rendered = await renderLabelledQrPng(
      PAYLOAD,
      label({ ident: "अमित कुमार · General · MF7K2Q-02" }),
      12
    );
    await expect(decode(rendered!.png)).resolves.toEqual([PAYLOAD]);
  });

  it("emits no <text> element, at any input", () => {
    const { svg } = composeTicketQrSvg(PAYLOAD, label({ title: "<script>alert(1)</script>" }), 12);
    expect(svg).not.toContain("<text");
    expect(svg).not.toContain("<script");
  });
});

/**
 * The rungs of the ladder, keyed on what a door needs.
 *
 * `Ticket.code` is the fact that must survive every degradation: it is what
 * `POST /api/tickets/[id]/checkin` manual entry takes when a camera will not focus. The gate
 * this replaced was all-or-nothing per line, so a tier merely named `₹499 Early Bird` — or an
 * attendee name containing the separator — dropped line 3 entirely, code included.
 */
describe("the coverage ladder — what survives to the door", () => {
  const cases: Array<{ name: string; ident: string; survives: string }> = [
    {
      name: "a Devanagari attendee name",
      ident: `अमित कुमार · General · ${CODE}`,
      survives: `General · ${CODE}`,
    },
    {
      name: "a non-Latin tier name",
      ident: `Asha Menon · सामान्य · ${CODE}`,
      survives: `Asha Menon · ${CODE}`,
    },
    {
      name: "a tier priced with a rupee sign",
      // Per *character*, so only U+20B9 goes — the tier's name and the price survive.
      // JetBrains Mono has no U+20B9 upstream; that gap is CLAUDE.md's, not this test's.
      ident: `Asha Menon · ₹499 Early Bird · ${CODE}`,
      survives: `Asha Menon · 499 Early Bird · ${CODE}`,
    },
    {
      name: "a name that itself contains the separator",
      // The regression this ladder was rewritten for: the old fallback split on the *first*
      // separator only, left "कुमार" behind, failed coverage again, and dropped the line.
      ident: `अमित · कुमार · General · ${CODE}`,
      survives: `General · ${CODE}`,
    },
    {
      name: "a caption with nothing drawable but the code",
      ident: `अमित कुमार · सामान्य · ${CODE}`,
      survives: CODE,
    },
  ];

  for (const { name, ident, survives } of cases) {
    it(`keeps the ticket code with ${name}`, () => {
      const ink = identInk(ident);

      // The line is drawn at all...
      expect(ink).not.toBeNull();
      expect(ink!.length).toBeGreaterThan(0);
      // ...it is exactly the ink the surviving text draws...
      expect(ink).toEqual(identInk(survives));
      // ...and that comparison is not two empty lines agreeing with each other. Strip the
      // code from the expectation and the ink must change; without this rung, a regression
      // that dropped every glyph would satisfy the line above. Same trap as the
      // truncated-HMAC fixture.
      expect(ink).not.toEqual(identInk(survives.split(" · ").filter((s) => s !== CODE).join(" · ")));
    });
  }

  it("draws the code in real pixels, not only in the markup", async () => {
    // Ink counted below the rule, so the two renders differ in nothing but line 3 and no
    // band boundary has to be guessed at.
    const inkBelowRule = async (ident: string): Promise<number> => {
      const rendered = await renderLabelledQrPng(PAYLOAD, label({ ident }), 12);
      const { data, info } = await sharp(rendered!.png)
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
      let ink = 0;
      for (let y = Math.ceil(GEOMETRY.rule.y + GEOMETRY.rule.height); y < info.height; y++) {
        for (let x = 0; x < info.width; x++) {
          if (data[y * info.width * info.channels + x * info.channels] < 250) ink++;
        }
      }
      return ink;
    };

    const degraded = await inkBelowRule(`अमित · कुमार · General · ${CODE}`);
    const reference = await inkBelowRule(`General · ${CODE}`);
    const codeless = await inkBelowRule("General");
    const noLine3 = await inkBelowRule("");

    expect(degraded).toBe(reference);
    // The code is worth real pixels, and line 3 is not simply absent in both.
    expect(reference).toBeGreaterThan(codeless);
    expect(degraded - noLine3).toBeGreaterThan(200);

    const rendered = await renderLabelledQrPng(PAYLOAD, label({ ident: `अमित · कुमार · General · ${CODE}` }), 12);
    await expect(decode(rendered!.png)).resolves.toEqual([PAYLOAD]);
  });
});

describe("per-character coverage", () => {
  it("renders an emoji title as its text, not as a blank line", () => {
    const emoji = `Fest ${String.fromCodePoint(0x1f389)} 2026`;
    expect(coverableSubset(loadLabelFonts().title, emoji)).toBe("Fest 2026");

    const ink = titleInk(emoji);
    expect(ink).not.toBeNull();
    // The whitespace the dropped glyph left is collapsed — not "Fest  2026", which reads as
    // a typo on a printed ticket.
    expect(ink).toEqual(titleInk("Fest 2026"));
    // Anti-tautology: the year is really on the plate, so this is not two blank lines.
    expect(ink).not.toEqual(titleInk("Fest"));
  });

  it("normalises to NFC before filtering, so a decomposed name keeps its diaeresis", () => {
    // Arrives decomposed from an iOS keyboard or a copy-paste. The combining mark is not in
    // the subset; the precomposed glyph is.
    const decomposed = `Zoe${String.fromCodePoint(0x0308)} Fernandes`;
    const precomposed = `Zo${String.fromCodePoint(0x00eb)} Fernandes`;

    expect(coverableSubset(loadLabelFonts().title, decomposed)).toBe(precomposed);
    expect(titleInk(decomposed)).toEqual(titleInk(precomposed));
    // And it is not quietly flattened to a bare "e", which would be a transliteration.
    expect(titleInk(decomposed)).not.toEqual(titleInk("Zoe Fernandes"));
  });

  it("folds tabs and newlines in a pasted title into single spaces", () => {
    expect(titleInk("Monsoon\t\nFest  2026")).toEqual(titleInk("Monsoon Fest 2026"));
  });

  it("drops an undrawable line but keeps its slot and its neighbours", () => {
    const dropped = composeTicketQrSvg(PAYLOAD, label({ title: "नमस्ते" }), 12);
    const latin = composeTicketQrSvg(PAYLOAD, label(), 12);

    expect(captionGlyphs(dropped.svg, GEOMETRY.title.baseline)).toBeNull();
    // Lines 2 and 3 are untouched — the drop is per line, and they do not slide up into the
    // empty slot.
    expect(captionGlyphs(dropped.svg, GEOMETRY.stamp.baseline)).toEqual(
      captionGlyphs(latin.svg, GEOMETRY.stamp.baseline)
    );
    expect(captionGlyphs(dropped.svg, GEOMETRY.ident.baseline)).toEqual(
      captionGlyphs(latin.svg, GEOMETRY.ident.baseline)
    );
    // Canvas size is a function of geometry, never of content — this is what keeps the email
    // `<img>` width/height honest for every ticket of an event.
    expect([dropped.width, dropped.height]).toEqual([latin.width, latin.height]);
  });

  it("keeps the stamp line drawable for every zone label the cascade can produce", () => {
    // Line 2 is mono, and a zone the cascade cannot name falls back to an offset like
    // "GMT+5:30" — colons and plus signs still have to be drawable, or the whole line goes.
    for (const stamp of ["SAT 05 SEPT · 09:30 IST", "SAT 05 SEPT · 09:30 GMT+5:30"]) {
      expect(coversText(loadLabelFonts().mono, stamp)).toBe(true);
      expect(
        captionGlyphs(composeTicketQrSvg(PAYLOAD, label({ stamp }), 12).svg, GEOMETRY.stamp.baseline)
      ).not.toBeNull();
    }
  });
});

describe("truncation", () => {
  it("cuts by measured width and leaves no dangling space or separator", () => {
    const fonts = loadLabelFonts();
    const geometry = layoutFor(MODULES, 12);

    const title = fitToWidth(
      fonts.title,
      "The Great Bengaluru Monsoon Chamber Music Festival & Late Night Coffee Social 2026 Edition",
      geometry.title.size,
      geometry.textMaxWidth
    );
    expect(title).toMatchInlineSnapshot(`"The Great Bengaluru Monsoon Chamb…"`);

    const ident = fitToWidth(
      fonts.mono,
      "Dr Aishwarya Venkataraman Subramaniam · Premium Reserved Balcony Seat · MF7K2Q-0117",
      geometry.ident.size,
      geometry.textMaxWidth
    );
    expect(ident).toMatchInlineSnapshot(`"Dr Aishwarya Venkataraman Subramaniam…"`);

    // A string that already fits is returned untouched — no gratuitous ellipsis.
    expect(fitToWidth(fonts.title, "Monsoon Fest 2026", geometry.title.size, geometry.textMaxWidth)).toBe(
      "Monsoon Fest 2026"
    );
  });

  it("never returns a bare truncation mark — an ellipsis alone is not an abbreviation", () => {
    const fonts = loadLabelFonts();
    const { ident, textMaxWidth } = GEOMETRY;

    // Separator soup: every candidate prefix trims back to empty, so there is nothing to
    // abbreviate. Returning "…" would put a mark on the plate that conveys nothing and reads
    // as a rendering fault; an empty line is dropped and its slot kept, which is what the
    // rest of the module already does with text it cannot draw.
    expect(fitToWidth(fonts.mono, "· ".repeat(120), ident.size, textMaxWidth)).toBe("");
    expect(fitToWidth(fonts.mono, "—".repeat(200), ident.size, textMaxWidth)).toBe("");
    expect(fitToWidth(fonts.title, "—".repeat(200), GEOMETRY.title.size, textMaxWidth)).toBe("");

    // And when the box is too narrow for even one character plus the mark — `clip(0)` is
    // never itself width-checked, so this is the other way a bare mark used to escape.
    expect(fitToWidth(fonts.mono, `Asha Menon · ${CODE}`, ident.size, 20)).toBe("");
    expect(fitToWidth(fonts.mono, "· · · …", ident.size, 20)).toBe("");

    // The guard is on the truncation path only: text that already fits comes back verbatim,
    // separators and all. `coverableIdent` drops empty segments long before this is reached,
    // so no real caption arrives here looking like this.
    expect(fitToWidth(fonts.mono, "· · · …", ident.size, textMaxWidth)).toBe("· · · …");
  });

  it("cuts a long line down to something that still ends in a real word", () => {
    const fonts = loadLabelFonts();
    const cut = fitToWidth(
      fonts.mono,
      `Dr Aishwarya Venkataraman Subramaniam · Premium Reserved Balcony Seat · ${CODE}`,
      GEOMETRY.ident.size,
      GEOMETRY.textMaxWidth
    );
    // Not a bare mark, and not a dangling separator before it.
    expect(cut.length).toBeGreaterThan(4);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.replace(/…$/u, "")).toMatch(/[\p{L}\p{N}]$/u);
  });
});

describe("the platform credit", () => {
  /**
   * The band below the ticket lines: everything under line 3's descenders. Measured from the
   * geometry rather than guessed, so it moves with the layout instead of pinning it.
   */
  const brandBandTop = (geometry: ReturnType<typeof layoutFor>) =>
    Math.ceil(geometry.ident.baseline + geometry.ident.size * 0.35);

  async function bandInk(png: Buffer, top: number): Promise<{ pixels: number; darkest: number }> {
    const { data, info } = await sharp(png).greyscale().raw().toBuffer({ resolveWithObject: true });
    let pixels = 0;
    let darkest = 255;
    for (let y = top; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const v = data[y * info.width * info.channels + x * info.channels];
        if (v < 250) {
          pixels++;
          darkest = Math.min(darkest, v);
        }
      }
    }
    return { pixels, darkest };
  }

  it("draws the credit as its own line, in the geometry's brand slot", () => {
    const { svg } = composeTicketQrSvg(PAYLOAD, label(), 12);
    const ink = captionGlyphs(svg, GEOMETRY.brand.baseline);
    expect(ink).not.toBeNull();
    // One path per glyph with an outline — spaces have none, so this is a floor, not a count.
    expect(ink!.length).toBeGreaterThan(15);
  });

  it("is constant ink: the same credit whatever the ticket says", () => {
    const a = captionGlyphs(composeTicketQrSvg(PAYLOAD, label(), 12).svg, GEOMETRY.brand.baseline);
    const b = captionGlyphs(
      composeTicketQrSvg(PAYLOAD, label({ title: "अमित का उत्सव", ident: "", stamp: "" }), 12).svg,
      GEOMETRY.brand.baseline
    );
    // Not a `TicketLabel` field, so no caller — organizer input included — can move it.
    expect(a).toEqual(b);
    expect(a!.length).toBeGreaterThan(0);
  });

  it("reaches real pixels at both scales, and stays grey rather than black", async () => {
    for (const scale of [12, 8] as const) {
      const geometry = layoutFor(MODULES, scale);
      const rendered = await renderLabelledQrPng(PAYLOAD, label(), scale);
      const { pixels, darkest } = await bandInk(rendered!.png, brandBandTop(geometry));

      // Real ink, not a hairline the 16-colour palette quantized away — the email scale
      // (9.2 px type) is the one that would lose it first.
      expect(pixels).toBeGreaterThan(scale === 12 ? 400 : 150);
      // Grey, not black: DESIGN.md §7.1 gives this plate to the scanner, and the credit must
      // not read as loudly as the ticket code above it.
      expect(darkest).toBeGreaterThan(40);
      expect(darkest).toBeLessThan(200);
    }
  });

  it("says what it says, and the payload still says nothing about it", async () => {
    expect(PLATFORM_CREDIT).toBe("Powered by IntelliForge");
    const rendered = await renderLabelledQrPng(PAYLOAD, label(), 12);
    // The credit is in the pixels, never in the symbol: what a scanner reads is unchanged.
    await expect(decode(rendered!.png)).resolves.toEqual([PAYLOAD]);
  });
});

describe("geometry and the public API", () => {
  it("is 540×684 at U=12 and 360×456 at U=8 for a 37-module symbol", async () => {
    expect(MODULES).toBe(37);
    const web = await renderLabelledQrPng(PAYLOAD, label(), 12);
    const email = await renderLabelledQrPng(PAYLOAD, label(), 8);
    // The caption band is four lines deep: three about this ticket, then the platform credit.
    expect([web!.width, web!.height]).toEqual([540, 684]);
    expect([email!.width, email!.height]).toEqual([360, 456]);
    expect(web!.png.subarray(1, 4).toString("latin1")).toBe("PNG");
  });

  it("returns a data URI with non-square dimensions the caller must thread through", async () => {
    const rendered = await renderLabelledQrDataUri(PAYLOAD, label());
    expect(rendered!.dataUri.startsWith("data:image/png;base64,")).toBe(true);
    expect(rendered!.width).not.toBe(rendered!.height);
  });

  it("returns null rather than throwing when the payload cannot be encoded", async () => {
    // Reached from the payment path and from a page held up at a door: an unlabelled QR
    // scans, a 500 does not.
    await expect(renderLabelledQrPng("x".repeat(5000), label(), 12)).resolves.toBeNull();
    await expect(renderLabelledQrDataUri("x".repeat(5000), label())).resolves.toBeNull();
  });

  it("keeps the caption out of the payload — the QR still encodes only what it was given", async () => {
    const rendered = await renderLabelledQrPng(
      PAYLOAD,
      label({ ident: "Asha Menon · General · MF7K2Q-01" }),
      12
    );
    const [decoded] = await decode(rendered!.png);
    expect(decoded).toBe(PAYLOAD);
    expect(decoded).not.toContain("Asha");
  });
});
