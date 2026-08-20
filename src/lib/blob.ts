import "server-only";
import { issueSignedToken, presignUrl, put } from "@vercel/blob";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/constants";
import {
  ALLOWED_FILE_CONTENT_TYPES,
  ALLOWED_FILE_EXTENSIONS,
  MAX_FILE_BYTES,
  MAX_FILE_NAME_LENGTH,
  isAllowedFileName,
} from "@/lib/registration-forms";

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
  /**
   * The bytes are an allowed format, but not the one the filename claimed — a `.pdf` whose
   * content sniffs as JPEG. Distinct from `UNSUPPORTED_TYPE` because the fix differs: one means
   * "we do not take this kind of file", the other means "rename it to what it actually is".
   * Registration uploads only; a brand image's extension is derived, never supplied.
   */
  | "TYPE_MISMATCH"
  /**
   * The filename carries a path separator or a NUL, has no allowed extension, or is longer than
   * `MAX_FILE_NAME_LENGTH`. Checked before the upload is spent rather than at answer-validation
   * time, which is one request too late. Registration uploads only.
   */
  | "BAD_FILE_NAME"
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
  /**
   * PDF — `%PDF-`. Registration attachments only; a brand image is never a PDF, which is why
   * `sniffImageFormat()` filters this back out.
   */
  {
    mime: "application/pdf",
    ext: "pdf",
    // % P D F -
    test: (b) =>
      b.length >= 5 &&
      b[0] === 0x25 &&
      b[1] === 0x50 &&
      b[2] === 0x44 &&
      b[3] === 0x46 &&
      b[4] === 0x2d,
  },
  /**
   * HEIC — the format every recent iPhone shoots by default, so refusing it means telling half
   * of India's attendees their photo is "not an image".
   *
   * **`ftyp` at offset 4 is not enough, and this is the same trap the WebP entry above records.**
   * ISO base media is one container for HEIC, MP4, MOV, 3GP and AVIF alike; `ftyp` alone matches
   * every one of them, so a video would sniff as a photo. The *brand* at offset 8 is what
   * distinguishes them, and HEIC has four in circulation: `heic` and `heix` (the still image),
   * `hevc` (an image sequence), and `mif1` (the generic HEIF profile Apple writes for some
   * captures). `mif1` is deliberately included even though it is the loosest of the four — a
   * genuine iPhone photo carries it, and `sharp` decides the real answer downstream.
   */
  {
    mime: "image/heic",
    ext: "heic",
    test: (b) => {
      if (b.length < 12) return false;
      // f t y p
      if (b[4] !== 0x66 || b[5] !== 0x74 || b[6] !== 0x79 || b[7] !== 0x70) return false;
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
      return brand === "heic" || brand === "heix" || brand === "hevc" || brand === "mif1";
    },
  },
];

/** The subset a logo or an event banner may be. PDF and HEIC are not display formats for these. */
const BRAND_IMAGE_EXTS: readonly string[] = ["png", "jpg", "webp"];

/**
 * Exported for its test: what the bytes actually are, or `null` if not an allowed **brand image**.
 *
 * Deliberately narrower than `sniffRegistrationFormat()` and sharing its signature table rather
 * than a second copy of it — one definition of "what is a WebP" with two policies over it, so a
 * fix to the RIFF trap cannot land on one caller and miss the other.
 */
export function sniffImageFormat(bytes: Uint8Array): { mime: string; ext: string } | null {
  const hit = MAGIC.find((m) => BRAND_IMAGE_EXTS.includes(m.ext) && m.test(bytes));
  return hit ? { mime: hit.mime, ext: hit.ext } : null;
}

/** What a registration `FILE` answer may be: the brand set plus PDF and HEIC. */
export function sniffRegistrationFormat(
  bytes: Uint8Array
): { mime: string; ext: string } | null {
  const hit = MAGIC.find((m) => m.test(bytes));
  return hit ? { mime: hit.mime, ext: hit.ext } : null;
}

