import type { NextRequest } from "next/server";
import { apiError } from "@/lib/auth";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/constants";
import type { UploadFailure } from "@/lib/blob";
import { originAllowed } from "@/lib/upload-origin";

/**
 * The multipart half of `POST /api/org/logo` and `POST /api/org/event-banner`.
 *
 * Shared rather than duplicated because both routes read the same one-field body and translate
 * the same failure enum — but the `requireRole()` floors stay in the handlers, one literal
 * each, so the authorization boundary is still enumerable by grep.
 *
 * Not a route: Next only treats `route.ts` / `page.tsx` as routes, and `_dto.ts` next door is
 * the existing precedent for a shared module living under `src/app/api`.
 *
 * `originAllowed()` used to live here. It moved to `src/lib/upload-origin.ts` when the attendee
 * upload route became a third caller — see that file for why the check exists at all.
 */

type ReadResult =
  | { ok: true; bytes: ArrayBuffer }
  | { ok: false; error: string; status: number };

export async function readUploadedImage(req: NextRequest): Promise<ReadResult> {
  if (!originAllowed(req)) {
    return { ok: false, error: "Cross-origin uploads are not allowed", status: 403 };
  }

  /**
   * A cheap pre-gate, not the guard.
   *
   * `await req.formData()` consumes and buffers the *whole* body before any part is
   * inspectable, so `file.size` is only knowable once the bytes are already in memory. This
   * header lets us refuse an obviously oversized request before paying for that. It is
   * caller-supplied and can lie, and a chunked request has none at all — which is why
   * `uploadBrandImage()` re-checks the real length and is the authority.
   *
   * The 64 KB of slack covers multipart framing, so a file at exactly the cap is not refused
   * for the boundary bytes wrapped around it.
   */
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_UPLOAD_BYTES + 64 * 1024) {
    return { ok: false, error: tooLargeMessage(), status: 413 };
  }

  const form = await req.formData().catch(() => null);
  if (!form) return { ok: false, error: "Could not read the upload", status: 400 };

  const file = form.get("file");
  if (!(file instanceof File)) {
    return { ok: false, error: "Choose an image to upload", status: 400 };
  }
  if (file.size === 0) {
    return { ok: false, error: "That file is empty", status: 400 };
  }
  if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
    return { ok: false, error: tooLargeMessage(), status: 413 };
  }

  // The filename is deliberately never read — not for the extension, not to name the blob.
  // `sniffImageFormat()` decides the format from the bytes.
  return { ok: true, bytes: await file.arrayBuffer() };
}

function tooLargeMessage(): string {
  return `That image is larger than ${Math.round(MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024))} MB`;
}

/**
 * One place where an `UploadFailure` becomes a status and a sentence a person can act on.
 *
 * `UNSUPPORTED_TYPE` and `CORRUPT` are kept distinct for the same reason the scanner's five
 * refusals are: "that is not an image we accept" tells an organizer to export a PNG, while
 * "we could not read it" tells them the file itself is damaged. Collapsing them sends someone
 * hunting for the wrong problem.
 */
export function uploadFailureResponse(reason: UploadFailure): Response {
  switch (reason) {
    case "NOT_CONFIGURED":
      return apiError(
        "Image upload is not configured on this deployment. Paste an image URL instead.",
        503
      );
    case "TOO_LARGE":
      return apiError(tooLargeMessage(), 413);
    case "UNSUPPORTED_TYPE":
      return apiError("That file is not a PNG, JPEG or WebP image", 415);
    case "TYPE_MISMATCH":
    case "BAD_FILE_NAME":
      // Both unreachable on the branding routes — the filename is never read there, not for the
      // extension and not to name the blob — but the union is shared, and an exhaustive switch is
      // what keeps a new member from silently falling through to a 500 on a route that grows one.
      return apiError("That file's name or contents are not acceptable", 415);
    case "CORRUPT":
      return apiError("That image could not be read. Try exporting it again.", 400);
    case "WRITE_FAILED":
      return apiError("Could not store the image. Try again.", 502);
  }
}
