import type { NextRequest } from "next/server";
import type { OrderStatus } from "@prisma/client";
import { apiError, requireRole, withApiErrors } from "@/lib/auth";
import { ATTRIBUTION_CSV_HEADER, attributionCsvValues } from "@/lib/attribution";
import { csvCell } from "@/lib/csv";
import { prisma } from "@/lib/prisma";
import { firstIssueMessage, orderExportQuerySchema } from "@/lib/validations";

/**
 * GET /api/orders/export?type=leads|paid — MANAGER+. Streams CSV.
 *
 * `type=leads` is every PENDING order — someone who started checkout and never finished, the
 * export a re-engagement campaign is built from. `type=paid` is every order that took money
 * (`PAID` or `PARTIALLY_REFUNDED`, matching `GET /api/orders/stats`'s definition of "paid" so
 * the two screens cannot silently disagree about what the word means).
 *
 * **The consent column is required, not optional.** A leads export is, by definition, a list of
 * people who did not buy — exporting it for outreach without showing who actually consented to
 * be contacted would launder around `NotificationPreference.marketingOptIn` rather than respect
 * it. `marketingOptIn` here is read straight from that table, resolved per row, never inferred
 * from having placed an order.
 *
 * Streamed in batches via keyset pagination (`orderBy: { id: "asc" }` + cursor) rather than
 * loaded into memory at once — the same reasoning `GET /api/events/[id]/manifest` documents for
 * a large event's ticket list applies here to a large org's order history.
 */

export const dynamic = "force-dynamic";

const BATCH_SIZE = 500;

const EXPORT_STATUSES: Record<"leads" | "paid", OrderStatus[]> = {
  leads: ["PENDING"],
  paid: ["PAID", "PARTIALLY_REFUNDED"],
};

const HEADER = [
  "Reference",
  "Buyer name",
  "Buyer email",
  "Buyer phone",
  "Status",
  "Event",
  "Created (ISO)",
  "Amount (INR)",
  "Marketing opt-in",
  ...ATTRIBUTION_CSV_HEADER,
];

const BATCH_SELECT = {
  id: true,
  reference: true,
  buyerName: true,
  buyerEmail: true,
  buyerPhone: true,
  status: true,
  totalPaise: true,
  createdAt: true,
  utmSource: true,
  utmMedium: true,
  utmCampaign: true,
  utmContent: true,
  utmTerm: true,
  referrerHost: true,
  event: { select: { title: true } },
} as const;

type BatchRow = {
  id: string;
  reference: string;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string | null;
  status: OrderStatus;
  totalPaise: number;
  createdAt: Date;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  referrerHost: string | null;
  event: { title: string };
};

export const GET = withApiErrors(async (req: NextRequest): Promise<Response> => {
  const session = await requireRole("MANAGER");

  const parsed = orderExportQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }
  const { type } = parsed.data;
  const statuses = EXPORT_STATUSES[type];
  const orgId = session.orgId;

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(encoder.encode(HEADER.map(csvCell).join(",") + "\r\n"));

        let cursor: string | undefined;
        for (;;) {
          const batch: BatchRow[] = await prisma.order.findMany({
            where: { orgId, status: { in: statuses } },
            select: BATCH_SELECT,
            orderBy: { id: "asc" },
            take: BATCH_SIZE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          });
          if (batch.length === 0) break;

          const emails = batch.map((o) => o.buyerEmail).filter(Boolean);
          const phones = batch.map((o) => o.buyerPhone).filter((p): p is string => Boolean(p));
          const prefs =
            emails.length > 0 || phones.length > 0
              ? await prisma.notificationPreference.findMany({
                  where: {
                    OR: [
                      ...(emails.length > 0 ? [{ email: { in: emails } }] : []),
                      ...(phones.length > 0 ? [{ phone: { in: phones } }] : []),
                    ],
                  },
                  select: { email: true, phone: true, marketingOptIn: true },
                })
              : [];

          const optedIn = (email: string, phone: string | null) =>
            prefs.some(
              (p) =>
                (p.marketingOptIn && p.email && p.email === email) ||
                (p.marketingOptIn && p.phone && phone && p.phone === phone)
            );

          for (const order of batch) {
            const row = [
              order.reference,
              order.buyerName,
              order.buyerEmail,
              order.buyerPhone ?? "",
              order.status,
              order.event.title,
              order.createdAt.toISOString(),
              (order.totalPaise / 100).toFixed(2),
              optedIn(order.buyerEmail, order.buyerPhone) ? "yes" : "no",
              // Attacker-typeable (anyone can craft a link): every cell goes through csvCell below.
              ...attributionCsvValues(order),
            ];
            controller.enqueue(encoder.encode(row.map(csvCell).join(",") + "\r\n"));
          }

          cursor = batch[batch.length - 1]!.id;
          if (batch.length < BATCH_SIZE) break;
        }

        controller.close();
      } catch (err) {
        console.error("[orders/export] stream failed", err);
        controller.error(err);
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="orders-${type}.csv"`,
    },
  });
});
