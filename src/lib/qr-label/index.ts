import { getCachedPng, labelCacheKey, putCachedPng, type LabelledPng } from "./cache";
import { LAYOUT_VERSION, type LabelScale } from "./geometry";
import { loadLabelFonts } from "./fonts";
import { composeTicketQrSvg, type TicketLabel } from "./svg";

export { LAYOUT_VERSION, QUIET, layoutFor } from "./geometry";
export type { LabelScale, LabelGeometry } from "./geometry";
export { composeTicketQrSvg, coverableSubset, fitToWidth, coversText, PLATFORM_CREDIT } from "./svg";
export type { TicketLabel, ComposedSvg } from "./svg";
export { loadLabelFonts } from "./fonts";
export { clearQrLabelCache, qrLabelCacheSize } from "./cache";

/**
 * A ticket QR with a three-line caption baked into the PNG bytes.
 *
 * ── Why the caption is pixels and not HTML ──────────────────────────────────
 *
 * The wallet page tells people to screenshot their ticket ("it works without a connection"),
 * and they do — then they long-press it, save it, forward it on WhatsApp, print it. Every one
 * of those strips the surrounding `<dl>` and leaves an unlabelled square that nobody can
 * match to an event. Baking the caption in is the only version of this that survives the
 * image leaving its page.
 *
 * ── The privacy consequence, stated plainly ─────────────────────────────────
 *
 * The *payload* still carries no PII — it is `{keyVersion}.{ticketId}.{HMAC}` and this module
 * never sees the signing secret, only the finished string. The *image* now does: forwarding
 * the PNG leaks the attendee's name where before it leaked an opaque id. That is the feature.
 * It grants no new capability — the QR alone already checks that person in.
 *
 * ── Why nothing here throws ─────────────────────────────────────────────────
 *
 * Both renderers are reached from the payment path and from a page someone is holding up at a
 * door. A label that cannot be drawn must degrade to today's plain QR, because an unlabelled
 * QR scans and a missing one does not. So they return `null`, exactly like `signTicketQr()`.
 *
 * The failure is *reported* first. A silent fallback makes "labels stopped working in prod"
 * invisible — it looks identical to the feature never having shipped.
 */

/** Wallet page: 12 px per module → 540×684 for a 37-module symbol. */
const WEB_SCALE: LabelScale = 12;
/** Email attachment: 8 px per module → 360×456. Every byte is multiplied by ticket count. */
const EMAIL_SCALE: LabelScale = 8;

export type RenderedPng = LabelledPng;
export type RenderedDataUri = { dataUri: string; width: number; height: number };

function report(scope: string, err: unknown): void {
  console.error(`[qr-label] ${scope}`, err);

  // Same guard `next.config.ts` applies to the Sentry build plugin: the app must run with
  // every Sentry variable unset. Without it, a bare clone (and every unit test) pays a
  // multi-second module transform to report into a void.
  if (!process.env.SENTRY_DSN && !process.env.NEXT_PUBLIC_SENTRY_DSN) return;

  // Lazily, and swallowing its own failure: the reporter must never be the thing that breaks
  // a ticket. Dynamic so the payment path keeps no static dependency on the Sentry bundle.
  void import("@sentry/nextjs")
    .then((Sentry) => {
      Sentry.captureException(err, {
        tags: { module: "qr-label", scope, layout: LAYOUT_VERSION },
      });
    })
    .catch(() => {});
}

/**
 * `sharp`, loaded lazily and memoized — **never a static import**.
 *
 * It is a native addon, and the way it fails is at *module evaluation*: a missing or
 * mismatched platform binary (`linux-x64` bytes on `darwin-arm64`, an install that skipped the
 * optional dependency, a bundler that traced the JS and not the `.node`) throws before any
 * function in this file runs. A static `import sharp from "sharp"` therefore takes the whole
 * module graph down with it — including `/t/[token]`, which imports this module — so the page
 * someone is holding up at a door 500s instead of falling back to a plain QR. The try/catch in
 * the exported renderers wraps the *call*, and a call that never happens cannot be caught.
 *
 * Resolved inside those try/catches, so a load failure is exactly the same `null` as a failed
 * render and both callers degrade to today's unlabelled QR.
 *
 * `fontkit` stays a static import on purpose (`fonts.ts`). It is pure JavaScript with no
 * platform-specific artefact, so it cannot fail this way at all; if it somehow did, the bundle
 * is broken in a way no fallback repairs, and there is nothing to gain from deferring it.
 */
