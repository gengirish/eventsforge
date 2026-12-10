import "server-only";
import { Prisma, type NotificationStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getOmnlyConfig, getOmnlyWebhookToken } from "@/lib/omnly/config";
import { redactValue, secretVariants } from "@/lib/omnly/redact";
import {
  normalizeReceiptStatus,
  optOutKeyword,
  parseInboundMessage,
  parseStatusReceipt,
  type ReceiptStatus,
  type WebhookBody,
} from "@/lib/omnly/webhook";

/**
 * What Omnly tells us after a send: delivery receipts, and (behind `WHATSAPP_INBOUND_ENABLED`)
 * replies. The routes under `src/app/api/webhooks/omnly/` authenticate and parse; everything that
 * touches the database is here, so a cron, a script or a test reaches it the same way.
 *
 * Three rules.
 *
 * **1. A status only moves forward, and the WHERE clause is what says so.** `SENT → DELIVERED →
 * READ`, with `FAILED` reachable from `SENT` alone. Each transition is one conditional UPDATE whose
 * `status IN (…predecessors)` is the guard — not a read above it — so a late "delivered" after a
 * "read", a replayed receipt, or two receipts racing each other leave the row where the furthest one
 * put it. Same shape as every other state machine in this codebase (`markOrderPaid()`'s claim, the
 * check-in UPDATE).
 *
 * **2. Every receipt is kept, matched or not.** One `NotificationEvent` row per record, with the
 * redacted body as received. An unknown Log ID is recorded and acknowledged with 200, because the
 * likeliest cause is a message somebody sent from the Omnly panel itself, and a 5xx would only make
 * Omnly retry something we can never match. A receipt that arrives *before* the dispatcher has
 * written the Log ID (it is recorded after Omnly's HTTP response) is adopted later — see
 * `adoptOrphanReceipts()`.
 *
 * **3. Our timestamps are our clock.** `deliveredAt` / `readAt` are when the receipt reached us, in
 * UTC. Omnly's `Time` field is kept verbatim in the payload; its format and timezone are not
 * documented, and a guessed zone would put a five-and-a-half-hour error into the record.
 */

/** What may precede each status. `SENT` has none: the dispatcher writes it, a receipt only confirms it. */
const PREDECESSORS: Record<ReceiptStatus, readonly NotificationStatus[]> = {
  SENT: [],
  DELIVERED: ["SENT"],
  READ: ["SENT", "DELIVERED"],
  FAILED: ["SENT"],
};

export type ReceiptOutcome =
  /** The row moved forward. */
  | "APPLIED"
  /** Matched, but the row was already at or past this status (or this was a plain "sent"). */
  | "UNCHANGED"
  /** No WhatsApp row carries this Log ID (yet). Recorded; adopted later if one appears. */
  | "UNKNOWN_LOG_ID"
  /** Two rows carry the same Log ID. Recorded, applied to neither — which one is unknowable. */
  | "AMBIGUOUS_LOG_ID"
  /** A status word this code does not recognise. Recorded, not applied. */
  | "UNRECOGNISED_STATUS"
  /** The record had no usable Log ID or Status. Recorded. */
  | "MALFORMED";

export type StatusWebhookSummary = {
  received: number;
  applied: number;
  unchanged: number;
  unknown: number;
  ambiguous: number;
  unrecognised: number;
  malformed: number;
  /** Records past `MAX_WEBHOOK_RECORDS` in one batch, not processed. */
  dropped: number;
};

export type ReceiptDeps = { now?: () => Date; env?: Readonly<Record<string, string | undefined>> };

/** Everything that must never reach a stored payload: the authkey in every form, and the webhook token. */
function secrets(deps: ReceiptDeps): string[] {
  return [
    ...secretVariants(getOmnlyConfig(deps.env)?.authKey),
    ...secretVariants(getOmnlyWebhookToken(deps.env)),
  ];
}

function storable(value: unknown, deps: ReceiptDeps): Prisma.InputJsonValue {
  const redacted = redactValue(value, secrets(deps));
  return (redacted ?? {}) as Prisma.InputJsonValue;
}

/**
 * Move one row forward to `status`, if — and only if — it is at a status that may precede it.
 * `at` is when we learned it: now for a live receipt, the receipt's own arrival for an adopted one.
 */
export async function applyReceiptStatus(
  notificationId: string,
  status: ReceiptStatus,
  at: Date,
  providerStatus: string
): Promise<"APPLIED" | "UNCHANGED"> {
  const from = PREDECESSORS[status];
  if (from.length === 0) return "UNCHANGED";

  const data: Prisma.NotificationLogUpdateManyMutationInput =
    status === "DELIVERED"
      ? { status: "DELIVERED", deliveredAt: at }
      : status === "READ"
        ? { status: "READ", readAt: at }
        : { status: "FAILED", error: `Omnly reported the message as "${providerStatus.slice(0, 64)}"` };

  const result = await prisma.notificationLog.updateMany({
    where: { id: notificationId, channel: "WHATSAPP", status: { in: [...from] } },
    data,
  });
  return result.count > 0 ? "APPLIED" : "UNCHANGED";
}

