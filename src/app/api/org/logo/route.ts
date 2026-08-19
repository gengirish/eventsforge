import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { isBlobConfigured, uploadBrandImage } from "@/lib/blob";
import { readUploadedImage, uploadFailureResponse } from "@/app/api/org/_upload";
import type { UploadedImageDto } from "@/app/api/_dto";

/**
 * POST /api/org/logo — upload an organizer logo. OWNER only.
 *
 * **The role floor matches `PUT /api/org`** (OWNER), which is the route that actually persists
 * the URL. Any looser and a MANAGER could burn blob storage producing a URL they have no way to
 * save; any tighter and an OWNER could not use a field they own.
 *
 * This route does not write to the database. It returns a URL, and the organizer's next `PUT
 * /api/org` is what stores it — the field is still free text and still editable, so a logo is
 * saved by exactly the code path that saved a pasted URL before this route existed.
 *
 * Sibling: `POST /api/org/event-banner`. Two routes rather than one switching on a body field,
 * so `grep -rn "requireRole" src/app/api/` keeps naming a single literal floor per handler —
 * the enumeration property `src/lib/auth.ts` claims. Both live under `/api/org` because the
 * *asset* is org-scoped: an event banner is uploaded before the event exists (the create form
 * and the edit form are one component), so there is no event id to key a route on.
 */

const LOGO_UPLOAD_LIMIT = 10;
const LOGO_UPLOAD_WINDOW_MS = 60_000;

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  if (!isBlobConfigured()) {
    return apiError(
      "Image upload is not configured on this deployment. Paste an image URL instead.",
      503
    );
  }

  // Keyed on the admin, not the IP: this is authenticated and role-gated, and an office behind
  // one NAT should not share a bucket. The harm being limited is billed blob storage.
  const allowed = await rateLimitAsync(
    `logo-upload:${session.adminId}:${getClientIp(req)}`,
    LOGO_UPLOAD_LIMIT,
    LOGO_UPLOAD_WINDOW_MS
  );
  if (!allowed) return apiError("Too many uploads. Try again in a minute.", 429);

  const read = await readUploadedImage(req);
  if (!read.ok) return apiError(read.error, read.status);

  const result = await uploadBrandImage({
    orgId: session.orgId,
    kind: "org-logo",
    bytes: read.bytes,
  });
  if (!result.ok) return uploadFailureResponse(result.reason);

  return apiOk<UploadedImageDto>({
    url: result.url,
    contentType: result.contentType,
    width: result.width,
    height: result.height,
  });
});
