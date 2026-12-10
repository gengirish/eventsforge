import "server-only";
import { prisma } from "@/lib/prisma";
import { readWhatsAppFlag } from "@/lib/omnly/config";
import { recordOperatorAction, type OperatorAudit } from "@/lib/operator-log";
import { SEEDED_PLATFORM_FEE } from "@/lib/platform-fees";
import {
  resolveWhatsAppSwitch,
  type WhatsAppSwitch,
  type WhatsAppSwitchView,
} from "@/lib/whatsapp-switch-rules";

export type { WhatsAppSwitchView };

/**
 * The WhatsApp switches — the database half. The rule itself is `resolveWhatsAppSwitch()` in
 * src/lib/whatsapp-switch-rules.ts; this module loads its inputs and writes the operator's two.
 *
 * **`loadWhatsAppSwitch()` is the only way the outbox asks "may this org send?"** — at enqueue, at
 * a resend, for a fan-out job, and again per row at dispatch, so switching any gate off stops what
 * is already queued rather than only what comes next (the outbox's rule 3, widened from the env
 * flag to all four gates). Do not read `Organization.whatsappEnabled` anywhere else: a second
 * reader is how the settings card says "on" while the dispatcher skips every row.
 *
 * The organizer's own switch is written by `PUT /api/org` (OWNER) and logs nothing; it is their
 * setting, not an operator action. The operator's two are written here, each in one transaction
 * with its `OperatorAction` row, and a write that restates what is stored changes and logs nothing.
 */

type Env = Readonly<Record<string, string | undefined>>;

const SINGLETON_ID = "default";

/**
 * Per-run memo, so a dispatch of 500 rows across three orgs reads the platform row once and each
 * org once. Create one per dispatcher run and never keep it longer: a switch flipped mid-run must
 * apply from the next run at the latest.
 */
export type WhatsAppSwitchCache = {
  platform?: boolean;
  orgs: Map<string, WhatsAppSwitch>;
};

export function newWhatsAppSwitchCache(): WhatsAppSwitchCache {
  return { orgs: new Map() };
}

export type PlatformWhatsApp = { enabled: boolean; updatedAt: Date | null };

/**
 * The operator's platform switch. **A missing singleton row reads as off**, and logs: it is the
 * cautious reading of a channel that costs money per message, the same posture
 * `readWhatsAppFlag()` takes with an ambiguous env value. (`getPlatformFee()` falls back the
 * other way, because refusing a sale costs more than a default fee; a missed WhatsApp does not.)
 * `POST /api/admin/whatsapp {scope:"PLATFORM"}` upserts, so it also repairs the row.
 */
export async function getPlatformWhatsApp(): Promise<PlatformWhatsApp> {
  const row = await prisma.platformSetting.findUnique({
    where: { id: SINGLETON_ID },
    select: { whatsappEnabled: true, updatedAt: true },
  });
  if (!row) {
    console.error(
      "[whatsapp-switch] PlatformSetting row 'default' is missing; WhatsApp reads as off. " +
        "Re-create it with POST /api/admin/whatsapp {scope:'PLATFORM', enabled:true}."
    );
    return { enabled: false, updatedAt: null };
  }
  return { enabled: row.whatsappEnabled, updatedAt: row.updatedAt };
}

/** Whether the deployment and the platform both allow WhatsApp — the org-independent gates. */
export async function loadPlatformGates(
  deps: { env?: Env; cache?: WhatsAppSwitchCache } = {}
): Promise<WhatsAppSwitch> {
  const deploymentEnabled = readWhatsAppFlag(deps.env).enabled;
  // The env gate is decided without a query, so a deployment with WhatsApp off (every bare clone,
  // CI's bare job) never reads the switch rows at all.
  if (!deploymentEnabled) return resolveWhatsAppSwitch({ deploymentEnabled, platformEnabled: false, org: null });
  let platformEnabled = deps.cache?.platform;
  if (platformEnabled === undefined) {
    platformEnabled = (await getPlatformWhatsApp()).enabled;
    if (deps.cache) deps.cache.platform = platformEnabled;
  }
  if (!platformEnabled) return resolveWhatsAppSwitch({ deploymentEnabled, platformEnabled, org: null });
  return { enabled: true, offBy: null };
}

