import type { PaymentMode, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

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

/** Matches the CHECKs in migration 20261206130000_platform_fee_settings. */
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

/** Operator only. Upserts, so it also repairs a missing singleton row. */
export async function setPlatformFee(rate: FeeRate): Promise<FeeRate & { updatedAt: Date }> {
  const row = await prisma.platformSetting.upsert({
    where: { id: SINGLETON_ID },
    create: { id: SINGLETON_ID, gatewayFeeBps: rate.bps, gatewayFeeFlatPaise: rate.flatPaise },
    update: { gatewayFeeBps: rate.bps, gatewayFeeFlatPaise: rate.flatPaise },
  });
  return { bps: row.gatewayFeeBps, flatPaise: row.gatewayFeeFlatPaise, updatedAt: row.updatedAt };
}

/**
 * Operator only. `null` clears the override, so the org follows the platform rate again —
 * including any later change to it, which is the point of inheriting rather than copying.
 */
export async function setOrgFeeOverride(orgId: string, rate: FeeRate | null): Promise<void> {
  await prisma.organization.update({
    where: { id: orgId },
    data: {
      platformFeeBps: rate ? rate.bps : null,
      platformFeeFlatPaise: rate ? rate.flatPaise : null,
    },
  });
}
