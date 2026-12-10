import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { NextResponse } from "next/server";
import type { ApiResponse } from "@/lib/api-response";
import {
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
import { paymentModeRefusal, resolveOrgLimits } from "@/lib/plans";
import { loadGatewayFee } from "@/lib/platform-fees";
import { loadWhatsAppSwitchView } from "@/lib/whatsapp-switch";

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

  const isOwner = session.role === "OWNER";
  const [razorpayConnect, gatewayFee, whatsapp] = await Promise.all([
    loadRazorpayConnectDto(session.orgId, isOwner),
    isOwner ? loadGatewayFee(session.orgId) : null,
    isOwner ? loadWhatsAppSwitchView(org) : null,
  ]);
  return apiOk<OrgDto>(toOrgDto(org, isOwner, razorpayConnect, gatewayFee, whatsapp));
});

export const PUT = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const raw = await req.json().catch(() => null);

  // The take rate is the platform operator's, not the organizer's (2026-12-06): an OWNER setting
  // their own rate is a self-granted discount. Refused out loud rather than stripped by the
  // schema, so a stale client or script learns the field no longer does anything here instead
  // of reading a 200 as "saved". The operator uses POST /api/admin/fees.
  if (raw && typeof raw === "object" && ("platformFeeBps" in raw || "platformFeeFlatPaise" in raw)) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, code: "FEE_OPERATOR_ONLY", error: "Platform fees are set by IntelliForge, not from organization settings." },
      { status: 403 }
    );
  }

  // GST rates are the operator's too (2026-12-09): an organizer zeroing their own GST is a tax
  // decision made by the interested party. Refused out loud, like the fee fields. The operator
  // uses POST /api/admin/gst.
  if (raw && typeof raw === "object" && ("ticketGstBps" in raw || "feeGstBps" in raw)) {
    return NextResponse.json<ApiResponse<never>>(
      { success: false, code: "GST_OPERATOR_ONLY", error: "GST rates are set by IntelliForge, not from organization settings." },
      { status: 403 }
    );
  }

  // The operator's block on this org's WhatsApp is not the organizer's to lift — refused out loud
  // for the same reason as the fee fields above. The owner's own switch is `whatsappEnabled`.
  if (raw && typeof raw === "object" && "whatsappBlocked" in raw) {
    return NextResponse.json<ApiResponse<never>>(
      {
        success: false,
        code: "WHATSAPP_OPERATOR_ONLY",
        error: "A block on WhatsApp is set by IntelliForge, not from organization settings.",
      },
      { status: 403 }
    );
  }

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

  // GATEWAY (IntelliForge's own Razorpay account) is a live choice again since 2026-12-06, so a
  // default on it is accepted like any other. It is in every plan; no check here.

  // Plan limit: choosing Razorpay Connect as the default rail. Only a *change* is checked — the
  // settings form sends its whole field set, so an org downgraded while defaulting to Connect
  // must still be able to save its other settings.
  if (input.defaultPaymentMode === "RAZORPAY_CONNECT") {
    const current = await prisma.organization.findUnique({
      where: { id: session.orgId },
      select: { plan: true, planOverrides: true, defaultPaymentMode: true },
    });
    if (current && current.defaultPaymentMode !== "RAZORPAY_CONNECT") {
      const refusal = paymentModeRefusal(resolveOrgLimits(current.plan, current.planOverrides), "RAZORPAY_CONNECT");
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
      // The owner's own WhatsApp switch. Never `whatsappBlocked` — that is refused above.
      whatsappEnabled: input.whatsappEnabled,
      // Who bears the platform fee stays the organizer's call. The *rate* is not written here at
      // all — see the FEE_OPERATOR_ONLY refusal above and src/lib/platform-fees.ts.
      feeBearer: input.feeBearer,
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

  const [razorpayConnect, gatewayFee, whatsapp] = await Promise.all([
    loadRazorpayConnectDto(session.orgId, true),
    loadGatewayFee(session.orgId),
    loadWhatsAppSwitchView(org),
  ]);
  return apiOk<OrgDto>(toOrgDto(org, true, razorpayConnect, gatewayFee, whatsapp));
});

function sameVpaResponse(): Response {
  return NextResponse.json<ApiResponse<never>>(
    { success: false, code: SAME_VPA_CODE, error: SAME_VPA_MESSAGE },
    { status: 409 }
  );
}
