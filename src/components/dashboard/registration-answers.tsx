import { AlertTriangle, Download } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { OrderAnswersState } from "@/components/dashboard/data";
import type { FileAnswer, RenderedAnswer } from "@/lib/registration-forms";

/**
 * The organizer read path for registration answers on `/dashboard/orders/[id]`.
 *
 * `src/lib/registration-forms.ts` has a complete, tested rendering engine
 * (`restoreForm` + `renderAnswers`) that had zero consumers under `src/app/**` before this —
 * organizers collected t-shirt sizes, emergency contacts and medical declarations they could
 * not see. This is the card that shows them.
 *
 * Server-rendered, no client state: everything here is read once from `loadOrderRegistrationAnswers`
 * (a Server Component call in the page), matching every other card on this page.
 */

/** `1024`-based, matching what an organizer expects from a file picker, not `MAX_FILE_BYTES`'s
 * decimal MB in its own error message — the two do not need to agree, this is display only. */
function formatFileSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

/**
 * A `DATE` answer's `display` is the engine's raw `YYYY-MM-DD` (it never carries a time or a
 * zone — see the `DATE` validator's comment in `registration-forms.ts`), and CLAUDE.md's display
 * convention is DD/MM/YYYY. Reformatted by string split rather than `formatDate()` from
 * `components/format.ts`: that helper takes an instant and a timezone and exists to keep an
 * *event* time honest across zones, which does not apply to a plain calendar date with no time
 * component — routing it through a `Date` would risk exactly the off-by-one-day shift the
 * timezone convention exists to prevent.
 */
function displayValue(answer: RenderedAnswer): string {
  if (answer.type === "DATE" && /^\d{4}-\d{2}-\d{2}$/.test(answer.display)) {
    const [y, m, d] = answer.display.split("-");
    return `${d}/${m}/${y}`;
  }
  return answer.display;
}

/**
 * `GET /api/orders/{orderId}/files/{fieldId}[?ticketId=X]` — built by another agent this phase,
 * to this exact contract. It 302s to a short-lived signed Vercel Blob URL.
 */
function fileHref(
  orderId: string,
  fieldId: string,
  ticketId: string | undefined,
  seat: number | undefined
): string {
  const base = `/api/orders/${orderId}/files/${fieldId}`;
  if (ticketId) return `${base}?ticketId=${encodeURIComponent(ticketId)}`;
  // An order not yet paid has no tickets; the route reads the submitted answer by seat instead.
  return seat ? `${base}?seat=${seat}` : base;
}

function AnswerRow({
  answer,
  orderId,
  ticketId,
  seat,
}: {
  answer: RenderedAnswer;
  orderId: string;
  /** Present for a PER_TICKET answer, absent for PER_ORDER — decides the query string above. */
  ticketId?: string;
  /** 1-based attendee position, for a per-attendee answer on an order with no tickets yet. */
  seat?: number;
}) {
  const file = answer.type === "FILE" ? (answer.value as FileAnswer | undefined) : undefined;

  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-[var(--line)] py-2.5 last:border-0">
      <dt className="flex flex-wrap items-center gap-2 text-[var(--ink-muted)]">
        {answer.label}
        {answer.archived ? <Badge variant="secondary">Archived field</Badge> : null}
        {/* `orphan` means a stored answer with no matching field in the snapshot — should not
            happen, but the engine renders it rather than silently dropping a column, and hiding
            it here would defeat that mechanism. See `renderAnswers()`'s own comment. */}
        {answer.orphan ? <Badge variant="warning">Unmatched answer</Badge> : null}
      </dt>
      <dd className="max-w-[60ch] text-right break-words">
        {file ? (
          file.url ? (
            // **Never render the raw blob URL.** It is a PRIVATE object — useless as text and
            // not fetchable without a signature — and this page is opened by every manager
            // reviewing the order, whether or not anyone downloads the attachment. Same
            // argument CLAUDE.md makes for `OrderTicketRow` carrying no `Ticket.token`: printing
            // a bearer credential into the HTML exposes it on every visit. The link below hits
            // the signed-redirect route instead, so a fresh short-lived URL is minted per click.
            <a
              href={fileHref(orderId, answer.fieldId, ticketId, seat)}
              className="inline-flex items-center gap-1.5 text-[var(--ink)] underline underline-offset-4 hover:text-[var(--ink-muted)] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <Download aria-hidden="true" className="size-4 shrink-0" />
              <span className="break-all">{file.name || "Download"}</span>
              {file.sizeBytes > 0 ? (
                <span className="text-xs text-[var(--ink-muted)]">
                  ({formatFileSize(file.sizeBytes)})
                </span>
              ) : null}
            </a>
          ) : (
            <span className="text-[var(--ink-muted)]">Not uploaded</span>
          )
        ) : answer.display === "" ? (
          <span className="text-[var(--ink-muted)]">—</span>
        ) : (
          displayValue(answer)
        )}
      </dd>
    </div>
  );
}