/**
 * Does the extension the uploader claimed agree with the bytes we actually received?
 *
 * `ALLOWED_FILE_CONTENT_TYPES` in `registration-forms.ts` has existed since the form engine
 * shipped and had no consumer until now; this is the check its comment describes.
 *
 * **Why a mismatch is refused rather than silently corrected.** `FileAnswer.name` is what the
 * organizer sees in the dashboard and what the download is named. Storing `scan.pdf` for bytes
 * that are a JPEG makes the filename a lie the organizer has no way to detect — they click a PDF
 * and their reader reports a corrupt file. Refusing tells the attendee something they can act on.
 *
 * `jpg`/`jpeg` both map to `image/jpeg` and the sniffer only ever reports `jpg`, so the
 * comparison is on the *mime*, not the extension string.
 */
export function extensionMatchesBytes(claimedExt: string, sniffedMime: string): boolean {
  const ext = claimedExt.toLowerCase();
  if (!(ALLOWED_FILE_EXTENSIONS as readonly string[]).includes(ext)) return false;
  const expected = ALLOWED_FILE_CONTENT_TYPES[ext as (typeof ALLOWED_FILE_EXTENSIONS)[number]];
  return expected.includes(sniffedMime);
}

/**
 * Dimension ceilings, per surface. **Contain, never crop.**
 *
 * DESIGN.md's 16:7 for banners is a *layout* contract and `EventBanner`'s CSS already keeps it.
 * Cropping server-side to reach that ratio would silently destroy the image an organizer chose,
 * and they would have no way to tell from the form that it had happened.
 */
type DimensionLimit = { width: number; height: number };

const KIND_LIMITS: Record<UploadKind, DimensionLimit> = {
  "org-logo": { width: 512, height: 512 },
  "event-banner": { width: 1600, height: 1600 },
};

/**
 * Registration attachments are evidence, not decoration — a medical declaration, an ID, a
 * scanned consent form. The ceiling is higher than either branding limit because an organizer
 * has to *read* it, and small print survives 2400px where it does not survive 1600.
 */