/** Every gate, for one organization. Never throws past a failed query — the caller's try decides. */
export async function loadWhatsAppSwitch(
  orgId: string,
  deps: { env?: Env; cache?: WhatsAppSwitchCache } = {}
): Promise<WhatsAppSwitch> {
  const cached = deps.cache?.orgs.get(orgId);
  if (cached) return cached;

  const platform = await loadPlatformGates(deps);
  let result: WhatsAppSwitch;
  if (!platform.enabled) {
    result = platform;
  } else {
    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      select: { whatsappEnabled: true, whatsappBlocked: true },
    });
    result = resolveWhatsAppSwitch({ deploymentEnabled: true, platformEnabled: true, org });
  }
  deps.cache?.orgs.set(orgId, result);
  return result;
}

/**
 * Operator only. Upserts (a missing singleton row is re-created with the seeded fee, which is
 * what `getPlatformFee()` was already falling back to). Restating the current value changes and
 * logs nothing; re-creating a missing row is always a change.
 */
export async function setPlatformWhatsApp(
  enabled: boolean,
  audit: OperatorAudit
): Promise<PlatformWhatsApp & { changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    const before = await tx.platformSetting.findUnique({
      where: { id: SINGLETON_ID },
      select: { whatsappEnabled: true, updatedAt: true },
    });
    if (before && before.whatsappEnabled === enabled) {
      return { enabled, updatedAt: before.updatedAt, changed: false };
    }
    const row = await tx.platformSetting.upsert({
      where: { id: SINGLETON_ID },
      create: {
        id: SINGLETON_ID,
        gatewayFeeBps: SEEDED_PLATFORM_FEE.bps,
        gatewayFeeFlatPaise: SEEDED_PLATFORM_FEE.flatPaise,
        whatsappEnabled: enabled,
      },
      update: { whatsappEnabled: enabled },
      select: { whatsappEnabled: true, updatedAt: true },
    });
    await recordOperatorAction(tx, audit, {
      kind: "WHATSAPP_PLATFORM_SET",
      org: null,
      before: before ? { enabled: before.whatsappEnabled } : null,
      after: { enabled: row.whatsappEnabled },
    });
    return { enabled: row.whatsappEnabled, updatedAt: row.updatedAt, changed: true };
  });
}

/**
 * Operator only: block (or unblock) one organization's WhatsApp. Writes `whatsappBlocked`, never
 * the organizer's own `whatsappEnabled` — unblocking returns the org to whatever its owner chose.
 * `null` when the org does not exist.
 */
export async function setOrgWhatsAppBlock(
  orgId: string,
  blocked: boolean,
  audit: OperatorAudit
): Promise<{ changed: boolean } | null> {
  const current = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, slug: true, whatsappBlocked: true },
  });
  if (!current) return null;
  if (current.whatsappBlocked === blocked) return { changed: false };

  await prisma.$transaction(async (tx) => {
    await tx.organization.update({ where: { id: orgId }, data: { whatsappBlocked: blocked } });
    await recordOperatorAction(tx, audit, {
      kind: "WHATSAPP_ORG_BLOCK_SET",
      org: { id: current.id, slug: current.slug },
      before: { blocked: current.whatsappBlocked },
      after: { blocked },
    });
  });
  return { changed: true };
}

export async function loadWhatsAppSwitchView(
  org: { whatsappEnabled: boolean; whatsappBlocked: boolean },
  env?: Env
): Promise<WhatsAppSwitchView> {
  const deploymentEnabled = readWhatsAppFlag(env).enabled;
  const platformEnabled = (await getPlatformWhatsApp()).enabled;
  return {
    deploymentEnabled,
    platformEnabled,
    orgEnabled: org.whatsappEnabled,
    orgBlocked: org.whatsappBlocked,
    ...resolveWhatsAppSwitch({ deploymentEnabled, platformEnabled, org }),
  };
}
