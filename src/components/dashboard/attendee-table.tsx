import { formatDateTime, formatPaise } from "@/components/format";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AttendeeColumn, AttendeeRow } from "@/lib/attendees";

/**
 * The participant manifest for one event — one row per **ticket**.
 *
 * Dates render in the **event's** timezone rather than IST, unlike `OrderTable`. An order is an
 * internal ops record with no place attached; a check-in is something that happened at a venue,
 * and "checked in at 05:12" has to mean 05:12 where the gate was.
 *
 * ── The answer columns ─────────────────────────────────────────────────────────────────────
 *
 * Rendered only when the event has fields, and horizontally scrollable — a race asks a dozen
 * questions and there is no arrangement of twelve free-text columns that fits a laptop. The
 * scroll container is on the table wrapper rather than the page, so the filters and the pager
 * stay put while the columns move.
 *
 * A `FILE` answer arrives as a path to `GET /api/orders/[id]/files/[fieldId]`, already
 * substituted in `src/lib/attendees.ts` — never the raw Blob URL. It is rendered as a link, so
 * the organizer clicks through the authorized route and the redirect signs a short-lived URL at
 * that moment.
 */

/** A FILE answer is the one value that is a route rather than text — see the header. */
function isFileAnswer(value: string): boolean {
  return value.startsWith("/api/orders/");
}

function AnswerCell({ value }: { value: string }) {
  if (value === "") {
    // An em dash rather than an empty cell: a blank reads as a rendering failure, and in a wide
    // scrolling table it is genuinely hard to tell which column you are looking at.
    return <span className="text-[var(--ink-faint)]">—</span>;
  }
  if (isFileAnswer(value)) {
    return (
      <a
        href={value}
        className="text-[var(--violet-text)] underline underline-offset-2"
        // The route 302s to a signed URL; a new tab keeps the manifest where it was.
        target="_blank"
        rel="noopener noreferrer"
      >
        View file
      </a>
    );
  }
  return <span className="whitespace-pre-line">{value}</span>;
}

export function AttendeeTable({
  rows,
  columns,
  timezone,
}: {
  rows: AttendeeRow[];
  columns: AttendeeColumn[];
  timezone: string;
}) {
  return (
    <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--line-strong)] bg-[var(--surface)]">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Attendee</TableHead>
            <TableHead>Ticket</TableHead>
            <TableHead>Type</TableHead>
            <TableHead
              className="text-right"
              title="What this ticket cost after any promo discount. Platform and payment fees are not included."
            >
              Paid (excl. fees)
            </TableHead>
            <TableHead>Check-in</TableHead>
            <TableHead>Order</TableHead>
            {columns.map((c) => (
              <TableHead key={c.fieldId} className="whitespace-nowrap">
                {c.label}
                {/* An archived field's answers are still real data, so the column stays — but a
                    column of values for a question nobody is being asked any more is otherwise
                    indistinguishable from a live one. */}
                {c.archived ? (
                  <span className="ml-1 font-normal text-[var(--ink-faint)]">(archived)</span>
                ) : null}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.ticketId}>
              <TableCell>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  {/* The holder is not the buyer. Worth saying on this screen specifically: it
                      is the screen somebody checks when a name at the gate does not match the
                      name on the order. */}
                  {row.transferred ? <Badge variant="outline">Transferred</Badge> : null}
                  {row.answersUnreadable ? (
                    <Badge variant="outline" title="This order's form snapshot could not be read; answers are shown unlabelled.">
                      Answers unlabelled
                    </Badge>
                  ) : null}
                </div>
                <p className="mt-0.5 text-sm text-[var(--ink-muted)]">
                  {row.email ?? row.phone ?? "No contact details"}
                </p>
              </TableCell>

              <TableCell className="font-mono text-sm whitespace-nowrap">
                {row.code}
                {row.status !== "ISSUED" ? (
                  <Badge variant="outline" className="ml-2">
                    {row.status === "REFUNDED" ? "Refunded" : "Voided"}
                  </Badge>
                ) : null}
              </TableCell>

              <TableCell className="whitespace-nowrap">{row.tierName}</TableCell>

              <TableCell className="numeric whitespace-nowrap text-right">
                {row.paidPaise === null ? (
                  <span className="text-[var(--ink-faint)]">—</span>
                ) : (
                  formatPaise(row.paidPaise)
                )}
              </TableCell>

              <TableCell className="whitespace-nowrap">
                {row.checkedInAt ? (
                  formatDateTime(row.checkedInAt.toISOString(), timezone)
                ) : (
                  <span className="text-[var(--ink-faint)]">Not yet</span>
                )}
              </TableCell>

              <TableCell className="whitespace-nowrap">
                <span className="font-mono text-sm">{row.orderReference}</span>
                <p className="mt-0.5 text-sm text-[var(--ink-muted)]">{row.buyerName}</p>
              </TableCell>

              {columns.map((c) => (
                <TableCell key={c.fieldId} className="max-w-[20rem] align-top text-sm">
                  <AnswerCell value={row.answers[c.fieldId] ?? ""} />
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