type MatchedRow = { id: string; orgId: string };

async function findByLogId(logId: string): Promise<MatchedRow[]> {
  return prisma.notificationLog.findMany({
    where: { providerMessageId: logId, channel: "WHATSAPP" },
    select: { id: true, orgId: true },
    take: 2,
  });
}

/** Apply every record of a delivery-status webhook. Throws only when the database does. */
export async function handleStatusWebhook(body: WebhookBody, deps: ReceiptDeps = {}): Promise<StatusWebhookSummary> {
  const summary: StatusWebhookSummary = {
    received: 0,
    applied: 0,
    unchanged: 0,
    unknown: 0,
    ambiguous: 0,
    unrecognised: 0,
    malformed: 0,
    dropped: 0,
  };
  const now = deps.now?.() ?? new Date();

  if (body.kind === "malformed") {
    summary.received = 1;
    summary.malformed = 1;
    await prisma.notificationEvent.create({
      data: { source: "STATUS", payload: storable({ error: body.error, raw: body.raw }, deps) },
    });
    console.warn(`[webhooks/omnly/status] malformed receipt: ${body.error}`);
    return summary;
  }

  summary.dropped = body.dropped;
  for (const record of body.records) {
    summary.received++;
    const outcome = await handleOneReceipt(record, now, deps);
    if (outcome === "APPLIED") summary.applied++;
    else if (outcome === "UNCHANGED") summary.unchanged++;
    else if (outcome === "UNKNOWN_LOG_ID") summary.unknown++;
    else if (outcome === "AMBIGUOUS_LOG_ID") summary.ambiguous++;
    else if (outcome === "UNRECOGNISED_STATUS") summary.unrecognised++;
    else summary.malformed++;
  }
  if (summary.dropped > 0) {
    console.error(`[webhooks/omnly/status] a batch of ${summary.received + summary.dropped} was cut to ${summary.received}`);
  }
  return summary;
}

async function handleOneReceipt(record: Record<string, unknown>, now: Date, deps: ReceiptDeps): Promise<ReceiptOutcome> {
  const parsed = parseStatusReceipt(record);
  if (!parsed.ok) {
    await prisma.notificationEvent.create({
      data: { source: "STATUS", payload: storable(record, deps) },
    });
    console.warn(`[webhooks/omnly/status] receipt without a usable Log ID or Status: ${parsed.error}`);
    return "MALFORMED";
  }

  const { receipt } = parsed;
  const rows = await findByLogId(receipt.logId);
  const row = rows.length === 1 ? rows[0] : null;

  let outcome: ReceiptOutcome;
  if (rows.length === 0) outcome = "UNKNOWN_LOG_ID";
  else if (rows.length > 1) outcome = "AMBIGUOUS_LOG_ID";
  else if (!receipt.status) outcome = "UNRECOGNISED_STATUS";
  else outcome = await applyReceiptStatus(row!.id, receipt.status, now, receipt.providerStatus);

  await prisma.notificationEvent.create({
    data: {
      source: "STATUS",
      orgId: row?.orgId ?? null,
      notificationId: row?.id ?? null,
      providerMessageId: receipt.logId,
      providerStatus: receipt.providerStatus,
      phone: receipt.phone,
      payload: storable(record, deps),
    },
  });

  // The Log ID is the provider's reference, not a secret, and it is what somebody will search for.
  if (outcome === "UNKNOWN_LOG_ID") {
    console.warn(`[webhooks/omnly/status] receipt for unknown Log ID ${receipt.logId} (${receipt.providerStatus})`);
  } else if (outcome === "AMBIGUOUS_LOG_ID") {
    console.error(`[webhooks/omnly/status] Log ID ${receipt.logId} matches more than one notification; not applied`);
  } else if (outcome === "UNRECOGNISED_STATUS") {
    console.warn(`[webhooks/omnly/status] unrecognised status "${receipt.providerStatus.slice(0, 64)}" for Log ID ${receipt.logId}`);
  }
  return outcome;
}

/**
 * Apply receipts that arrived before their row had a Log ID, then link them to it.
 *
 * The dispatcher writes `providerMessageId` only after Omnly's HTTP response, so a fast "delivered"
 * — or a "failed" — can beat it and be recorded as unknown. Called two ways:
 *
 *   - by the dispatcher, for one Log ID, right after it records a send (`providerMessageId` given);
 *   - by the daily sweep, for every orphan of the last `withinMs` — which also closes the gap where
 *     a receipt is stored in the same instant the dispatcher looked and found nothing.
 *
 * Applied in arrival order through the same monotonic UPDATE, so adopting `read` then `delivered`
 * ends at READ exactly as live receipts would. Never throws.
 */
