import type { PaymentMode, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { recordOperatorAction, type OperatorAudit } from "@/lib/operator-log";

/**
 * The platform take rate on the GATEWAY rail, configured at two levels (owner's decision,
 * 2026-12-06, together with re-opening that rail):
 *
 *   PlatformSetting.gatewayFee*            the platform rate, one row, id = 'default'
 *   Organization.platformFee* (nullable)   a per-org OVERRIDE; NULL means "use the platform rate"
 *
 * **This module is the one definition of the effective rate.** Checkout prices with it, Billing
 * displays it and the admin route reports it, so the number an organizer reads and the number a
 * buyer is charged cannot come from two places.
 *
 * Both levels are written by the platform operator only (`POST /api/admin/fees`, behind
 * `requireAdminSecret()`), never by an organizer: `OWNER` is the organizer's role, and an
 * organizer setting their own take rate is a self-granted discount — the hole CLAUDE.md had
 * flagged under "Fees and promos" since the fee became editable.
 *
 * Only `GATEWAY` collects the fee (`computeOrderMoney()` is an allowlist of one), so on any other
 * rail the effective rate is irrelevant and this module is not consulted for pricing.
 */

/** Matches the CHECKs in migration 20261207120000_platform_fee_settings. */
export { MAX_FEE_BPS, MAX_FEE_FLAT_PAISE } from "@/lib/validations";

/**
 * The rate the migration seeds, used **only** if the singleton row is somehow missing. The row is
 * inserted by the migration that created the table, so this is a backstop against a hand-edited
 * database, not a second source of truth: refusing a sale over a missing settings row would be a
 * worse failure than charging the seeded rate, and the miss is logged.
 */
export const SEEDED_PLATFORM_FEE = { bps: 300, flatPaise: 300 } as const;

const SINGLETON_ID = "default";

export type FeeRate = { bps: number; flatPaise: number };

export type GatewayFee = FeeRate & {
  /** Where the rate came from: the org's own override, or the platform rate it inherits. */
  source: "ORG" | "PLATFORM";
};

type OrgFeeColumns = { platformFeeBps: number | null; platformFeeFlatPaise: number | null };

/**
 * Pure. An org override applies only as a complete pair — the database enforces that
 * (`Organization_fee_override_complete`), and this treats a half-set row the same way rather
 * than mixing an inherited half with an overridden one.
 */
export function resolveGatewayFee(org: OrgFeeColumns, platform: FeeRate): GatewayFee {
  if (org.platformFeeBps !== null && org.platformFeeFlatPaise !== null) {
    return { bps: org.platformFeeBps, flatPaise: org.platformFeeFlatPaise, source: "ORG" };
  }
  return { bps: platform.bps, flatPaise: platform.flatPaise, source: "PLATFORM" };
}

type Db = Prisma.TransactionClient | typeof prisma;

export async function getPlatformFee(db: Db = prisma): Promise<FeeRate & { updatedAt: Date | null }> {
  const row = await db.platformSetting.findUnique({ where: { id: SINGLETON_ID } });
  if (!row) {
    console.error(
      "[platform-fees] PlatformSetting row 'default' is missing; using the seeded rate. " +
        "Re-insert it with POST /api/admin/fees {scope:'PLATFORM', ...}."
    );
    return { ...SEEDED_PLATFORM_FEE, updatedAt: null };
  }
  return { bps: row.gatewayFeeBps, flatPaise: row.gatewayFeeFlatPaise, updatedAt: row.updatedAt };
}

/**
 * The rate to price one order at. Reads the platform row only when it is actually needed — a
 * GATEWAY order on an org with no override — so a Direct UPI or Connect checkout costs no extra
 * query.
 *
 * On a non-GATEWAY rail an org override is still passed through rather than zeroed here:
 * `computeOrderMoney()` validates the configured rate *before* zeroing it, so a corrupt override
 * throws on every rail instead of hiding behind the one that ignores it.
 */
export async function feeRateForOrder(
  org: OrgFeeColumns,
  paymentMode: PaymentMode,
  db: Db = prisma
): Promise<FeeRate> {
  if (org.platformFeeBps !== null && org.platformFeeFlatPaise !== null) {
    return { bps: org.platformFeeBps, flatPaise: org.platformFeeFlatPaise };
  }
  if (paymentMode !== "GATEWAY") return { bps: 0, flatPaise: 0 };
  const platform = await getPlatformFee(db);
  return { bps: platform.bps, flatPaise: platform.flatPaise };
}

/** The effective gateway rate for one org, for display. `null` when the org does not exist. */
export async function loadGatewayFee(orgId: string): Promise<GatewayFee | null> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { platformFeeBps: true, platformFeeFlatPaise: true },
  });
  if (!org) return null;
  return resolveGatewayFee(org, await getPlatformFee());
}