export function RegistrationAnswersCard({
  orderId,
  state,
  tickets,
}: {
  orderId: string;
  state: OrderAnswersState;
  /** Attendee name and code per ticket, so a per-ticket answer group has a heading an organizer
   * recognises rather than a bare ticket id. Sourced from `OrderDetail.tickets`, already loaded
   * by the page for the attendee table above this card. */
  tickets: readonly { id: string; attendeeName: string; code: string }[];
}) {
  // The common case for an event with no registration form at all — nothing to show, and no
  // empty card shell, matching how `DeliveryPanel` returns null for a non-PAID order.
  if (state.kind === "none") return null;

  const ticketGroups =
    state.kind === "ready"
      ? tickets.filter((t) => (state.perTicket[t.id]?.length ?? 0) > 0)
      : [];
  const submitted = state.kind === "ready" && state.source === "submitted";
  const attendeeGroups = state.kind === "ready" ? state.attendees : [];
  const nothingCollected =
    state.kind === "ready" &&
    state.perOrder.length === 0 &&
    ticketGroups.length === 0 &&
    attendeeGroups.length === 0;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Registration answers</CardTitle>
        <CardDescription>
          What buyers and attendees filled in at checkout, rendered through the form as it stood
          the day this order was placed — not the live field list, which may have since changed.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {submitted ? (
          <p className="text-sm text-[var(--ink-muted)]">
            Submitted at checkout. This order is not paid yet, so these become the ticket
            holders&apos; answers once payment is confirmed.
          </p>
        ) : null}

        {state.kind === "unreadable" ? (
          <div
            role="alert"
            className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
          >
            <AlertTriangle
              aria-hidden="true"
              className="mt-0.5 size-5 shrink-0 text-[var(--critical)]"
            />
            <div className="space-y-1">
              <p className="font-semibold text-[var(--critical)]">
                This order&apos;s registration form could not be read
              </p>
              <p className="break-words text-[var(--ink-muted)]">{state.detail}</p>
            </div>
          </div>
        ) : null}

        {state.kind === "ready" && state.perOrder.length > 0 ? (
          <div>
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
              Order-level
            </h3>
            <dl>
              {state.perOrder.map((a) => (
                <AnswerRow key={a.fieldId} answer={a} orderId={orderId} />
              ))}
            </dl>
          </div>
        ) : null}

        {state.kind === "ready"
          ? ticketGroups.map((t) => (
              <div key={t.id}>
                <h3 className="mb-1 text-xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
                  {t.attendeeName} <span className="font-mono normal-case">· {t.code}</span>
                </h3>
                <dl>
                  {state.perTicket[t.id]!.map((a) => (
                    <AnswerRow key={a.fieldId} answer={a} orderId={orderId} ticketId={t.id} />
                  ))}
                </dl>
              </div>
            ))
          : null}

        {attendeeGroups.map((a) => (
          <div key={a.seat}>
            <h3 className="mb-1 text-xs font-semibold tracking-wide text-[var(--ink-muted)] uppercase">
              Attendee {a.seat}
              {a.name ? <> · {a.name}</> : null}
              {a.tierName ? <span className="normal-case"> · {a.tierName}</span> : null}
            </h3>
            <dl>
              {a.answers.map((ans) => (
                <AnswerRow key={ans.fieldId} answer={ans} orderId={orderId} seat={a.seat} />
              ))}
            </dl>
          </div>
        ))}

        {nothingCollected ? (
          <p className="text-sm text-[var(--ink-muted)]">
            This order&apos;s form carried no fields that collected an answer.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
