import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { isBlobConfigured } from "@/lib/blob";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { ALLOWED_FILE_EXTENSIONS, MAX_FILE_BYTES } from "@/lib/registration-forms";
import {
  storeRegistrationFile,
  type StoreRegistrationFileFailure,
} from "@/lib/registration-uploads";
import { originAllowed } from "@/lib/upload-origin";
import type { FileAnswer } from "@/lib/registration-forms";

/**
 * POST /api/checkout/upload — an attendee attaches a file to a registration `FILE` answer.
 *
 * **Public and unauthenticated**, because attendees have no accounts (BLUEPRINT §2) — the same
 * posture as `/api/checkout/hold` next door, and like that route it spends a billed resource
 * before any money changes hands. `src/lib/registration-uploads.ts` carries the full argument for
 * why the gate is shaped the way it is, including why the obvious "require a live hold" is not
 * reachable: the answers are validated *before* the hold exists.
 *
 * This handler parses, rate-limits, delegates and shapes. No `prisma` import, by the same rule
 * `/api/checkout/hold` follows.
 *
 * **The response is not trusted when it comes back.** It returns a `FileAnswer` the client posts
 * to `/api/checkout/hold`, where `FIELD_VALIDATORS.FILE` re-validates every part of it. A caller
 * who edits the URL, the size or the name in between is checked by exactly the schema that checks
 * a hand-written payload — this endpoint's output is a convenience, never a credential.
 */

export const dynamic = "force-dynamic";

/**
 * Per IP, per minute. Tighter than the app default of 10 and tighter than `/hold`'s 6.
 *
 * The upload fires once per press of Pay, not once per file pick, so a real attendee submitting a
 * two-attachment form and retrying a failed payment uses a handful. Anything beyond that is not a
 * person filling in a form.
 */
const UPLOAD_RATE_LIMIT = 5;
const UPLOAD_RATE_WINDOW_MS = 60_000;

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  // 1. Origin. Multipart is a *simple* content type, so a cross-site HTML form can POST here with
  //    no preflight to refuse it — and unlike the branding routes there is no `SameSite` cookie
  //    behind this to fall back on. See `src/lib/upload-origin.ts`.
  if (!originAllowed(req)) {
    return apiError("Cross-origin uploads are not allowed", 403);
  }

  if (!isBlobConfigured()) {
    return apiError("File uploads are not configured on this deployment.", 503);
  }

  // 2. A cheap pre-gate, not the guard. `req.formData()` buffers the whole body before any part
  //    is inspectable, so this refuses an obviously oversized request before we pay for that.
  //    It is caller-supplied and can lie; `uploadRegistrationFile()` re-measures and is the
  //    authority. 64 KB of slack covers the multipart framing around a file at exactly the cap.
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_FILE_BYTES + 64 * 1024) {
    return apiError(tooLargeMessage(), 413);
  }

  // 3. The caller. Keyed on IP alone — there is no account and no order yet to key on.
  const allowed = await rateLimitAsync(
    `reg-upload:${getClientIp(req)}`,
    UPLOAD_RATE_LIMIT,
    UPLOAD_RATE_WINDOW_MS
  );
  if (!allowed) return apiError("Too many uploads. Try again in a minute.", 429);

  const form = await req.formData().catch(() => null);
  if (!form) return apiError("Could not read the upload", 400);

  const eventId = form.get("eventId");
  const fieldId = form.get("fieldId");
  if (typeof eventId !== "string" || typeof fieldId !== "string" || !eventId || !fieldId) {
    return apiError("Missing eventId or fieldId", 400);
  }

  const file = form.get("file");
  if (!(file instanceof File)) return apiError("Choose a file to upload", 400);
  if (file.size === 0) return apiError("That file is empty", 400);
  if (file.size > MAX_FILE_BYTES) return apiError(tooLargeMessage(), 413);

  // 4. Everything real. The event/field gate and the storage write both live in `src/lib/`.
  const result = await storeRegistrationFile({
    eventId,
    fieldId,
    fileName: file.name,
    bytes: await file.arrayBuffer(),
  });
  if (!result.ok) return refusalResponse(result.reason);

  return apiOk<FileAnswer>(result.answer);
});

function tooLargeMessage(): string {
  return `That file is larger than ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB`;
}

/**
 * One place where a refusal becomes a status and a sentence an attendee can act on.
 *
 * `UNSUPPORTED_TYPE` and `TYPE_MISMATCH` are kept apart for the same reason the scanner's five
 * refusals are: "we do not accept this kind of file" and "this file is not what its name claims"
 * lead to completely different next actions, and collapsing them sends somebody hunting for the
 * wrong problem.
 *
 * The two `*_UNAVAILABLE` reasons are deliberately vague, and that is not laziness — this
 * endpoint is anonymous, so a specific message ("no such field") would let a caller walk ids and
 * map out draft events. `registration-uploads.ts` explains it at the point the decision is made.
 */
function refusalResponse(reason: StoreRegistrationFileFailure): Response {
  switch (reason) {
    case "NOT_CONFIGURED":
      return apiError("File uploads are not configured on this deployment.", 503);
    case "TOO_LARGE":
      return apiError(tooLargeMessage(), 413);
    case "UNSUPPORTED_TYPE":
      return apiError("That file type is not accepted", 415);
    case "TYPE_MISMATCH":
      return apiError("That file's contents do not match its extension", 415);
    case "BAD_FILE_NAME":
      return apiError(
        `That file's name is not usable. Rename it to something simple ending in one of: ${ALLOWED_FILE_EXTENSIONS.join(", ")}`,
        400
      );
    case "CORRUPT":
      return apiError("That file could not be read. Try exporting it again.", 400);
    case "WRITE_FAILED":
      return apiError("Could not store the file. Try again.", 502);
    case "EVENT_UNAVAILABLE":
    case "FIELD_UNAVAILABLE":
      return apiError("This form is no longer accepting uploads", 404);
    case "EVENT_ENDED":
      return apiError("This event has ended", 410);
  }
}
