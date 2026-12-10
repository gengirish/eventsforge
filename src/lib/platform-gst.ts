import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { recordOperatorAction, type OperatorAudit } from "@/lib/operator-log";
import { resolveGstRates, type GstOverride, type GstRates, type EffectiveGst } from "@/lib/gst-rules";

/**
 * GST rates, configured at two levels (owner's decision, 2026-12-09):
 *
 *   PlatformSetting.ticketGstBps / feeGstBps          the platform rates, one row, id = 'default'
 *   Organization.ticketGstBps / feeGstBps (nullable)  per-org OVERRIDES; NULL inherits that rate
 *
 * **This module and `gst-rules.ts` are the one definition of the effective rates.** Checkout,
 * the live quote, Billing and the admin route all go through `resolveGstRates()`, so the rate a
 * buyer is quoted and the rate they are charged cannot come from two places.
 *
 * Unlike the platform fee override, the two columns are **independent**, not a pair. The realistic
 * override is "this organizer is not GST-registered: ticket GST 0" while IntelliForge's GST on its
 * own fee stays whatever the platform says — and keeps following it when it changes.
 *
 * Both levels are written by the platform operator only (`POST /api/admin/gst`, `requireOperator`).
 * An organizer zeroing their own GST is a tax decision made by the interested party.
 */

export { MAX_GST_BPS } from "@/lib/validations";

const SINGLETON_ID = "default";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * The platform rates. A missing singleton row reads as **0 / 0** and logs — the same posture as
 * the migration that seeded both at 0. Charging an un-configured tax would be the worse mistake.
 */
export async function getPlatformGst(db: Db = prisma): Promise<GstRates & { updatedAt: Date | null }> {
  const row = await db.platformSetting.findUnique({
    where: { id: SINGLETON_ID },
    select: { ticketGstBps: true, feeGstBps: true, updatedAt: true },
  });
  if (!row) {
    console.error(
      "[platform-gst] PlatformSetting row 'default' is missing; charging no GST. " +
        "Re-insert it with POST /api/admin/gst {scope:'PLATFORM', ...}."
    );
    return { ticketGstBps: 0, feeGstBps: 0, updatedAt: null };
  }
  return row;
}

/**
 * The rates to price one order at. Reads the platform row only when the org inherits at least one
 * of them, so a fully-overridden org costs no extra query.
 */
export async function gstRatesForOrder(org: GstOverride, db: Db = prisma): Promise<GstRates> {
  if (typeof org.ticketGstBps === "number" && typeof org.feeGstBps === "number") {
    return { ticketGstBps: org.ticketGstBps, feeGstBps: org.feeGstBps };
  }
  const platform = await getPlatformGst(db);
  const effective = resolveGstRates(org, platform);
  return { ticketGstBps: effective.ticketGstBps, feeGstBps: effective.feeGstBps };
}

/** The effective rates for one org, for display. `null` when the org does not exist. */
export async function loadOrgGst(orgId: string): Promise<EffectiveGst | null> {
  const org = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { ticketGstBps: true, feeGstBps: true },
  });
  if (!org) return null;
  return resolveGstRates(org, await getPlatformGst());
}

/**
 * Operator only. Upserts, so it also repairs a missing singleton row (seeding the fee columns at
 * the platform-fee migration's rate, which is what that migration inserted), and logs who and why
 * in the same transaction. Restating the current rates changes and logs nothing.
 */
export async function setPlatformGst(
  rates: GstRates,
  audit: OperatorAudit
): Promise<GstRates & { updatedAt: Date; changed: boolean }> {
  return prisma.$transaction(async (tx) => {
    const before = await tx.platformSetting.findUnique({ where: { id: SINGLETON_ID } });
    if (before && before.ticketGstBps === rates.ticketGstBps && before.feeGstBps === rates.feeGstBps) {
      return { ticketGstBps: before.ticketGstBps, feeGstBps: before.feeGstBps, updatedAt: before.updatedAt, changed: false };
    }
    const row = await tx.platformSetting.upsert({
      where: { id: SINGLETON_ID },
      create: {
        id: SINGLETON_ID,
        gatewayFeeBps: 300,
        gatewayFeeFlatPaise: 300,
        ticketGstBps: rates.ticketGstBps,
        feeGstBps: rates.feeGstBps,
      },
      update: { ticketGstBps: rates.ticketGstBps, feeGstBps: rates.feeGstBps },
    });
    await recordOperatorAction(tx, audit, {
      kind: "PLATFORM_GST_SET",
      org: null,
      before: before ? { ticketGstBps: before.ticketGstBps, feeGstBps: before.feeGstBps } : null,
      after: { ticketGstBps: row.ticketGstBps, feeGstBps: row.feeGstBps },
    });
    return { ticketGstBps: row.ticketGstBps, feeGstBps: row.feeGstBps, updatedAt: row.updatedAt, changed: true };
  });
}

/**
 * Operator only. A patch: a key that is absent is left alone, `null` clears that override (the org
 * inherits the platform rate again), a number sets it. Logged in the same transaction; a patch
 * that restates what is stored changes and logs nothing. `null` when the org does not exist.
 */
export async function setOrgGstOverride(
  orgId: string,
  patch: { ticketGstBps?: number | null; feeGstBps?: number | null },
  audit: OperatorAudit
): Promise<{ changed: boolean } | null> {
  const current = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true, slug: true, ticketGstBps: true, feeGstBps: true },
  });
  if (!current) return null;

  const next: GstOverride = {
    ticketGstBps: patch.ticketGstBps === undefined ? current.ticketGstBps : patch.ticketGstBps,
    feeGstBps: patch.feeGstBps === undefined ? current.feeGstBps : patch.feeGstBps,
  };
  if (next.ticketGstBps === current.ticketGstBps && next.feeGstBps === current.feeGstBps) {
    return { changed: false };
  }

  await prisma.$transaction(async (tx) => {
    await tx.organization.update({ where: { id: orgId }, data: next });
    await recordOperatorAction(tx, audit, {
      kind: "ORG_GST_SET",
      org: { id: current.id, slug: current.slug },
      before: { ticketGstBps: current.ticketGstBps, feeGstBps: current.feeGstBps },
      after: next,
    });
  });
  return { changed: true };
}
