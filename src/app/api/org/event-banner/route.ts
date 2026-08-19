import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import { isBlobConfigured, uploadBrandImage } from "@/lib/blob";
import { readUploadedImage, uploadFailureResponse } from "@/app/api/org/_upload";
import type { UploadedImageDto } from "@/app/api/_dto";

/**
 * POST /api/org/event-banner — upload an event banner. MANAGER+.
 *
 * **The role floor matches the routes that persist the URL** — `POST /api/events` and
 * `PATCH /api/events/[id]` are both MANAGER — for the reason its sibling `logo/route.ts`
 * gives: an upload nobody can save is wasted storage, and an upload someone should not be able
 * to save is a hole.
 *
 * **It lives under `/api/org`, not `/api/events/[id]`, because there is no event id yet.**
 * `event-form.tsx` is one component for create *and* edit; on create the banner is chosen
 * before the event row exists, so an id-scoped route is unusable in half the flow. The blob is
 * org-scoped anyway. A route at `/api/events/banner` would have worked too, but it would
 * shadow `/api/events/[id]` for the literal id "banner" — harmless with cuids, and still a
 * twenty-minute confusion for whoever meets it next.
 *
 * Two buckets, and the hourly one is the one that matters: 20/min with no ceiling above it is
 * several GB a day of billed storage per organization. The per-minute limit is sized for a
 * person working through a backlog of events in one sitting; the per-hour limit is what stops
 * that being unbounded.
 */

const BANNER_UPLOAD_LIMIT = 20;
const BANNER_UPLOAD_WINDOW_MS = 60_000;
const BANNER_HOURLY_LIMIT = 60;
const BANNER_HOURLY_WINDOW_MS = 3_600_000;

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("MANAGER");

  if (!isBlobConfigured()) {
    return apiError(
      "Image upload is not configured on this deployment. Paste an image URL instead.",
      503
    );
  }

  const allowed = await rateLimitAsync(
    `banner-upload:${session.adminId}:${getClientIp(req)}`,
    BANNER_UPLOAD_LIMIT,
    BANNER_UPLOAD_WINDOW_MS
  );
  if (!allowed) return apiError("Too many uploads. Try again in a minute.", 429);

  // Org-wide, so several admins cannot each spend the per-admin budget against one bill.
  const withinHourly = await rateLimitAsync(
    `banner-upload-hour:${session.orgId}`,
    BANNER_HOURLY_LIMIT,
    BANNER_HOURLY_WINDOW_MS
  );
  if (!withinHourly) return apiError("Too many uploads this hour. Try again later.", 429);

  const read = await readUploadedImage(req);
  if (!read.ok) return apiError(read.error, read.status);

  const result = await uploadBrandImage({
    orgId: session.orgId,
    kind: "event-banner",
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
