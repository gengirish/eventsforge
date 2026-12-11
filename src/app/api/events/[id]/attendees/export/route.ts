import type { NextRequest } from "next/server";
import type { TicketStatus } from "@prisma/client";
import { apiError, requireRole, withApiErrors } from "@/lib/auth";
import { attendeeColumns, walkAttendees, type AttendeeFilters } from "@/lib/attendees";
import { ATTRIBUTION_CSV_HEADER, attributionCsvValues } from "@/lib/attribution";
import { csvRow } from "@/lib/csv";
import { prisma } from "@/lib/prisma";
import { attendeeQuerySchema, firstIssueMessage } from "@/lib/validations";

/**
 * GET /api/events/[id]/attendees/export — the participant manifest as CSV. MANAGER+.
 *
 * One row per **ticket**, carrying every registration answer. This is the operational artifact
 * an event actually runs on — badge printing, catering counts, the merchandise order, the
 * medical desk — and until now the only export in the product was order-shaped and carried no
 * answers at all.
 *
 * ── Three things this route is careful about ───────────────────────────────────────────────
 *
 * **It streams.** A 12,000-ticket event with twelve questions each is not a `findMany`.
 * `walkAttendees()` cursors on the primary key in batches of 500 and this hands each batch to
 * the controller as it arrives, so peak memory is one batch rather than the whole event — the
 * same shape `GET /api/events/[id]/manifest` and the orders export already use.
 *
 * **A FILE answer exports as this API's own path, never the raw Blob URL.** A registration
 * upload is stored privately and read back through `GET /api/orders/[id]/files/[fieldId]`,
 * which 302s to a URL signed for minutes. Putting the underlying object URL in a CSV would
 * turn a spreadsheet — mailed around, dropped in a shared drive, pasted into a group chat —
 * into a permanent unauthenticated handle on somebody's medical form. The same reasoning
 * `OrderTicketRow` records for not carrying `Ticket.token`.
 *
 * **The filters are the screen's filters.** Both call `attendeeWhere()` through the same
 * module, so an organizer who narrows the page to 412 people and clicks Export gets 412 rows.
 * A filter re-implemented here is a filter that will disagree, and the disagreement is
 * invisible until somebody counts.
 */

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Column headers.
 *
 * An archived field is still exported — answers collected against it are real — but its header
 * says so, because a column of values for a question no longer being asked is otherwise
 * indistinguishable from a live one and reads as current.
 */
function headerFor(label: string, archived: boolean): string {
  return archived ? `${label} (archived)` : label;
}

const FIXED_HEADER = [
  "Ticket code",
  "Attendee name",
  "Attendee email",
  "Attendee phone",
  "Ticket type",
  "Price paid after discount, excl. fees (INR)",
  "Ticket status",
  "Checked in (ISO)",
  "Transferred",
  "Order reference",
  "Buyer name",
  "Buyer email",
  "Ordered (ISO)",
  ...ATTRIBUTION_CSV_HEADER,
];

export const GET = withApiErrors(async (req: NextRequest, ctx: Ctx): Promise<Response> => {
  const session = await requireRole("MANAGER");
  const { id: eventId } = await ctx.params;

  const parsed = attendeeQuerySchema.safeParse(Object.fromEntries(req.nextUrl.searchParams));
  if (!parsed.success) {
    return apiError(firstIssueMessage(parsed.error), 400);
  }

  const event = await prisma.event.findFirst({
    where: { id: eventId, orgId: session.orgId },
    select: { id: true, slug: true },
  });
  if (!event) return apiError("Event not found", 404);

  const filters: AttendeeFilters = {
    q: parsed.data.q ?? null,
    tierId: parsed.data.tierId ?? null,
    status: (parsed.data.status as TicketStatus | undefined) ?? null,
    checkedIn: parsed.data.checkedIn ?? null,
  };

  const columns = await attendeeColumns(event.id);
  const orgId = session.orgId;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        controller.enqueue(
          encoder.encode(
            csvRow([...FIXED_HEADER, ...columns.map((c) => headerFor(c.label, c.archived))])
          )
        );

        for await (const batch of walkAttendees(event.id, orgId, filters)) {
          for (const row of batch) {
            const cells = [
              row.code,
              row.name,
              row.email ?? "",
              row.phone ?? "",
              row.tierName,
              row.paidPaise === null ? "" : `${Math.trunc(row.paidPaise / 100)}.${String(row.paidPaise % 100).padStart(2, "0")}`,
              row.status,
              row.checkedInAt ? row.checkedInAt.toISOString() : "",
              row.transferred ? "yes" : "no",
              row.orderReference,
              row.buyerName,
              row.buyerEmail,
              row.createdAt.toISOString(),
              ...attributionCsvValues(row.attribution),
              ...columns.map((c) => row.answers[c.fieldId] ?? ""),
            ];
            controller.enqueue(encoder.encode(csvRow(cells)));
          }
        }

        controller.close();
      } catch (err) {
        /*
         * The response has already begun — status 200 and headers are long gone — so there is no
         * way to turn this into a 500 the browser will show. Erroring the controller truncates
         * the download, which is the only honest signal left: a short file is at least visibly
         * wrong, where a silently closed one looks complete.
         */
        console.error("[attendees/export] stream failed", err);
        controller.error(err);
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="attendees-${event.slug}.csv"`,
      // This file is attendee PII, including whatever medical or dietary questions the
      // organizer asked. Nothing between here and the browser may keep a copy.
      "Cache-Control": "no-store, private",
    },
  });
});
