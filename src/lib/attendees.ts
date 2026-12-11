import "server-only";
import { allocatePaidPerTicket } from "@/lib/attendee-price";
import type { Prisma, TicketStatus } from "@prisma/client";
import { registrationPathnameFromUrl } from "@/lib/blob";
import type { Attribution } from "@/lib/attribution";
import { prisma } from "@/lib/prisma";
import { clampPage } from "@/lib/pagination";
import {
  ATTENDEE_PAGE_SIZE_MAX,
  DEFAULT_ATTENDEE_PAGE_SIZE,
} from "@/lib/validations";
import {
  formatAnswer,
  renderAnswers,
  restoreForm,
  FormEngineError,
  type StoredAnswer,
} from "@/lib/registration-forms";

/**
 * The attendee manifest — one row per **ticket**, not per order.
 *
 * Everything the dashboard could previously show was order-shaped: `GET /api/orders/export`
 * emits nine columns about the buyer and the money, and `registration-answers.tsx` renders one
 * order at a time. For an event of any size that is the wrong unit. The operational artifact is
 * a participant list — who is coming, on which tier, with the answers they gave — and it is what
 * badge printing, catering, the merchandise order and the medical desk all run off.
 *
 * Two callers, one definition: the dashboard page (a Server Component reading Prisma directly,
 * per the convention in `src/components/dashboard/data.ts`) and the CSV export route. They must
 * not be able to disagree about who is on the list — an organizer who filters the screen to 412
 * people and exports 419 has no way to tell which number is wrong.
 *
 * ── Labels come from the live fields; values come from each order's snapshot ────────────────
 *
 * These are two different questions and they get two different answers, so it is worth being
 * precise about which is which.
 *
 * **Values** go through `renderAnswers(snapshot, …)`. The snapshot knows each field's *type*,
 * which is what decodes a `MULTISELECT`'s `valueJson` into "A; B" rather than JSON, resolves a
 * field archived mid-sale, and flags an answer whose field has vanished entirely instead of
 * dropping it. Reading `RegistrationAnswer.value` directly would get all three wrong.
 *
 * **Labels and the column set** come from the live `RegistrationField` rows — see
 * `attendeeColumns()` for why a snapshot-derived column set cannot work.
 *
 * The consequence, which is a deliberate trade rather than an oversight: **reword a question
 * and the export header shows the new wording over answers given under the old one.** The
 * alternative — a column per distinct historical label — turns one question reworded twice into
 * three sparse columns, and makes the file's shape depend on which orders the filter happened to
 * match. A stable column set is worth more here than a perfect audit trail, and the audit trail
 * still exists in `Order.formSnapshot` for anyone who needs it.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Columns
// ─────────────────────────────────────────────────────────────────────────────

export type AttendeeColumn = {
  fieldId: string;
  label: string;
  /** `PER_ORDER` answers are repeated on every ticket in the order — see `attendeeRows()`. */
  perOrder: boolean;
  archived: boolean;
};

/**
 * The answer columns for an event, from its **live** `RegistrationField` rows.
 *
 * Deliberately not derived from the orders' snapshots. Snapshots are per-order and tier-scoped —
 * a buyer who only bought a 5 km entry never saw the half-marathon questions — so a column set
 * unioned across them would change shape as the filter changes, and two exports taken an hour
 * apart would have different columns. A stable column set is what makes the file diffable and
 * what lets an organizer paste last week's into the same spreadsheet.
 *
 * **Archived fields are included.** A field is archived, never deleted, precisely because
 * answers already collected against it remain valid; dropping its column would silently discard
 * data an organizer collected on purpose. It is flagged instead, so the header can say so.
 */
