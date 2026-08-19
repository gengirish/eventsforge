import type { NextRequest } from "next/server";
import { apiError } from "@/lib/auth";
import { MAX_IMAGE_UPLOAD_BYTES } from "@/lib/constants";
import type { UploadFailure } from "@/lib/blob";
import { siteUrl } from "@/lib/site-url";

/**
 * The multipart half of `POST /api/org/logo` and `POST /api/org/event-banner`.
 *
 * Shared rather than duplicated because both routes read the same one-field body and translate
 * the same failure enum — but the `requireRole()` floors stay in the handlers, one literal
 * each, so the authorization boundary is still enumerable by grep.
 *
 * Not a route: Next only treats `route.ts` / `page.tsx` as routes, and `_dto.ts` next door is
 * the existing precedent for a shared module living under `src/app/api`.
 */

type ReadResult =
  | { ok: true; bytes: ArrayBuffer }
  | { ok: false; error: string; status: number };

/**
 * **Multipart is the first thing this app accepts that does not get a CORS preflight.**
 *
 * Every other mutation goes through `api-client.ts`, which sends `content-type:
 * application/json` — a non-simple content type, so the browser must preflight and a
 * cross-origin page cannot POST to it at all. `multipart/form-data` is one of the three *simple*
 * content types: a plain HTML form on any site can submit it to us directly, with the user's
 * cookies attached and no preflight to refuse it.
 *
 * Clerk's session cookie is `SameSite=Lax`, which already blocks that. But that is a default of
 * somebody else's library defending an endpoint we own, and nothing in this repo asserts it. The
 * attack it would allow is not catastrophic — the response is opaque cross-origin, so an
 * attacker gets an upload billed to us and cannot read the URL back — but the fix is one
 * comparison, so there is no reason to rely on the cookie alone.
 *
 * A missing `Origin` is allowed: same-origin `fetch` in some browsers omits it, and every
 * non-browser caller (curl, a test) has no reason to send one. A *present and wrong* origin is
 * the only case that is refused, which is exactly the cross-site form POST.
 *
 * **Compared against the request's own `Host`, not against `siteUrl()`.** Both are correct in
 * production, but `NEXT_PUBLIC_APP_URL` names one canonical host and every preview deployment
 * answers on a different `eventsforge-<hash>.vercel.app` — so checking against `siteUrl()` would
 * refuse every upload on every preview, which is precisely where this gets exercised before it
 * ships. `Host` is set by the browser to the host it is talking to, so a page on `attacker.com`
 * posting here still sends our host and its own origin, and the mismatch is caught.
 */
function originAllowed(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = req.headers.get("host");
  try {
    const originHost = new URL(origin).host;
    if (host && originHost === host) return true;
    // Falls back to the configured canonical host, which covers a proxy that rewrites Host.
    return originHost === new URL(siteUrl()).host;
  } catch {
    return false;
  }
}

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
    case "CORRUPT":
      return apiError("That image could not be read. Try exporting it again.", 400);
    case "WRITE_FAILED":
      return apiError("Could not store the image. Try again.", 502);
  }
}
