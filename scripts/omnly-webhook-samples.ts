/**
 * Print the most recent Omnly webhook deliveries stored in `NotificationEvent` — the way to see what
 * Omnly actually sends, since neither its delivery-receipt nor its inbound-reply schema is
 * documented. Read-only: it writes nothing and calls nothing outside the database.
 *
 *   npx tsx scripts/omnly-webhook-samples.ts [--source status|inbound] [--limit 10]
 *
 * Point `DATABASE_URL` at the database you mean to read. Against production that is a read of
 * buyers' phone numbers and, for inbound, their words — so numbers are masked to the last four
 * digits unless `--full` is passed.
 *
 * Payloads were redacted of the authkey and webhook token before they were stored; this prints them
 * as stored.
 */
import { PrismaClient, type NotificationEventSource } from "@prisma/client";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function maskPhones(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/\+?\d[\d\s-]{6,}(\d{4})/g, "…$1");
  if (Array.isArray(value)) return value.map(maskPhones);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, maskPhones(v)]));
  }
  return value;
}

async function main(): Promise<number> {
  const sourceArg = arg("source")?.toUpperCase();
  if (sourceArg && sourceArg !== "STATUS" && sourceArg !== "INBOUND") {
    console.error("--source must be status or inbound");
    return 1;
  }
  const limit = Math.min(Math.max(Number(arg("limit") ?? 10) || 10, 1), 100);
  const full = process.argv.includes("--full");

  const prisma = new PrismaClient();
  try {
    const rows = await prisma.notificationEvent.findMany({
      where: sourceArg ? { source: sourceArg as NotificationEventSource } : {},
      orderBy: { receivedAt: "desc" },
      take: limit,
      select: {
        receivedAt: true,
        source: true,
        providerMessageId: true,
        providerStatus: true,
        phone: true,
        notificationId: true,
        payload: true,
        notification: { select: { type: true, status: true } },
      },
    });
    if (rows.length === 0) {
      console.log("No Omnly webhook deliveries stored yet.");
      return 0;
    }
    for (const row of rows) {
      const show = (v: unknown) => (full ? v : maskPhones(v));
      console.log("─".repeat(80));
      console.log(`${row.receivedAt.toISOString()}  ${row.source}  status=${row.providerStatus ?? "-"}  logId=${row.providerMessageId ?? "-"}`);
      console.log(
        `  phone=${show(row.phone) ?? "-"}  matched=${row.notificationId ? `${row.notification?.type} → ${row.notification?.status}` : "no"}`
      );
      console.log(`  keys: ${row.payload && typeof row.payload === "object" ? Object.keys(row.payload).join(", ") : typeof row.payload}`);
      console.log(JSON.stringify(show(row.payload), null, 2).replace(/^/gm, "  "));
    }
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    // The name only: a Prisma connection error carries the database host.
    console.error("Could not read webhook samples:", err instanceof Error ? err.name : "unknown error");
    process.exit(1);
  }
);