/**
 * Operator only. Upserts, so it also repairs a missing singleton row, and logs who and why in the
 * same transaction. Restating the current rate changes nothing and logs nothing; re-creating a
 * missing row is always a change.
 */
export async function setPlatformFee(
  rate: FeeRate,
  audit: OperatorAudit
): Promise<FeeRate & { updatedAt: Date; changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    const before = await tx.platformSetting.findUnique({ where: { id: SINGLETON_ID } });
    if (before && before.gatewayFeeBps === rate.bps && before.gatewayFeeFlatPaise === rate.flatPaise) {
      return { bps: before.gatewayFeeBps, flatPaise: before.gatewayFeeFlatPaise, updatedAt: before.updatedAt, changed: false };
    }
    const row = await tx.platformSetting.upsert({
      where: { id: SINGLETON_ID },
      create: { id: SINGLETON_ID, gatewayFeeBps: rate.bps, gatewayFeeFlatPaise: rate.flatPaise },
      update: { gatewayFeeBps: rate.bps, gatewayFeeFlatPaise: rate.flatPaise },
    });
    await recordOperatorAction(tx, audit, {
      kind: "PLATFORM_FEE_SET",
      org: null,
      before: before ? { bps: before.gatewayFeeBps, flatPaise: before.gatewayFeeFlatPaise } : null,
      after: { bps: row.gatewayFeeBps, flatPaise: row.gatewayFeeFlatPaise },
    });
    return { bps: row.gatewayFeeBps, flatPaise: row.gatewayFeeFlatPaise, updatedAt: row.updatedAt, changed: true };
  });
}

/**
 * Operator only. `null` clears the override, so the org follows the platform rate again —
 * including any later change to it, which is the point of inheriting rather than copying.
 * Logged in the same transaction; a call that restates what is stored changes and logs nothing.
 * `null` when the org does not exist.
 */
export async function setOrgFeeOverride(
  orgId: string,
  rate: FeeRate | null,
  audit: OperatorAudit
): Promise<{ changed: boolean } | null> {
  const current = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, slug: true, platformFeeBps: true, platformFeeFlatPaise: true },
  });
  if (!current) return null;

  const stored =
    current.platformFeeBps !== null && current.platformFeeFlatPaise !== null
      ? { bps: current.platformFeeBps, flatPaise: current.platformFeeFlatPaise }
      : null;
  // A half-set row reads as inheriting (resolveGatewayFee) but is not "no override" on disk, so
  // clearing it is a repair, never a no-op.
  const halfSet = stored === null && (current.platformFeeBps !== null || current.platformFeeFlatPaise !== null);
  const same =
    !halfSet &&
    (rate === null ? stored === null : stored !== null && stored.bps === rate.bps && stored.flatPaise === rate.flatPaise);
  if (same) return { changed: false };

  await prisma.$transaction(async (tx) => {
    await tx.organization.update({
      where: { id: orgId },
      data: {
        platformFeeBps: rate ? rate.bps : null,
        platformFeeFlatPaise: rate ? rate.flatPaise : null,
      },
    });
    await recordOperatorAction(tx, audit, {
      kind: "ORG_FEE_SET",
      org: { id: current.id, slug: current.slug },
      before: stored ?? { inherit: true },
      after: rate ?? { inherit: true },
    });
  });
  return { changed: true };
}