export async function attendeeColumns(eventId: string): Promise<AttendeeColumn[]> {
  const fields = await prisma.registrationField.findMany({
    where: { eventId },
    // `sortOrder` is not unique — an `id` tiebreaker makes the column order total, so two
    // exports of unchanged data are byte-identical rather than merely equivalent.
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: { id: true, label: true, scope: true, archivedAt: true },
  });
  return fields.map((f) => ({
    fieldId: f.id,
    label: f.label,
    perOrder: f.scope === "PER_ORDER",
    archived: f.archivedAt !== null,
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Rows
// ─────────────────────────────────────────────────────────────────────────────

export type AttendeeRow = {
  ticketId: string;
  code: string;
  name: string;
  email: string | null;
  phone: string | null;
  tierName: string;
  /** Paise this ticket cost after any discount, excluding platform/gateway fees. Null = unknown. */
  paidPaise: number | null;
  status: TicketStatus;
  checkedInAt: Date | null;
  orderReference: string;
  buyerName: string;
  buyerEmail: string;
  createdAt: Date;
  /** Which link brought the ticket's order; every key `null` when untagged. */
  attribution: Attribution;
  /** `true` once a `CLAIMED` transfer exists — the holder is not the buyer. */
  transferred: boolean;
  /** Keyed by `fieldId`, already rendered to display strings. Missing key = unanswered. */
  answers: Record<string, string>;
  /**
   * Set when the order's snapshot could not be parsed. The row is still returned with empty
   * answers — an unreadable snapshot must not remove somebody from the list of people turning
   * up — and the caller surfaces the count rather than swallowing it.
   */
  answersUnreadable: boolean;
};

export type AttendeeFilters = {
  /** Free text over ticket code, attendee name/email, and the order reference. */
  q?: string | null;
  tierId?: string | null;
  status?: TicketStatus | null;
  checkedIn?: "yes" | "no" | null;
};

/**
 * The `where` clause, shared by the count, the page query and the export walk.
 *
 * `orgId` is on `Ticket` itself, so this is a real tenancy boundary rather than an inherited
 * one — and it is stated explicitly here for the reason CLAUDE.md gives for having no Prisma
 * middleware: an invisible guard is one raw query away from being bypassed silently.
 */
function attendeeWhere(
  eventId: string,
  orgId: string,
  filters: AttendeeFilters
): Prisma.TicketWhereInput {
  const where: Prisma.TicketWhereInput = { eventId, orgId };

  if (filters.tierId) where.ticketTypeId = filters.tierId;
  if (filters.status) where.status = filters.status;

  /*
   * `checkedInAt` is the column the door writes, and null/not-null is the whole question. Note
   * this is deliberately not `status`-aware: a VOIDED ticket that was scanned before it was
   * voided still shows as checked in, because it was.
   */
  if (filters.checkedIn === "yes") where.checkedInAt = { not: null };
  if (filters.checkedIn === "no") where.checkedInAt = null;

  const q = filters.q?.trim();
  if (q) {
    where.OR = [
      { code: { contains: q, mode: "insensitive" } },
      { attendeeName: { contains: q, mode: "insensitive" } },
      { attendeeEmail: { contains: q, mode: "insensitive" } },
      { order: { reference: { contains: q, mode: "insensitive" } } },
      { order: { buyerName: { contains: q, mode: "insensitive" } } },
      { order: { buyerEmail: { contains: q, mode: "insensitive" } } },
    ];
  }

  return where;
}

const ROW_SELECT = {
  id: true,
  code: true,
  attendeeName: true,
  attendeeEmail: true,
  attendeePhone: true,
  status: true,
  checkedInAt: true,
  createdAt: true,
  ticketType: { select: { name: true } },
  order: {
    select: {
      id: true,
      reference: true,
      buyerName: true,
      buyerEmail: true,
      formSnapshot: true,
      utmSource: true,
      utmMedium: true,
      utmCampaign: true,
      utmContent: true,
      utmTerm: true,
      referrerHost: true,
      // Price paid per ticket derives from the order's own snapshots (attendee-price.ts).
      subtotalPaise: true,
      discountPaise: true,
      items: { select: { ticketTypeId: true, unitPricePaise: true, quantity: true } },
      // Sibling tickets are NOT selected here: nested per row, a 620-ticket order would be
      // serialised 620 times per batch. `paidPrices()` loads them once per batch instead.
      // PER_ORDER answers live on the order and are repeated onto each of its tickets.
      answers: { select: { fieldId: true, value: true, valueJson: true } },
    },
  },
  answers: { select: { fieldId: true, value: true, valueJson: true } },
  transfers: {
    where: { status: "CLAIMED" as const },
    select: { id: true },
    take: 1,
  },
} satisfies Prisma.TicketSelect;

type RawRow = Prisma.TicketGetPayload<{ select: typeof ROW_SELECT }>;

/**
 * One database row → one manifest row.
 *
 * PER_ORDER and PER_TICKET answers are merged into a single map. The order's answers go in
 * first so a per-ticket answer wins any collision — a field cannot legitimately hold both
 * scopes, but if a scope were ever changed mid-sale the *narrower* answer is the truthful one
 * for this attendee.
 */
/**
 * `ticketId → paise paid` for one batch of rows: the sibling tickets of every order in the batch in
 * ONE query, and each order's allocation computed once (review, 2026-12-09 — the nested select
 * was quadratic in order size on the 620-ticket export fixture).
 */
async function paidPrices(raws: RawRow[]): Promise<Map<string, number | null>> {
  const orders = new Map(raws.map((r) => [r.order.id, r.order]));
  const out = new Map<string, number | null>();
  if (orders.size === 0) return out;
  const siblings = await prisma.ticket.findMany({
    where: { orderId: { in: [...orders.keys()] } },
    select: { id: true, code: true, ticketTypeId: true, orderId: true },
  });
  const byOrder = new Map<string, typeof siblings>();
  for (const t of siblings) {
    const list = byOrder.get(t.orderId) ?? [];
    list.push(t);
    byOrder.set(t.orderId, list);
  }
  for (const [orderId, order] of orders) {
    const alloc = allocatePaidPerTicket(order, order.items, byOrder.get(orderId) ?? []);
    for (const t of byOrder.get(orderId) ?? []) out.set(t.id, alloc?.get(t.id) ?? null);
  }
  return out;
}

async function toRows(raws: RawRow[]): Promise<AttendeeRow[]> {
  const paid = await paidPrices(raws);
  return raws.map((r) => toRow(r, paid.get(r.id) ?? null));
}

function toRow(raw: RawRow, paidPaise: number | null): AttendeeRow {
  const answers: Record<string, string> = {};
  let answersUnreadable = false;

  /**
   * A `FILE` answer's `display` is the raw Blob URL — that is what `formatAnswer()` returns and
   * what every other consumer wants. It is emphatically **not** what belongs in an export.
   *
   * Registration uploads are stored privately and read back through
   * `GET /api/orders/[id]/files/[fieldId]`, which checks the session, scopes by org, and 302s to
   * a URL signed for minutes. Putting the underlying object URL into a CSV — a file that gets
   * mailed round, dropped in a shared drive and pasted into group chats — would hand out a
   * durable handle on somebody's medical form or ID scan to everyone who ever sees the
   * spreadsheet. So the path is substituted here, at the one point every caller goes through.
   *
   * The same argument `OrderTicketRow` records for carrying no `Ticket.token`: a credential
   * that ships with the page is exposed on every view, not only when somebody clicks.
   */
  const display = (a: { fieldId: string; type: string; display: string }): string =>
    a.type === "FILE" && a.display !== ""
      ? `/api/orders/${raw.order.id}/files/${a.fieldId}`
      : a.display;

  try {
    const snapshot = restoreForm(raw.order.formSnapshot);

    const orderAnswers = raw.order.answers as StoredAnswer[];
    for (const a of renderAnswers(snapshot, orderAnswers, { scope: "PER_ORDER" })) {
      answers[a.fieldId] = display(a);
    }

    const ticketAnswers = raw.answers as StoredAnswer[];
    for (const a of renderAnswers(snapshot, ticketAnswers, { scope: "PER_TICKET" })) {
      answers[a.fieldId] = display(a);
    }
  } catch (err) {
    /*
     * `restoreForm()` throws `FormEngineError` on a snapshot it cannot parse. That must not
     * remove a person from the list of people arriving at a venue, so the row survives with no
     * answers and a flag. Anything else is rethrown — an unexpected error here is a bug, not a
     * data-shape problem, and swallowing it would hide it behind blank columns.
     */
    if (!(err instanceof FormEngineError)) throw err;
    answersUnreadable = true;

    /*
     * Best effort without the snapshot: the raw stored values, unlabelled. The organizer loses
     * the question wording, not the answer. `formatAnswer` is the same renderer the happy path
     * uses, so a `MULTISELECT` still reads as "A; B" rather than as JSON.
     *
     * The FILE substitution has to happen here too, and it cannot key off the field type —
     * there is no snapshot to read one from. `registrationPathnameFromUrl()` is the test
     * instead: it returns non-null only for a Blob URL under the registration prefix, which is
     * exactly the set of values that must not leave in a spreadsheet. Leaning on the type would
     * mean the one path where the type is unknown is the one path that leaks.
     */
    for (const a of [...raw.order.answers, ...raw.answers]) {
      const rendered = formatAnswer((a.valueJson as string[] | null) ?? a.value ?? undefined);
      answers[a.fieldId] =
        registrationPathnameFromUrl(rendered) !== null
          ? `/api/orders/${raw.order.id}/files/${a.fieldId}`
          : rendered;
    }
  }

  return {
    ticketId: raw.id,
    code: raw.code,
    name: raw.attendeeName,
    email: raw.attendeeEmail,
    phone: raw.attendeePhone,
    tierName: raw.ticketType.name,
    paidPaise,
    status: raw.status,
    checkedInAt: raw.checkedInAt,
    orderReference: raw.order.reference,
    buyerName: raw.order.buyerName,
    buyerEmail: raw.order.buyerEmail,
    createdAt: raw.createdAt,
    attribution: {
      utmSource: raw.order.utmSource,
      utmMedium: raw.order.utmMedium,
      utmCampaign: raw.order.utmCampaign,
      utmContent: raw.order.utmContent,
      utmTerm: raw.order.utmTerm,
      referrerHost: raw.order.referrerHost,
    },
    transferred: raw.transfers.length > 0,
    answers,
    answersUnreadable,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Paged read — the dashboard screen
// ─────────────────────────────────────────────────────────────────────────────

export type AttendeeListResult = {
  rows: AttendeeRow[];
  columns: AttendeeColumn[];
  total: number;
  /** The page **returned**, which is not necessarily the page asked for. */
  page: number;
  pageSize: number;
};

/**
 * One page of the manifest.
 *
 * **The count runs before the query, not beside it.** `page` arrives from `searchParams` and may
 * be stale — a bookmark, a back button, a filter that has since narrowed — so it is clamped
 * against the real match count and the *clamped* value is what gets skipped and what is
 * returned. Racing the two in a `Promise.all` would save a round trip and cost the clamp, which
 * is how `?page=7` renders an empty table under a "412 attendees" heading. `loadOrders()`
 * records the same trade for the same reason.
 *
 * **Both sort keys carry an `id` tiebreaker.** Neither `createdAt` nor `code` is unique across
 * tickets — a four-seat order mints four tickets in one `createMany` with identical timestamps —
 * and under `skip`/`take` a non-total ordering returns the same row on two pages while silently
 * skipping another, with the per-page counts staying correct throughout.
 * `tests/unit/orders-pagination.test.ts` documents why only a whole-walk test catches this.
 */
export async function loadAttendees(
  eventId: string,
  orgId: string,
  filters: AttendeeFilters,
  opts: { page?: number; pageSize?: number } = {}
): Promise<AttendeeListResult> {
  // Bounded again here rather than trusting the caller. `attendeeQuerySchema` already clamps
  // what arrives over HTTP, but this function is also callable from a script or a server
  // component that never went through it — and the value becomes a `take`.
  const pageSize = Math.min(
    ATTENDEE_PAGE_SIZE_MAX,
    Math.max(1, Math.floor(opts.pageSize ?? DEFAULT_ATTENDEE_PAGE_SIZE))
  );
  const where = attendeeWhere(eventId, orgId, filters);

  const total = await prisma.ticket.count({ where });
  const page = clampPage(opts.page ?? 1, total, pageSize);

  const [columns, raw] = await Promise.all([
    attendeeColumns(eventId),
    prisma.ticket.findMany({
      where,
      select: ROW_SELECT,
      orderBy: [{ code: "asc" }, { id: "asc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  return { rows: await toRows(raw), columns, total, page, pageSize };
}

// ─────────────────────────────────────────────────────────────────────────────
// Full walk — the export
// ─────────────────────────────────────────────────────────────────────────────

const EXPORT_BATCH_SIZE = 500;

/**
 * Every matching attendee, in batches, as an async iterable.
 *
 * **Keyset pagination on `id`, not `skip`/`take`.** A deep `skip` makes Postgres walk and
 * discard every preceding row, so the last page of a 12,000-ticket export costs the most and
 * the total cost is quadratic. Cursoring on the primary key is flat. It is also immune to
 * concurrent inserts shifting rows across the boundary — a sale that completes mid-export
 * cannot duplicate or skip a row here, which a `skip`-based walk absolutely can.
 *
 * The trade is that the export's order (`id`) is not the screen's order (`code`). That is fine
 * and deliberate: a spreadsheet gets sorted by whoever opens it, and paying the quadratic cost
 * to match a sort nobody keeps would be a poor bargain.
 */
export async function* walkAttendees(
  eventId: string,
  orgId: string,
  filters: AttendeeFilters
): AsyncGenerator<AttendeeRow[]> {
  const where = attendeeWhere(eventId, orgId, filters);
  let cursor: string | undefined;

  for (;;) {
    const batch = await prisma.ticket.findMany({
      where,
      select: ROW_SELECT,
      orderBy: { id: "asc" },
      take: EXPORT_BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) return;

    yield await toRows(batch);

    cursor = batch[batch.length - 1]!.id;
    if (batch.length < EXPORT_BATCH_SIZE) return;
  }
}