type SharpFactory = typeof import("sharp").default;

let sharpModule: SharpFactory | null = null;
let sharpLoading: Promise<SharpFactory> | null = null;

async function loadSharp(): Promise<SharpFactory> {
  if (sharpModule) return sharpModule;
  // The in-flight promise is cleared on settle rather than kept: caching a *rejection* would
  // pin the failure for the life of the lambda, and the fallback exists because a failure may
  // be transient. Same reason `cache.ts` stores only successful renders.
  sharpLoading ??= import("sharp")
    .then((mod) => (sharpModule = mod.default ?? (mod as unknown as SharpFactory)))
    .finally(() => {
      sharpLoading = null;
    });
  return await sharpLoading;
}

async function rasterize(svg: string): Promise<Buffer> {
  const sharp = await loadSharp();
  return await sharp(Buffer.from(svg))
    .png({
      compressionLevel: 9,
      // A quantized palette is both smaller and *more* correct here: the image is two inks
      // plus the antialiasing on the caption, and the email attachment actually shrinks
      // against `qrcode`'s default RGBA output.
      palette: true,
      colors: 16,
      // Not optional. Leave dithering on and libimagequant speckles the caption band with
      // stray pixels — which is noise in the one region a human is reading.
      dither: 0,
    })
    .toBuffer();
}

/**
 * Compose + rasterize, through the content-addressed cache. See `cache.ts` for why the key is
 * a hash of the caption rather than the ticket id — a transferred ticket keeps its id and must
 * not keep its caption.
 *
 * Two concurrent misses on the same key both render and the second write wins. That is
 * deliberate: the alternative is caching the in-flight promise, which would also cache a
 * *rejection* and pin a failed render that the callers below are built to retry. Duplicated
 * work on a cold key is cheaper than that.
 *
 * Throws. The exported wrappers are what turn a failure into `null`, and nothing is written to
 * the cache on the way out.
 */
async function renderThroughCache(
  payload: string,
  label: TicketLabel,
  scale: LabelScale
): Promise<RenderedPng> {
  const key = labelCacheKey(payload, label, scale);
  const hit = getCachedPng(key);
  if (hit) return hit;

  const { svg, width, height } = composeTicketQrSvg(payload, label, scale, loadLabelFonts());
  const rendered: RenderedPng = { png: await rasterize(svg), width, height };
  putCachedPng(key, rendered);
  return rendered;
}

/** PNG bytes for the ticket email's inline attachment. */
export async function renderLabelledQrPng(
  payload: string,
  label: TicketLabel,
  scale: LabelScale = EMAIL_SCALE
): Promise<RenderedPng | null> {
  try {
    return await renderThroughCache(payload, label, scale);
  } catch (err) {
    report(`renderLabelledQrPng(scale=${scale})`, err);
    return null;
  }
}

/**
 * A `data:image/png;base64,…` URI for `/t/[token]`.
 *
 * Rendered at the web scale, whose dimensions are **not square** — the caller must thread
 * `width`/`height` through to the `<img>` rather than reusing the old square box.
 *
 * The cache holds PNG *bytes*, not the data URI, so this shares its entries with the email
 * renderer whenever the scales coincide and stores one copy rather than a second inflated by
 * a third. Base64 of ~5 KB per hit is noise against the ~55 ms of sharp it skips.
 */
export async function renderLabelledQrDataUri(
  payload: string,
  label: TicketLabel
): Promise<RenderedDataUri | null> {
  try {
    const { png, width, height } = await renderThroughCache(payload, label, WEB_SCALE);
    return { dataUri: `data:image/png;base64,${png.toString("base64")}`, width, height };
  } catch (err) {
    report("renderLabelledQrDataUri", err);
    return null;
  }
}
