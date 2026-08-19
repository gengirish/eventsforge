import "server-only";
import { put } from "@vercel/blob";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/constants";

/**
 * Vercel Blob — organizer branding images. BLUEPRINT.md §7, BUILD-PLAN.md §1.
 *
 * Two fields feed this: `Organization.logoUrl` and `Event.bannerUrl`. Both are plain URL
 * columns and both are *still* editable as free text, so this module's only job is to turn
 * bytes a person picked on their laptop into a URL those columns can hold.
 *
 * Follows the external-client convention every sibling here follows (`agentmail.ts`,
 * `razorpay.ts`, `whatsapp-hub.ts`): the config is `null` rather than an exception when the
 * token is absent, and **nothing throws at import time**. The app has to boot, build and serve
 * with the integration entirely unset — which is exactly what CI's *bare* job does.
 *
 * `uploadBrandImage()` likewise returns a typed failure and never throws, the same posture as
 * `signTicketQr()` returning `null`. A branding upload must not be able to 500 a settings page.
 *
 * `import "server-only"` is a deviation from `agentmail.ts` / `razorpay.ts`, which do without
 * it. It earns its place here because this module has a *client-side counterpart* — the upload
 * control needs the size cap and the MIME allowlist — and the tempting way to share them is to
 * import this file, which would drag `@vercel/blob` into the browser bundle and put the write
 * token one bundler mistake away from being shipped. Those two values live in `constants.ts`
 * instead, and this line makes taking the shortcut a build error rather than a review catch.
 */

export type BlobConfig = { token: string };

export function getBlobConfig(): BlobConfig | null {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) return null;
  return { token };
}

export function isBlobConfigured(): boolean {
  return getBlobConfig() !== null;
}

export type UploadKind = "org-logo" | "event-banner";

export type UploadFailure =
  /** No `BLOB_READ_WRITE_TOKEN`. The caller should say so, not retry. */
  | "NOT_CONFIGURED"
  /** Over `MAX_IMAGE_UPLOAD_BYTES`. */
  | "TOO_LARGE"
  /** The bytes are not a PNG, JPEG or WebP, whatever the filename claimed. */
  | "UNSUPPORTED_TYPE"
  /** Sniffed as an image but `sharp` could not decode it. */
  | "CORRUPT"
  /** Blob itself refused or was unreachable. Transient; retrying is reasonable. */
  | "WRITE_FAILED";

export type UploadResult =
  | {
      ok: true;
      url: string;
      contentType: string;
      /** Both `0` when `sharp` was unavailable — see `reencode()`. */
      width: number;
      height: number;
    }
  | { ok: false; reason: UploadFailure };

/**
 * The allowlist, keyed by the magic number that actually proves it.
 *
 * **The filename and the browser's `content-type` prove nothing** — `.claude/agents/ef-forms.md`
 * says so outright, and a `.zip` renamed to `logo.png` arrives with a perfectly plausible
 * `image/png` on the part header. The leading bytes are the only evidence in the request that
 * the uploader did not choose.
 *
 * **SVG is deliberately absent.** It is XML text, so it has no magic number at all and would
 * defeat the one control above; and it can carry `<script>`, which runs if the blob URL is
 * opened directly rather than through an `<img>`. Those are two independent reasons and either
 * is sufficient. A vector logo can be exported to PNG.
 */
const MAGIC: ReadonlyArray<{
  mime: string;
  ext: string;
  test: (b: Uint8Array) => boolean;
}> = [
  {
    mime: "image/png",
    ext: "png",
    // \x89 P N G \r \n \x1a \n
    test: (b) =>
      b.length >= 8 &&
      b[0] === 0x89 &&
      b[1] === 0x50 &&
      b[2] === 0x4e &&
      b[3] === 0x47 &&
      b[4] === 0x0d &&
      b[5] === 0x0a &&
      b[6] === 0x1a &&
      b[7] === 0x0a,
  },
  {
    mime: "image/jpeg",
    ext: "jpg",
    test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: "image/webp",
    ext: "webp",
    // "RIFF" .... "WEBP" — the four size bytes in between are not part of the signature.
    test: (b) =>
      b.length >= 12 &&
      b[0] === 0x52 &&
      b[1] === 0x49 &&
      b[2] === 0x46 &&
      b[3] === 0x46 &&
      b[8] === 0x57 &&
      b[9] === 0x45 &&
      b[10] === 0x42 &&
      b[11] === 0x50,
  },
];

/** Exported for its test: what the bytes actually are, or `null` if not an allowed image. */
export function sniffImageFormat(bytes: Uint8Array): { mime: string; ext: string } | null {
  const hit = MAGIC.find((m) => m.test(bytes));
  return hit ? { mime: hit.mime, ext: hit.ext } : null;
}

/**
 * Dimension ceilings, per surface. **Contain, never crop.**
 *
 * DESIGN.md's 16:7 for banners is a *layout* contract and `EventBanner`'s CSS already keeps it.
 * Cropping server-side to reach that ratio would silently destroy the image an organizer chose,
 * and they would have no way to tell from the form that it had happened.
 */
const KIND_LIMITS: Record<UploadKind, { width: number; height: number }> = {
  "org-logo": { width: 512, height: 512 },
  "event-banner": { width: 1600, height: 1600 },
};