const REGISTRATION_IMAGE_LIMIT: DimensionLimit = { width: 2400, height: 2400 };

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
  limit: DimensionLimit
): Promise<Reencoded | null | "CORRUPT"> {
  let sharp: SharpFactory;
  try {
    sharp = await loadSharp();
  } catch {
    return null;
  }

  try {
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

  const processed = await reencode(raw, format, KIND_LIMITS[input.kind]);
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

// ─────────────────────────────────────────────────────────────────────────────
// Registration FILE answers — a separate function, on purpose
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Attendee-uploaded registration attachments. **Deliberately not `uploadBrandImage()` with an
 * `access` parameter**, and the separation is the security control rather than a style choice.
 *
 * The two differ on every axis that matters:
 *
 * |            | `uploadBrandImage`      | `uploadRegistrationFile`     |
 * |------------|-------------------------|------------------------------|
 * | access     | `public`                | **`private`**                |
 * | uploader   | authenticated admin     | **anonymous attendee**       |
 * | formats    | PNG / JPEG / WebP       | + PDF, HEIC                  |
 * | `sharp`    | always re-encodes       | images only — a PDF cannot   |
 * | path       | `org/{orgId}/{kind}`    | `event/{eventId}/reg/…`      |
 * | contents   | a logo the org publishes| **somebody's medical form**  |
 *
 * Merging them behind a boolean puts the public/private distinction one careless edit away from
 * publishing attendee PII at a permanent URL. That is the same argument CLAUDE.md makes for
 * `collectionVpa` and `payoutVpa` being separate columns with no shared variable in
 * `PUT /api/org`: same string shape, opposite exposure class, so keep them structurally apart.
 *
 * Never throws, like every other function here — a failed attachment must not 500 a checkout.
 */
export type RegistrationUploadResult =
  | {
      ok: true;
      /** The blob URL. Not fetchable without a signature — see `signRegistrationFileUrl()`. */
      url: string;
      /** The store-relative pathname, which is what presigning needs. */
      pathname: string;
      contentType: string;
      sizeBytes: number;
    }
  | { ok: false; reason: UploadFailure };

/**
 * Where a registration attachment lands.
 *
 * Scoped by **event** rather than by org, because that is the unit an erasure request or a
 * retention sweep would work on: an event ends, its attachments stop being needed, and
 * `list({ prefix })` finds exactly them. The org prefix `uploadBrandImage()` uses is the right
 * seam for branding, which outlives any single event; this is not.
 *
 * The field id is in the path so an organizer staring at a store listing can tell a medical
 * declaration from an ID scan without opening either.
 */
/** Every registration attachment lives under this prefix. See `registrationPathnameFromUrl()`. */
const REGISTRATION_PREFIX = "event/";

export function registrationPathnameFor(
  eventId: string,
  fieldId: string,
  ext: string
): string {
  return `${REGISTRATION_PREFIX}${eventId}/reg/${fieldId}.${ext}`;
}

export async function uploadRegistrationFile(input: {
  eventId: string;
  fieldId: string;
  /** The filename the attendee's browser reported. Used for its **extension only**. */
  fileName: string;
  bytes: ArrayBuffer;
}): Promise<RegistrationUploadResult> {
  const config = getBlobConfig();
  if (!config) return { ok: false, reason: "NOT_CONFIGURED" };

  if (input.bytes.byteLength > MAX_FILE_BYTES) {
    return { ok: false, reason: "TOO_LARGE" };
  }

  const raw = Buffer.from(input.bytes);
  const format = sniffRegistrationFormat(raw);
  if (!format) return { ok: false, reason: "UNSUPPORTED_TYPE" };

  /**
   * **The filename is checked here, before we spend the upload — not only when the answer is
   * validated.** `FIELD_VALIDATORS.FILE` already refines on `isAllowedFileName()` and caps the
   * length, but that runs at `/api/checkout/hold`, one request later. Without this conjunct a file
   * named `../../x.pdf`, one carrying a NUL, or one with a 300-character name is sniffed,
   * re-encoded, billed and *stored* — and then refused at submit, leaving an orphan blob and an
   * attendee who waited through a 5 MB upload for an error they cannot act on.
   *
   * No path-traversal risk either way: the stored pathname is built from `eventId`/`fieldId` and
   * never from this string. This is a gate-ordering defect, and the fix is to put both filename
   * rules in one place — the place that is about to spend money.
   */
  if (!isAllowedFileName(input.fileName) || input.fileName.length > MAX_FILE_NAME_LENGTH) {
    return { ok: false, reason: "BAD_FILE_NAME" };
  }

  // The claimed extension has to agree with the bytes. See `extensionMatchesBytes()`.
  const dot = input.fileName.lastIndexOf(".");
  const claimedExt = dot > 0 ? input.fileName.slice(dot + 1) : "";
  if (!extensionMatchesBytes(claimedExt, format.mime)) {
    return { ok: false, reason: "TYPE_MISMATCH" };
  }

  /**
   * **Only the three raster formats are re-encoded**, and the two that are not are the honest
   * part of this function:
   *
   *   - **PDF** cannot go through `sharp` at all. It is stored exactly as received, so any
   *     metadata it carries — author, producer, and whatever the scanning app wrote — survives.
   *   - **HEIC** is passed through rather than re-encoded because `reencode()` picks its output
   *     encoder from the mime and has no HEIC branch: it would silently emit JPEG bytes under a
   *     `.heic` name, which is precisely the filename-lies-about-content failure
   *     `extensionMatchesBytes()` exists to prevent. Deployments also vary on whether `sharp`
   *     carries libheif, so routing HEIC through the decoder would reject real iPhone photos on
   *     some builds and not others.
   *
   * The consequence — **EXIF, including GPS, is not stripped from a PDF or a HEIC** — is recorded
   * in PRODUCTION-HARDENING §5. It is a smaller exposure than the banner case that rule was
   * written for (these blobs are private and reach only the organizer who must read them) but it
   * is a real one, and it is written down rather than left to be discovered.
   */
  const reencodable = format.mime === "image/png" || format.mime === "image/jpeg" || format.mime === "image/webp";

  let body: Buffer = raw;
  if (reencodable) {
    const processed = await reencode(raw, format, REGISTRATION_IMAGE_LIMIT);
    if (processed === "CORRUPT") return { ok: false, reason: "CORRUPT" };
    if (processed) body = processed.body;
  }

  try {
    const result = await put(
      registrationPathnameFor(input.eventId, input.fieldId, format.ext),
      body,
      {
        // The whole point. An attendee's ID scan is not a public asset.
        access: "private",
        addRandomSuffix: true,
        contentType: format.mime,
        token: config.token,
      }
    );
    return {
      ok: true,
      url: result.url,
      pathname: result.pathname,
      contentType: format.mime,
      sizeBytes: body.byteLength,
    };
  } catch {
    return { ok: false, reason: "WRITE_FAILED" };
  }
}

/**
 * How long a download link lives. Minutes, not hours.
 *
 * This is a bearer credential for somebody else's PII, so it is scoped harder than any other
 * link in the app: `Ticket.token` never expires and grants admission, and `Refund.buyerVpa`'s
 * claim link lasts 14 days because a buyer has to read an email and act on it. Nobody has to
 * *wait* to open a file they just clicked, so the window only has to cover the redirect and the
 * download itself.
 */
const REGISTRATION_URL_TTL_MS = 5 * 60_000;

/**
 * A short-lived signed URL for one stored attachment, or `null` when Blob is unconfigured or the
 * control API refuses. Returning `null` rather than throwing matches `signTicketQr()` — the
 * caller turns it into a 503, and a dashboard page never 500s over a file it could not sign.
 *
 * `operations: ['get']` and a pathname-scoped delegation, so a leaked token cannot be turned into
 * a write, a delete, or a listing of the rest of the store.
 */
export async function signRegistrationFileUrl(pathname: string): Promise<string | null> {
  const config = getBlobConfig();
  if (!config) return null;

  const validUntil = Date.now() + REGISTRATION_URL_TTL_MS;

  try {
    const token = await issueSignedToken({
      pathname,
      operations: ["get"],
      validUntil,
      token: config.token,
    });
    const { presignedUrl } = await presignUrl(token, {
      operation: "get",
      pathname,
      access: "private",
      validUntil,
    });
    return presignedUrl;
  } catch {
    return null;
  }
}

/**
 * Blob object hosts. A public store answers on `<id>.public.blob.vercel-storage.com` and a private
 * one on `<id>.blob.vercel-storage.com`, so the suffix is the stable part.
 */
const BLOB_HOST_SUFFIX = ".blob.vercel-storage.com";

/**
 * The store-relative pathname for a stored `FileAnswer.url`, or `null` if it is not one of ours.
 *
 * **The host check is a security control, not tidiness, and it was missing.** `FileAnswer.url` is
 * attendee-supplied: `FIELD_VALIDATORS.FILE` validates it with a bare `z.url()`, and the value
 * round-trips through a browser between the upload response and the hold request. An earlier
 * version of this function returned the path component of *any* parseable URL, which meant a
 * caller doing `signRegistrationFileUrl(registrationPathnameFromUrl(answer.url))` would mint a
 * delegation for a pathname the attendee chose.
 *
 * The sharp end was `https://h/*` → `"*"`, and `issueSignedToken({ pathname: "*" })` is documented
 * as a **whole-store wildcard**. What limited it was accidental — `addRandomSuffix` makes other
 * pathnames unguessable and a presigned URL for `*` addresses no real object — but a wildcard
 * delegation minted server-side from attacker input is precisely what scoping the token to one
 * pathname exists to prevent. Found by `tests/unit/blob.test.ts`; the assertions are there now.
 *
 * Four conjuncts, each closing one of the probed cases:
 *
 *   - **`https:` only** — `javascript:alert(1)` parses, and `new URL()` will hand back `alert(1)`.
 *   - **A Blob host** — `https://evil.example.com/x` otherwise yields `x`.
 *   - **Under the registration prefix** — a valid Blob URL for a *branding* object would otherwise
 *     sign an org logo through the attendee-file route. This is the conjunct that makes the
 *     function's name true rather than merely plausible.
 *   - **No `*` and no `..` segment** — belt and braces on the wildcard and on traversal, so a
 *     future change to the prefix cannot silently reopen either.
 */
export function registrationPathnameFromUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (!parsed.hostname.endsWith(BLOB_HOST_SUFFIX)) return null;

  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    // A malformed percent-escape. Not something `uploadRegistrationFile()` can produce.
    return null;
  }

  if (pathname.length === 0) return null;
  if (!pathname.startsWith(REGISTRATION_PREFIX)) return null;
  if (pathname.includes("*")) return null;
  if (pathname.split("/").includes("..")) return null;

  return pathname;
}
