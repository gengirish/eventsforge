import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import {
  GATEWAY_RETIRED_CODE,
  GATEWAY_RETIRED_MESSAGE,
  SAME_VPA_CODE,
  SAME_VPA_MESSAGE,
  firstIssueMessage,
  nullable,
  orgUpdateSchema,
  sameVpa,
} from "@/lib/validations";
import { toOrgDto, type OrgDto } from "@/app/api/_dto";
import { loadRazorpayConnectDto } from "@/lib/razorpay-connect-dto";
import { planLimitResponse } from "@/app/api/_plan";
import { paymentModeRefusal } from "@/lib/plans";

/**
 * GET  /api/org — the caller's organization. Any admin; finance fields OWNER-only.
 * PUT  /api/org — OWNER only.
 *
 * There is no `:id`. The organization is whichever one the session belongs to, so there is
 * no parameter for a caller to tamper with (BLUEPRINT.md §3.1).
 */

export const GET = withApiErrors(async (): Promise<Response> => {
  const session = await requireRole("SCANNER"); // floor: any admin may read the profile

  const org = await prisma.organization.findUnique({
    where: { id: session.orgId },
  });
  if (!org) return apiError("Organization not found", 404);

  return apiOk<OrgDto>(
    toOrgDto(
      org,
      session.role === "OWNER",
      await loadRazorpayConnectDto(session.orgId, session.role === "OWNER")
    )
  );
});

export const PUT = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const raw = await req.json().catch(() => null);
  const parsed = orgUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    // The same-VPA refusal is a confirmation the client can give, not a malformed body, so it
    // answers like the handler check below rather than as a generic 400.
    if (parsed.error.issues.some((i) => i.code === "custom" && i.path[0] === "acknowledgeSameVpa")) {
      return sameVpaResponse();
    }
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  // QA D4: payout and collection UPI ids may be equal only on purpose. The schema refine covers a
  // body carrying both; this covers a body carrying one, with the stored value standing in for
  // the other. Stored values are never rewritten here — an org that already holds equal values
  // is asked to confirm on its next save, nothing more.
  if (input.acknowledgeSameVpa !== true && (input.payoutVpa !== undefined || input.collectionVpa !== undefined)) {
    const stored = await prisma.organization.findUnique({
      where: { id: session.orgId },
      select: { payoutVpa: true, collectionVpa: true },
    });
    const payout = input.payoutVpa !== undefined ? input.payoutVpa : stored?.payoutVpa;
    const collection = input.collectionVpa !== undefined ? input.collectionVpa : stored?.collectionVpa;
    if (sameVpa(payout, collection)) return sameVpaResponse();
  }

  // GATEWAY (IntelliForge's own Razorpay account) was retired for new choices on 2026-12-04. The
  // data migration moved every org default off it, so there is no "unchanged" value to tolerate.
  if (input.defaultPaymentMode === "GATEWAY") {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, code: GATEWAY_RETIRED_CODE, error: GATEWAY_RETIRED_MESSAGE },
      { status: 409 }
    );
  }

  // Plan limit: choosing Razorpay Connect as the default rail. Only a *change* is checked — the
  // settings form sends its whole field set, so an org downgraded while defaulting to Connect
  // must still be able to save its other settings.
  if (input.defaultPaymentMode === "RAZORPAY_CONNECT") {
    const current = await prisma.organization.findUnique({
      where: { id: session.orgId },
      select: { plan: true, defaultPaymentMode: true },
    });
    if (current && current.defaultPaymentMode !== "RAZORPAY_CONNECT") {
      const refusal = paymentModeRefusal(current.plan, "RAZORPAY_CONNECT");
      if (refusal) return planLimitResponse(refusal);
    }
  }

  // `slug` is absent on purpose: it has its own route, `PUT /api/org/slug` (QA D10), which
  // records the old slug so its links keep redirecting. This form sends its whole field set on
  // every save, and a slug change must never ride along with an unrelated edit.
  //
  // `payoutVpa` and `collectionVpa` are written from two *different* input fields
  // (`input.payoutVpa`, `input.collectionVpa`) into two *different* columns, and that is the
  // whole of what keeps this handler from ever crossing them — there is no shared "vpa"
  // variable here for a future edit to accidentally reuse on both sides. `payoutVpa` is where
  // WE pay the organizer (OWNER-only, never published); `collectionVpa` is where BUYERS pay
  // the organizer (printed on the public checkout page). See the schema note on
  // `Organization.collectionVpa` and the comment on `collectionVpa` in `orgUpdateSchema`.
  const org = await prisma.organization.update({
    where: { id: session.orgId },
    data: {
      name: input.name,
      about: nullable(input.about),
      logoUrl: nullable(input.logoUrl),
      website: nullable(input.website),
      supportEmail: nullable(input.supportEmail),
      supportPhone: nullable(input.supportPhone),
      // The organizer's private WhatsApp number; its own column, never `supportPhone` (public).
      notificationPhone: nullable(input.notificationPhone),
      feeBearer: input.feeBearer,
      // The take rate. Changing it affects **new orders only** — every existing Order carries
      // platformFeeBpsSnapshot and feeBearerSnapshot, and CLAUDE.md forbids recomputing a
      // historical fee from current settings.
      platformFeeBps: input.platformFeeBps,
      platformFeeFlatPaise: input.platformFeeFlatPaise,
      payoutAccountName: nullable(input.payoutAccountName),
      payoutAccountLast4: nullable(input.payoutAccountLast4),
      payoutIfsc: nullable(input.payoutIfsc),
      payoutVpa: nullable(input.payoutVpa),
      collectionVpa: nullable(input.collectionVpa),
      collectionVpaName: nullable(input.collectionVpaName),
      // RAZORPAY_CONNECT is accepted here without a live connection: this only seeds the rail
      // for events created later (always DRAFT). The invariant is enforced where it bites, at
      // publish in PATCH /api/events/[id], so an org can pick its default before connecting.
      defaultPaymentMode: input.defaultPaymentMode,
      // Independent of payoutVpa/collectionVpa above — its own column, its own input field,
      // never sharing a variable with either. See the comment on `brandColor` in
      // `orgUpdateSchema` (src/lib/validations.ts).
      brandColor: nullable(input.brandColor),
    },
  });

  return apiOk<OrgDto>(toOrgDto(org, true, await loadRazorpayConnectDto(session.orgId, true)));
});

function sameVpaResponse(): Response {
  return NextResponse.json<ApiResponse<never>>(
    { success: false, code: SAME_VPA_CODE, error: SAME_VPA_MESSAGE },
    { status: 409 }
  );
}
