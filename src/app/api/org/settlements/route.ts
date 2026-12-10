import type { NextRequest } from "next/server";
import { apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { loadSettlements } from "@/lib/settlements";

/**
 * GET /api/org/settlements — OWNER. The organizer's own payout history, read-only.
 *
 * OWNER rather than MANAGER, matching `GET /api/org`'s finance block and `/dashboard/billing`:
 * this carries the organization's whole revenue position, which is not something a MANAGER who
 * runs the door needs.
 *
 * There is no write path here on purpose (PLAN-SETTLEMENT.md D1). Cutting and settling are
 * `ADMIN_SECRET` actions, because an organizer marking their own payout SETTLED is an assertion
 * about money they are the interested party in.
 */

export type OrgSettlementDto = {
  id: string;
  reference: string;
  eventId: string;
  eventTitle: string;
  status: string;
  grossPaise: number;
  platformFeePaise: number;
  feeGstPaise: number;
  gatewayFeePaise: number;
  refundedPaise: number;
  netPaise: number;
  utrReference: string | null;
  settledAt: string | null;
  notes: string | null;
  createdAt: string;
  orderCount: number;
};

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const eventId = req.nextUrl.searchParams.get("eventId")?.trim() || undefined;
  const takeRaw = Number(req.nextUrl.searchParams.get("take"));
  const take = Number.isFinite(takeRaw) && takeRaw > 0 ? Math.floor(takeRaw) : undefined;

  const rows = await loadSettlements(session.orgId, { eventId, take });

  const response = apiOk<OrgSettlementDto[]>(
    rows.map((s) => ({
      id: s.id,
      reference: s.reference,
      eventId: s.eventId,
      eventTitle: s.eventTitle,
      status: s.status,
      grossPaise: s.grossPaise,
      platformFeePaise: s.platformFeePaise,
      feeGstPaise: s.feeGstPaise,
      gatewayFeePaise: s.gatewayFeePaise,
      refundedPaise: s.refundedPaise,
      netPaise: s.netPaise,
      utrReference: s.utrReference,
      settledAt: s.settledAt?.toISOString() ?? null,
      notes: s.notes,
      createdAt: s.createdAt.toISOString(),
      orderCount: s.orderCount,
    }))
  );

  // An organization's full revenue position. Never a shared cache, and not retained by the
  // browser either — same posture as the whatsapp-forward route's response.
  response.headers.set("cache-control", "no-store, private");
  return response;
});
