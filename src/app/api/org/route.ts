import type { NextRequest } from "next/server";
import { apiError, apiOk, requireRole, withApiErrors } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { firstIssueMessage, nullable, orgUpdateSchema } from "@/lib/validations";
import { toOrgDto, type OrgDto } from "@/app/api/_dto";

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

  return apiOk<OrgDto>(toOrgDto(org, session.role === "OWNER"));
});

export const PUT = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("OWNER");

  const raw = await req.json().catch(() => null);
  const parsed = orgUpdateSchema.safeParse(raw);
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const input = parsed.data;

  // `slug` is absent on purpose: it is the /o/[orgSlug] URL and renaming it breaks every link
  // already shared. Changing it is a support action, not a settings toggle.
  const org = await prisma.organization.update({
    where: { id: session.orgId },
    data: {
      name: input.name,
      about: nullable(input.about),
      logoUrl: nullable(input.logoUrl),
      website: nullable(input.website),
      supportEmail: nullable(input.supportEmail),
      supportPhone: nullable(input.supportPhone),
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
    },
  });

  return apiOk<OrgDto>(toOrgDto(org, true));
});