export async function adoptOrphanReceipts(opts: {
  providerMessageId?: string;
  withinMs?: number;
  now?: Date;
  limit?: number;
}): Promise<number> {
  try {
    const now = opts.now ?? new Date();
    const orphans = await prisma.notificationEvent.findMany({
      where: {
        source: "STATUS",
        notificationId: null,
        providerMessageId: opts.providerMessageId ?? { not: null },
        receivedAt: { gte: new Date(now.getTime() - (opts.withinMs ?? 48 * 60 * 60_000)) },
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      take: opts.limit ?? 500,
      select: { id: true, providerMessageId: true, providerStatus: true, receivedAt: true },
    });

    const rowByLogId = new Map<string, MatchedRow | null>();
    let adopted = 0;
    for (const orphan of orphans) {
      const logId = orphan.providerMessageId!;
      if (!rowByLogId.has(logId)) {
        const rows = await findByLogId(logId);
        rowByLogId.set(logId, rows.length === 1 ? rows[0] : null);
      }
      const row = rowByLogId.get(logId);
      if (!row) continue;

      const status = normalizeReceiptStatus(orphan.providerStatus);
      if (status) await applyReceiptStatus(row.id, status, orphan.receivedAt, orphan.providerStatus ?? "");
      // Conditional: a concurrent adopter that linked it first wins, and this one counts nothing.
      const linked = await prisma.notificationEvent.updateMany({
        where: { id: orphan.id, notificationId: null },
        data: { notificationId: row.id, orgId: row.orgId },
      });
      adopted += linked.count;
    }
    return adopted;
  } catch (err) {
    console.error("[whatsapp] adopting early receipts failed", err instanceof Error ? err.name : "unknown");
    return 0;
  }
}

// ── Inbound replies ──────────────────────────────────────────────────────────────────────────────

export type InboundWebhookSummary = {
  received: number;
  /** Messages that were exactly an opt-out keyword from a readable number. */
  optedOut: number;
  /** Messages whose sender could not be read as an Indian mobile. Stored; nothing applied. */
  unreadableSender: number;
  malformed: number;
  dropped: number;
};

/**
 * Withdraw WhatsApp consent for `phone`. Creates the preference row when there is none — a STOP
 * from somebody we have never messaged is still an instruction, and recording it means a later
 * checkout tick is the explicit re-consent `hasWhatsAppConsent()` already compares against.
 * `whatsappOptInAt` is left alone: it is the record of what was once agreed.
 */
export async function recordWhatsAppOptOut(phone: string, at: Date): Promise<void> {
  const update = { whatsappOptIn: false, whatsappOptOutAt: at };
  try {
    await prisma.notificationPreference.upsert({
      where: { phone },
      update,
      create: { phone, ...update },
    });
  } catch (err) {
    // Two STOPs racing both took the create branch; the loser's row now exists, so update it.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      await prisma.notificationPreference.update({ where: { phone }, data: update });
      return;
    }
    throw err;
  }
}

/**
 * Store every inbound record, and honour an opt-out keyword. No reply is ever sent from here.
 *
 * The message text is personal data, so it is stored (redacted of secrets, in `NotificationEvent`)
 * but **never written to the runtime log**. What is logged is the set of key names, which is the
 * thing needed to learn this undocumented schema — and carries nobody's words.
 */
export async function handleInboundWebhook(body: WebhookBody, deps: ReceiptDeps = {}): Promise<InboundWebhookSummary> {
  const summary: InboundWebhookSummary = { received: 0, optedOut: 0, unreadableSender: 0, malformed: 0, dropped: 0 };
  const now = deps.now?.() ?? new Date();

  if (body.kind === "malformed") {
    summary.received = 1;
    summary.malformed = 1;
    await prisma.notificationEvent.create({
      data: { source: "INBOUND", payload: storable({ error: body.error, raw: body.raw }, deps) },
    });
    console.warn(`[webhooks/omnly/inbound] malformed message: ${body.error}`);
    return summary;
  }

  summary.dropped = body.dropped;
  for (const record of body.records) {
    summary.received++;
    const message = parseInboundMessage(record);
    if (!message.phone) summary.unreadableSender++;

    const keyword = optOutKeyword(message.text);
    if (keyword && message.phone) {
      await recordWhatsAppOptOut(message.phone, now);
      summary.optedOut++;
    }

    await prisma.notificationEvent.create({
      data: {
        source: "INBOUND",
        phone: message.phone,
        // The keyword, when one was honoured — the audit answer to "why did they stop getting
        // messages?". Otherwise null: an inbound message has no delivery status.
        providerStatus: keyword && message.phone ? keyword : null,
        payload: storable(record, deps),
      },
    });
    console.log(
      `[webhooks/omnly/inbound] message with fields [${Object.keys(record).sort().join(", ")}]` +
        (keyword && message.phone ? ` — opt-out (${keyword}) recorded` : "") +
        (message.phone ? "" : " — sender not readable as an Indian mobile")
    );
  }
  return summary;
}
