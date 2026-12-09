import type { NextRequest } from "next/server";
import { apiError, apiOk, withApiErrors } from "@/lib/auth";
import { readWhatsAppFlag } from "@/lib/omnly/config";
import { reasonRefusal, requireOperator } from "@/lib/operators";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimitAsync } from "@/lib/rate-limit";
import {
  getPlatformWhatsApp,
  loadWhatsAppSwitchView,
  setOrgWhatsAppBlock,
  setPlatformWhatsApp,
  type WhatsAppSwitchView,
} from "@/lib/whatsapp-switch";
import { firstIssueMessage, whatsappSwitchSetSchema } from "@/lib/validations";

/**
 * The WhatsApp switches the operator holds: the platform switch, and a block per organization.
 * Operator only (`requireOperator`: the /admin console, or `ADMIN_SECRET` over curl). Every change
 * is logged in `OperatorAction`; restating the current value logs nothing.
 *
 *   # read: the deployment and platform state, the orgs that turned WhatsApp on, and every block
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" https://www.eventsforge.app/api/admin/whatsapp
 *   curl -H "Authorization: Bearer $ADMIN_SECRET" "https://www.eventsforge.app/api/admin/whatsapp?orgSlug=some-run-club"
 *
 *   # pause (or resume) WhatsApp for every organization — takes effect at the next enqueue and
 *   # the next dispatch, no redeploy
 *   curl -X POST ... -d '{"scope":"PLATFORM","enabled":false}'
 *   # block one organization, whatever its owner has chosen; unblock returns it to that choice
 *   curl -X POST ... -d '{"scope":"ORG","orgSlug":"some-run-club","blocked":true}'
 *
 * **There is no way here to turn an organization's WhatsApp *on*.** That is the organizer's own
 * switch (`PUT /api/org` `whatsappEnabled`, OWNER) and it starts off. Sending on an organizer's
 * behalf is their decision; the operator can only stop it.
 *
 * `WHATSAPP_NOTIFICATIONS_ENABLED` is the ceiling above both: with it off, nothing sends whatever
 * this route stores, and `deploymentEnabled: false` says so rather than letting the console show a
 * green platform switch over a dead channel.
 */

export type WhatsAppOrgRow = { orgId: string; slug: string; name: string; enabled: boolean; blocked: boolean };

export type WhatsAppAdminDto = {
  deploymentEnabled: boolean;
  platform: { enabled: boolean; updatedAt: string | null };
  /** Present when the request named an org: every gate for it, and the verdict. */
  org: ({ orgId: string; slug: string } & WhatsAppSwitchView) | null;
  /** Present when the request named no org: orgs that switched WhatsApp on, or are blocked. */
  orgs: WhatsAppOrgRow[] | null;
};

const ORG_LIST_LIMIT = 500;

async function buildDto(orgRef: { orgId?: string; orgSlug?: string } | null): Promise<WhatsAppAdminDto | null> {
  const platform = await getPlatformWhatsApp();
  const base = {
    deploymentEnabled: readWhatsAppFlag().enabled,
    platform: { enabled: platform.enabled, updatedAt: platform.updatedAt?.toISOString() ?? null },
  };

  if (orgRef) {
    const org = await prisma.organization.findUnique({
      where: orgRef.orgId ? { id: orgRef.orgId } : { slug: orgRef.orgSlug },
      select: { id: true, slug: true, whatsappEnabled: true, whatsappBlocked: true },
    });
    if (!org) return null;
    return { ...base, org: { orgId: org.id, slug: org.slug, ...(await loadWhatsAppSwitchView(org)) }, orgs: null };
  }

  const rows = await prisma.organization.findMany({
    where: { OR: [{ whatsappEnabled: true }, { whatsappBlocked: true }] },
    select: { id: true, slug: true, name: true, whatsappEnabled: true, whatsappBlocked: true },
    orderBy: { slug: "asc" },
    take: ORG_LIST_LIMIT,
  });
  return {
    ...base,
    org: null,
    orgs: rows.map((r) => ({ orgId: r.id, slug: r.slug, name: r.name, enabled: r.whatsappEnabled, blocked: r.whatsappBlocked })),
  };
}

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  await requireOperator(req);

  const params = req.nextUrl.searchParams;
  const orgId = params.get("orgId")?.trim() || undefined;
  const orgSlug = params.get("orgSlug")?.trim() || undefined;
  if (orgId && orgSlug) return apiError("Name the organization by orgId or orgSlug, not both", 400);

  const dto = await buildDto(orgId || orgSlug ? { orgId, orgSlug } : null);
  if (!dto) return apiError("Organization not found", 404);
  return apiOk<WhatsAppAdminDto>(dto);
});

export const POST = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const operator = await requireOperator(req);

  if (!(await rateLimitAsync(`admin-whatsapp:${getClientIp(req)}`, 30, 60_000))) {
    return apiError("Too many requests", 429);
  }

  const raw = await req.json().catch(() => null);
  const parsed = whatsappSwitchSetSchema.safeParse(raw);
  if (!parsed.success) return apiError(firstIssueMessage(parsed.error), 400);
  const input = parsed.data;
  const noReason = reasonRefusal(operator, input.reason);
  if (noReason) return apiError(noReason, 400);
  const audit = { operator, reason: input.reason };

  if (input.scope === "PLATFORM") {
    await setPlatformWhatsApp(input.enabled, audit);
    return apiOk<WhatsAppAdminDto>((await buildDto(null))!);
  }

  const org = await prisma.organization.findUnique({
    where: input.orgId ? { id: input.orgId } : { slug: input.orgSlug },
    select: { id: true },
  });
  if (!org) return apiError("Organization not found", 404);

  await setOrgWhatsAppBlock(org.id, input.blocked, audit);
  const dto = await buildDto({ orgId: org.id });
  if (!dto) return apiError("Organization not found", 404);
  return apiOk<WhatsAppAdminDto>(dto);
});