/**
 * `sharp`, loaded lazily and memoized — **never a static import**, for the reason spelled out at
 * length in `src/lib/qr-label/index.ts`: it is a native addon that throws at *module
 * evaluation* when its platform binary is missing or mismatched, which is outside any try/catch
 * wrapping the call. A static import here would take `/dashboard/settings` down with it.
 */
type SharpFactory = typeof import("sharp").default;

let sharpModule: SharpFactory | null = null;
let sharpLoading: Promise<SharpFactory> | null = null;

async function loadSharp(): Promise<SharpFactory> {
  if (sharpModule) return sharpModule;
  // In-flight promise cleared on settle, not cached: pinning a rejection for the life of the
  // lambda would defeat the fallback, which exists because the failure may be transient.
  sharpLoading ??= import("sharp")
    .then((mod) => (sharpModule = mod.default ?? (mod as unknown as SharpFactory)))
    .finally(() => {
      sharpLoading = null;
    });
  return await sharpLoading;
}

type Reencoded = { body: Buffer; width: number; height: number };

/**
 * Decode and re-encode. Three things happen here and each is the point:
 *
 * 1. **It proves the format.** Magic bytes prove the first eight bytes; surviving a full decode
 *    proves the rest. A valid PNG header stapled to garbage dies here.
 * 2. **It strips EXIF**, which is a privacy control, not housekeeping. A logo or banner shot on
 *    a phone carries GPS coordinates, and these images are published on a public page.
 * 3. **It bounds the decode.** `limitInputPixels` is what stops a 100-megapixel decompression
 *    bomb — a few hundred KB on the wire — from exhausting the function's memory.
 *
 * `.rotate()` with no argument is load-bearing and must stay *before* the resize. Orientation
 * lives in EXIF, so stripping EXIF without auto-orienting first ships every portrait photo from
 * a phone silently sideways. `.rotate()` bakes the rotation into the pixels, which is the only
 * thing that makes dropping the tag safe.
 *
 * Returns `null` when `sharp` will not load, and the caller then stores the original bytes on
 * the magic-byte verdict alone. That is the same trade `qr-label` makes — an unlabelled QR
 * scans, a missing one does not — but note the consequence: **on that path EXIF is not
 * stripped.** It is recorded in PRODUCTION-HARDENING §5.
 */
async function reencode(
  bytes: Buffer,
  format: { mime: string; ext: string },
  kind: UploadKind
): Promise<Reencoded | null | "CORRUPT"> {
  let sharp: SharpFactory;
  try {
    sharp = await loadSharp();
  } catch {
    return null;
  }

  try {
    const limit = KIND_LIMITS[kind];
    const pipeline = sharp(bytes, { limitInputPixels: 100_000_000 })
      .rotate()
      .resize({
        width: limit.width,
        height: limit.height,
        fit: "inside",
        // Never scale a small logo up to the ceiling — that is blur, not fidelity.
        withoutEnlargement: true,
      });

    const encoded =
      format.mime === "image/png"
        ? pipeline.png({ compressionLevel: 9 })
        : format.mime === "image/webp"
          ? pipeline.webp({ quality: 90 })
          : pipeline.jpeg({ quality: 88, mozjpeg: true });

    const { data, info } = await encoded.toBuffer({ resolveWithObject: true });
    return { body: data, width: info.width, height: info.height };
  } catch {
    // Sniffed as an image, would not decode. That is a broken file, not a broken server.
    return "CORRUPT";
  }
}

/**
 * Where the blob lands.
 *
 * Org-scoped so one organizer's uploads group together and can never collide with another's,
 * and `addRandomSuffix` (which `put()` defaults to `false` on the server) makes the final
 * segment unguessable — these are public URLs, and a fully predictable path would let anyone
 * walk an organization's images.
 */
export function pathnameFor(orgId: string, kind: UploadKind, ext: string): string {
  return `org/${orgId}/${kind}.${ext}`;
}

export async function uploadBrandImage(input: {
  orgId: string;
  kind: UploadKind;
  bytes: ArrayBuffer;
}): Promise<UploadResult> {
  const config = getBlobConfig();
  if (!config) return { ok: false, reason: "NOT_CONFIGURED" };

  if (input.bytes.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
    return { ok: false, reason: "TOO_LARGE" };
  }

  const raw = Buffer.from(input.bytes);
  const format = sniffImageFormat(raw);
  if (!format) return { ok: false, reason: "UNSUPPORTED_TYPE" };

  const processed = await reencode(raw, format, input.kind);
  if (processed === "CORRUPT") return { ok: false, reason: "CORRUPT" };

  const body = processed ? processed.body : raw;
  const width = processed ? processed.width : 0;
  const height = processed ? processed.height : 0;

  try {
    const result = await put(pathnameFor(input.orgId, input.kind, format.ext), body, {
      // Required, and correct: these are printed on public event pages and in OpenGraph cards.
      access: "public",
      addRandomSuffix: true,
      contentType: format.mime,
      // A year. The pathname carries a random suffix, so a replacement is a new URL and there
      // is nothing to invalidate — the usual reason to keep image cache lifetimes short.
      cacheControlMaxAge: 31_536_000,
      token: config.token,
    });
    return { ok: true, url: result.url, contentType: format.mime, width, height };
  } catch {
    return { ok: false, reason: "WRITE_FAILED" };
  }
}
