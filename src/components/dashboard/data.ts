import { cache } from "react";
import {
  Prisma,
  type EventStatus,
  type FeeBearer,
  type FieldSemantic,
  type OrderStatus,
  type PaymentMode,
  type TicketStatus,
} from "@prisma/client";
import { getClerkUserId, getSession, hasRole, type Session } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { UPI_REJECTION_PREFIX } from "@/lib/checkout";
import { refundExecutorFor, type RefundExecutor } from "@/lib/refunds";
import { getConnectionStatus } from "@/lib/razorpay-connect";
import { DEFAULT_ORDER_PAGE_SIZE, type OrderDeliveryFilter } from "@/lib/validations";
import { clampPage } from "@/lib/pagination";
import {
  ATTRIBUTION_FILTER_NONE,
  escapeIlike,
  parseAttribution,
  type Attribution,
} from "@/lib/attribution";
import { loadBookingWhatsApp, loadNotificationList, type NotificationListItem } from "@/lib/whatsapp-dashboard";
import type { BookingWhatsApp } from "@/lib/whatsapp-status";
import { readEnvelope } from "@/lib/checkout";
import {
  buildAnswerRows,
  renderAnswers,
  restoreForm,
  toFormFieldDef,
  FormEngineError,
  type FormFieldDef,
  type RenderedAnswer,
  type StoredAnswer,
} from "@/lib/registration-forms";
import {
  toEventDto,
  toEventListItemDto,
  toOrgDto,
  toPromoDto,
  type EventDto,
  type EventListItemDto,
  type OrgDto,
  type PromoDto,
} from "@/app/api/_dto";
import { TIER_ORDER_BY } from "@/lib/tier-order";
import { loadRazorpayConnectDto } from "@/lib/razorpay-connect-dto";
import { loadGatewayFee } from "@/lib/platform-fees";
import { loadWhatsAppSwitchView } from "@/lib/whatsapp-switch";

/**
 * Server-side reads for the dashboard.
 *
 * These are Server Components talking to Prisma directly, not `fetch()` calls against our own
 * API. Two reasons:
 *
 *   1. Fetching our own route over HTTP from a server component means reconstructing the
 *      caller's identity — the Clerk cookie in production, the `x-e2e-clerk-*` headers under
 *      `E2E_BYPASS_CLERK=1` — and getting that wrong fails open or fails confusingly.
 *      `getSession()` already has the answer in-process.
 *   2. `ef-api`'s handoff says exactly this: server components call `getSession()` directly.
 *
 * Writes are the opposite: they all go over HTTP to `src/app/api/**` so `requireRole()` stays
 * the single authorization choke point. Nothing in this file mutates.
 *
 * Every query carries an explicit `orgId: session.orgId` (CLAUDE.md "Multi-tenant isolation").
 * There is no code path here where an org id comes from a URL or a form.
 */

/**
 * The three auth states the dashboard has to tell apart, mirroring what the API returns:
 *
 *   signed-out       → API 401 "Sign in to continue"                    → redirect to /sign-in
 *   needs-bootstrap  → API 403 "No organization is linked to this…"     → org-creation form
 *   ready + !canManage → API 403 "You do not have access to this action" → no-access panel
 *
 * `canManage` is MANAGER+, matching `requireRole("MANAGER")` on /api/events. Hiding UI from a
 * SCANNER is a courtesy; the API is what actually refuses them.
 */
/**
 * `OrgDto` plus the direct-UPI collection fields — `_dto.ts` (`ef-api`, `src/app/api/**`,
 * not this agent's to edit) does not carry `collectionVpa` / `collectionVpaName` /
 * `defaultPaymentMode` yet. They are added here rather than left off, because
 * `collectionVpa`'s whole point is that it is shown to **every** anonymous visitor — it is not
 * `finance`-gated the way `payoutVpa` is, and CLAUDE.md is explicit that the two must never be
 * conflated. Widening the type is additive and does not change anything that already reads
 * `state.org` as a plain `OrgDto`.
 */
export type OrgWithCollection = OrgDto & {
  collectionVpa: string | null;
  collectionVpaName: string | null;
  defaultPaymentMode: PaymentMode;
};

export type DashboardState =
  | { kind: "signed-out" }
  | { kind: "needs-bootstrap" }
  | { kind: "ready"; session: Session; org: OrgWithCollection; canManage: boolean };

/**
 * `cache()` dedupes this across the layout and the page in one render pass — both need the
 * session and the org, and without it every dashboard route would run the pair of queries
 * twice.
 */
export const loadDashboard = cache(async (): Promise<DashboardState> => {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) return { kind: "signed-out" };

  const session = await getSession();
  if (!session) return { kind: "needs-bootstrap" };

  const org = await prisma.organization.findUnique({ where: { id: session.orgId } });
  if (!org) {
    // An Admin row whose organization is gone. Cascade delete makes this unreachable, but
    // treating it as "start over" beats rendering a console with no tenant behind it.
    return { kind: "needs-bootstrap" };
  }

  const isOwner = session.role === "OWNER";
  // Concurrent: this loader runs on every dashboard page, and each is a round trip to the database.
  const [razorpayConnect, gatewayFee, whatsapp] = await Promise.all([
    loadRazorpayConnectDto(session.orgId, isOwner),
    isOwner ? loadGatewayFee(session.orgId) : null,
    isOwner ? loadWhatsAppSwitchView(org) : null,
  ]);

  return {
    kind: "ready",
    session,
    // `finance` is present only for OWNER — the same allowlist GET /api/org applies. The nav
    // reads `org.finance !== null` rather than comparing a role string it assembled itself.
    org: {
      ...toOrgDto(org, isOwner, razorpayConnect, gatewayFee, whatsapp),
      collectionVpa: org.collectionVpa,
      collectionVpaName: org.collectionVpaName,
      defaultPaymentMode: org.defaultPaymentMode,
    },
    canManage: hasRole(session.role, "MANAGER"),
  };
});

/** The events list reads this many, most recent start first; the page says so when it is hit. */
export const EVENT_LIST_LIMIT = 100;

export async function loadEvents(session: Session): Promise<EventListItemDto[]> {
  const events = await prisma.event.findMany({
    where: { orgId: session.orgId },
    orderBy: [{ startsAt: "desc" }],
    take: EVENT_LIST_LIMIT,
    include: { _count: { select: { ticketTypes: true } } },
  });
  return events.map(toEventListItemDto);
}

/**
 * One event as the door needs it — `/dashboard/scan`.
 *
 * Deliberately **not** `EventListItemDto`: that type carries no PIN state, and the whole point
 * of the scan screen is telling an organizer whether door staff can actually get in. It is also
 * deliberately not `EventDto`, which would drag the tier list and the description onto a page
 * that renders neither.
 *
 * `scannerPinHash` is read and immediately reduced to a boolean, the same shape
 * `setEventScannerPin()` and `toEventDto()` already use. The column itself must never leave
 * this function — it is a scrypt hash of a shared door credential.
 */
export type ScannerEventRow = {
  id: string;
  title: string;
  status: EventStatus;
  startsAt: string;
  endsAt: string;
  timezone: string;
  isOnline: boolean;
  venueName: string | null;
  city: string | null;
  hasScannerPin: boolean;
  scannerPinSetAt: string | null;
  cancelledAt: string | null;
};

const SCANNER_EVENT_SELECT = {
  id: true,
  title: true,
  status: true,
  startsAt: true,
  endsAt: true,
  timezone: true,
  isOnline: true,
  venueName: true,
  city: true,
  scannerPinHash: true,
  scannerPinSetAt: true,
  cancelledAt: true,
} as const;

type ScannerEventRecord = {
  id: string;
  title: string;
  status: EventStatus;
  startsAt: Date;
  endsAt: Date;
  timezone: string;
  isOnline: boolean;
  venueName: string | null;
  city: string | null;
  scannerPinHash: string | null;
  scannerPinSetAt: Date | null;
  cancelledAt: Date | null;
};

function toScannerEventRow(event: ScannerEventRecord): ScannerEventRow {
  return {
    id: event.id,
    title: event.title,
    status: event.status,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt.toISOString(),
    timezone: event.timezone,
    isOnline: event.isOnline,
    venueName: event.venueName,
    city: event.city,
    // Boolean, never the hash. See the type comment above.
    hasScannerPin: Boolean(event.scannerPinHash),
    scannerPinSetAt: event.scannerPinSetAt?.toISOString() ?? null,
    cancelledAt: event.cancelledAt?.toISOString() ?? null,
  };
}

/**
 * The two lists `/dashboard/scan` renders, as **two queries rather than one sliced in JS**.
 *
 * A single `take: 100` ordered by `startsAt desc` — what `loadEvents()` does — would push a
 * far-future event past the cap behind a backlog of finished ones, and the event missing from
 * the list is the one nobody can find the scanner for. So each bucket is capped on its own.
 *
 * `current` is ordered **ascending**: this screen is used on event day, so the thing happening
 * next belongs at the top. Everywhere else in the dashboard the newest event leads, because
 * everywhere else the question is "what did I just create".
 *
 * A cancelled event is sorted with the past whatever its dates say. Its PIN still works — the
 * scanner is keyed on the event id, not on status — but nobody is standing at that door.
 */
export async function loadScannerEvents(
  session: Session
): Promise<{ current: ScannerEventRow[]; past: ScannerEventRow[] }> {
  const now = new Date();
  const [current, past] = await Promise.all([
    prisma.event.findMany({
      where: { orgId: session.orgId, cancelledAt: null, endsAt: { gte: now } },
      orderBy: [{ startsAt: "asc" }],
      take: 50,
      select: SCANNER_EVENT_SELECT,
    }),
    prisma.event.findMany({
      where: {
        orgId: session.orgId,
        OR: [{ endsAt: { lt: now } }, { cancelledAt: { not: null } }],
      },
      orderBy: [{ startsAt: "desc" }],
      take: 20,
      select: SCANNER_EVENT_SELECT,
    }),
  ]);
  return {
    current: current.map(toScannerEventRow),
    past: past.map(toScannerEventRow),
  };
}

/** `EventDto` plus `paymentMode` — `_dto.ts` does not carry it yet (see `OrgWithCollection`
 * above for why this file widens rather than waits). `EventForm`'s toggle and its
 * "no collectionVpa configured" warning both read this.
 *
 * `orderCount` / `ticketCount` are what `DELETE /api/events/[id]` refuses on. They are read
 * here so `EventDangerZone` can say *before* the click that this event cannot be deleted,
 * rather than offering a control whose only outcome is a 409 — the same state-before-action
 * posture `DeliveryPanel` takes. They do not make the API's check redundant: an order can be
 * created between this render and that click, and the route's own count is the guard. */
export type EventWithPaymentMode = EventDto & {
  paymentMode: PaymentMode;
  orderCount: number;
  ticketCount: number;
};

export async function loadEvent(
  session: Session,
  eventId: string
): Promise<EventWithPaymentMode | null> {
  const event = await prisma.event.findFirst({
    // An id belonging to another organization simply does not match, so the page 404s rather
    // than confirming the record exists — same posture as GET /api/events/[id].
    where: { id: eventId, orgId: session.orgId },
    include: {
      ticketTypes: { orderBy: TIER_ORDER_BY },
      // Counts, never the rows: this page renders neither, and an event with 4,000 orders
      // would otherwise load all of them to answer a yes/no question.
      _count: { select: { orders: true, tickets: true } },
    },
  });
  if (!event) return null;
  return {
    ...toEventDto(event),
    paymentMode: event.paymentMode,
    orderCount: event._count.orders,
    ticketCount: event._count.tickets,
  };
}

/**
 * One event's promo codes, for the panel on `/dashboard/events/[id]`.
 *
 * Deliberately a **separate loader** rather than another `include` on `loadEvent()`. Promo codes
 * are their own panel and their own DTO, most events have none, and `loadEvent()` already feeds
 * four other components — widening `EventDto` would make every one of them carry a list they do
 * not render. The same argument `ScannerEventRow` records for not reusing `EventDto` there.
 *
 * Scoped by `orgId` as well as `eventId`. The event was already matched against the session's
 * org by the caller, so this is belt and braces rather than the boundary — but the clause is
 * one line, it is greppable, and CLAUDE.md's rule is that scoping is explicit on every query
 * precisely so no reader has to reconstruct which earlier call made it safe.
 */
export async function loadEventPromos(session: Session, eventId: string): Promise<PromoDto[]> {
  const promos = await prisma.promoCode.findMany({
    where: { eventId, orgId: session.orgId },
    // Matches `GET /api/events/[id]/promos`, tiebreaker included, so a code created here and a
    // code listed there never appear in a different order for the same data.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return promos.map(toPromoDto);
}

/**
 * One event's registration questions, plus how many answers each already has.
 *
 * **Archived fields are included**, unlike `GET /api/events/[id]/fields`'s default. This is the
 * screen that unarchives one, and a field you cannot see is a field you cannot restore.
 *
 * The answer counts are what decide which edits the builder locks. `describeFieldEditConflict()`
 * refuses a type change, a scope change, or the removal of an option somebody chose — but only
 * once answers exist, and only the database knows that. The builder disabling those controls is
 * a courtesy that stops an organizer filling in a form that will bounce; the 409 remains the
 * guard, and the count must come from here rather than being inferred client-side.
 *
 * One `groupBy` rather than a per-field count: a form with twelve questions would otherwise be
 * twelve round trips on a page load.
 */
export async function loadEventFields(
  session: Session,
  eventId: string
): Promise<{
  fields: FormFieldDef[];
  answerCounts: Record<string, number>;
  /**
   * `RegistrationField.semantic`, keyed by field id.
   *
   * Carried **alongside** `FormFieldDef` rather than inside it, deliberately. That type is the
   * contract the form engine and the checkout renderer share, and it describes how to render and
   * validate an answer — a semantic changes neither. Putting it there would invite a validator to
   * branch on it, which is how a second type system starts.
   */
  semantics: Record<string, FieldSemantic | null>;
  /** `RegistrationField.optionLimits` per field id — off `FormFieldDef` for the same reason. */
  optionLimits: Record<string, Record<string, number> | null>;
}> {
  // Scoped through the event, which is where `RegistrationField` inherits its tenancy — the
  // table has no `orgId` of its own, exactly as `TicketType` does not.
  const fields = await prisma.registrationField.findMany({
    where: { eventId, event: { orgId: session.orgId } },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
  });

  if (fields.length === 0)
    return { fields: [], answerCounts: {}, semantics: {}, optionLimits: {} };

  const grouped = await prisma.registrationAnswer.groupBy({
    by: ["fieldId"],
    where: { fieldId: { in: fields.map((f) => f.id) } },
    _count: { _all: true },
  });

  const answerCounts: Record<string, number> = {};
  for (const row of grouped) answerCounts[row.fieldId] = row._count._all;

  const semantics: Record<string, FieldSemantic | null> = {};
  const optionLimits: Record<string, Record<string, number> | null> = {};
  for (const f of fields) {
    semantics[f.id] = f.semantic;
    // JSON, so it has no column type to lean on. Anything that is not a whole non-negative
    // number is dropped rather than rendered into a box the organizer would then re-save.
    const raw = f.optionLimits;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const parsed: Record<string, number> = {};
      for (const [option, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
          parsed[option] = value;
        }
      }
      optionLimits[f.id] = Object.keys(parsed).length > 0 ? parsed : null;
    } else {
      optionLimits[f.id] = null;
    }
  }

  return { fields: fields.map(toFormFieldDef), answerCounts, semantics, optionLimits };
}

/**
 * Orders that are paid for and on which **no refund has been started** for the full amount.
 *
 * Precisely that, and not "money still owed back": `Order.refundedPaise` is raised when a refund
 * is *queued* (in the transaction that voids the tickets), not when money moves, and is not
 * lowered if a gateway refund later fails. So a queued-but-undrained refund, a FAILED one and an
 * offline (direct-UPI) refund the organizer has not yet paid by hand all drop out of this set —
 * each is tracked on its order's Refunds card instead. The UI labels say "not yet refunded" /
 * "refunds not started" for that reason (review finding, 06/12/2026).
 *
 * A partial refund moves an order to
 * `PARTIALLY_REFUNDED` (`src/lib/refunds.ts`), so `status = PAID` alone would silently drop
 * exactly the orders that still owe somebody money. A fully refunded one is `REFUNDED` with
 * `refundedPaise = totalPaise` and fails the second conjunct either way.
 *
 * Built lazily because `prisma.order.fields` is a field reference (Prisma 6): the comparison
 * stays in Postgres rather than being filtered in JS.
 */
export function refundOutstandingWhere(): Prisma.OrderWhereInput {
  return {
    status: { in: ["PAID", "PARTIALLY_REFUNDED"] },
    refundedPaise: { lt: prisma.order.fields.totalPaise },
  };
}

export type EventSeatStats = {
  /** SUM(quantitySold) over every tier, **archived ones included** — they sold real seats. */
  sold: number;
  /** SUM(quantityTotal) over live (non-archived) tiers only. */
  total: number;
  /** Paid orders with no refund started for the full amount, and that unrefunded sum (paise). */
  refundsPending: { count: number; outstandingPaise: number };
};

/**
 * Seats per tier that sit in ACTIVE holds already past `expiresAt` — still counted in
 * `quantityHeld`, but no longer a live checkout. Read only: see the event page for why these
 * are displayed rather than released from a dashboard GET (an expired hold may belong to a UPI
 * buyer who has paid and is awaiting verification). Org-scoped through the event.
 */
export async function loadExpiredHeldByTier(
  orgId: string,
  eventId: string
): Promise<Record<string, number>> {
  const rows = await prisma.holdItem.groupBy({
    by: ["ticketTypeId"],
    where: {
      hold: {
        eventId,
        status: "ACTIVE",
        expiresAt: { lt: new Date() },
        event: { orgId },
      },
    },
    _sum: { quantity: true },
  });
  const out: Record<string, number> = {};
  for (const r of rows) {
    const qty = r._sum.quantity ?? 0;
    if (qty > 0) out[r.ticketTypeId] = qty;
  }
  return out;
}

/**
 * The one definition of per-event seat and refund numbers, used by the events list **and** the
 * event detail page. They used to disagree: the list grouped only non-archived tiers, so a tier
 * that sold seats and was then archived vanished and a cancelled event with two paid orders read
 * "0 / 0 seats sold". Counters are read, never written.
 *
 * Scoped by `orgId` explicitly (never from the request); `eventIds` narrows further.
 */
export async function loadEventSeatStats(
  orgId: string,
  eventIds?: string[]
): Promise<Map<string, EventSeatStats>> {
  const out = new Map<string, EventSeatStats>();
  if (eventIds && eventIds.length === 0) return out;
  const eventScope = eventIds ? { eventId: { in: eventIds } } : {};
  const get = (id: string) => {
    let v = out.get(id);
    if (!v) {
      v = { sold: 0, total: 0, refundsPending: { count: 0, outstandingPaise: 0 } };
      out.set(id, v);
    }
    return v;
  };

  const [soldRows, totalRows, refundRows] = await Promise.all([
    prisma.ticketType.groupBy({
      by: ["eventId"],
      where: { event: { orgId }, ...eventScope },
      _sum: { quantitySold: true },
    }),
    prisma.ticketType.groupBy({
      by: ["eventId"],
      where: { event: { orgId }, archivedAt: null, ...eventScope },
      _sum: { quantityTotal: true },
    }),
    prisma.order.groupBy({
      by: ["eventId"],
      where: { orgId, ...eventScope, ...refundOutstandingWhere() },
      _count: { _all: true },
      _sum: { totalPaise: true, refundedPaise: true },
    }),
  ]);
  for (const r of soldRows) get(r.eventId).sold = r._sum.quantitySold ?? 0;
  for (const r of totalRows) get(r.eventId).total = r._sum.quantityTotal ?? 0;
  for (const r of refundRows) {
    get(r.eventId).refundsPending = {
      count: r._count._all,
      outstandingPaise: (r._sum.totalPaise ?? 0) - (r._sum.refundedPaise ?? 0),
    };
  }
  return out;
}

/** Per-event stats for the list view — see `loadEventSeatStats()`. */
export async function loadSeatCounts(session: Session): Promise<Map<string, EventSeatStats>> {
  return loadEventSeatStats(session.orgId);
}

// ─────────────────────────────────────────────────────────────────────────────
// Orders — PLAN-REFUNDS-SCANNER.md §R4 ("ef-ui")
//
// `GET /api/orders` does not exist (only `/api/refunds` was built this phase — see
// CLAUDE.md "What exists"), so the order list and order detail pages read Postgres directly,
// the same way `loadEvents`/`loadEvent` above already do. These are **not** the DTO types in
// `src/app/api/_dto.ts` — that file has no `OrderDto` to import, and it belongs to `ef-api`,
// not this agent. Money stays in paise `Int`, dates stay `Date` (converted to ISO only where a
// client component needs a wire-safe value), and every query below carries an explicit
// `orgId: session.orgId`.
// ─────────────────────────────────────────────────────────────────────────────

export type OrderListItem = {
  id: string;
  reference: string;
  status: OrderStatus;
  buyerName: string;
  buyerEmail: string;
  totalPaise: number;
  refundedPaise: number;
  createdAt: string;
  /** When the ticket email last went out; null means it never has. Drives the Delivery column,
   * so the resend button on a row is an informed click rather than a blind one. */
  deliveredAt: string | null;
  /** Last delivery failure, verbatim from `Order.deliveryError`. Null once a send succeeds. */
  deliveryError: string | null;
  eventId: string;
  eventTitle: string;
  ticketCount: number;
  /** Which rail this order was placed on — `Order.paymentModeSnapshot`. Named `paymentMode` to
   * match the field name the task's DTO contract gives, sourced from the snapshot column rather
   * than the live `Event.paymentMode`, which CLAUDE.md is explicit must never be used to
   * reinterpret an order already placed. */
  paymentMode: PaymentMode;
  /** The buyer-submitted UTR, or null before any claim. Free text until a human verifies it. */
  upiUtr: string | null;
  /** When the UTR above was submitted — the sort key for the verification queue. Null until a
   * claim exists. */
  paymentClaimedAt: string | null;
  /** When an organizer verified the claim. Null while it is still waiting, and stays null on a
   * rejected claim (`upiUtr` is cleared instead — see `verificationNote`, not read here). */
  verifiedAt: string | null;
  /** The booking-confirmed WhatsApp badge — latest message per ticket, aggregated. Null when no
   * WhatsApp message was ever written for this booking (no phone, or paid before the rail). */
  whatsapp: BookingWhatsApp | null;
  /** Whether the buyer ticked the WhatsApp box on this booking — decides whether Resend is offered. */
  whatsappOptIn: boolean;
  hasPhone: boolean;
};

export type OrderTicketRow = {
  id: string;
  code: string;
  attendeeName: string;
  attendeeEmail: string | null;
  status: TicketStatus;
  checkedInAt: string | null;
  tierName: string;
  unitPricePaise: number;
  /** The live hand-over offer on this ticket, if any. Null covers "never had one" and "the last
   * one is over" — a terminal transfer is history, not something to act on. */
  pendingTransfer: { toEmail: string; expiresAt: string } | null;
  /** True once this ticket has actually changed hands. `attendeeName`/`attendeeEmail` are then the
   * new holder's, and the ticket email for it goes to them rather than to the buyer. */
  transferred: boolean;
};

export type OrderDetail = {
  id: string;
  reference: string;
  status: OrderStatus;
  buyerName: string;
  buyerEmail: string;
  buyerPhone: string | null;
  subtotalPaise: number;
  discountPaise: number;
  platformFeePaise: number;
  /**
   * Razorpay's own cut, filled in by whichever confirmation path carried the payment entity.
   * **0 means "not reported", not "free"** — the gateway reports it only on capture, and it is
   * structurally 0 on the direct-UPI rail because no gateway was involved. The money card tells
   * those two apart by the rail rather than by the number.
   */
  gatewayFeePaise: number;
  /**
   * The rate this order was priced at, from `Order.platformFeeBpsSnapshot`. Shown so an
   * organizer reconciling an old order can see *why* the fee is what it is — CLAUDE.md forbids
   * recomputing it from the org's current settings, so the snapshot is the only honest source.
   *
   * The flat per-ticket component has no column (`OrderMoney.platformFeeFlatPaise` is
   * deliberately not persisted), so the fee cannot be itemised into its two halves after the
   * fact. `platformFeePaise` is the authoritative total.
   */
  platformFeeBpsSnapshot: number;
  /** Who absorbed the fee on this order. Decides whether it sits *inside* `totalPaise`. */
  feeBearerSnapshot: FeeBearer;
  /** GST on the ticket value — always inside `totalPaise`, the organizer's tax. */
  ticketGstPaise: number;
  ticketGstBpsSnapshot: number;
  /** GST on the platform fee — travels with the fee (inside the total only under BUYER). */
  feeGstPaise: number;
  feeGstBpsSnapshot: number;
  totalPaise: number;
  refundedPaise: number;
  /** The link this order came from, or null for "no link data" (invites, imports, untagged
   * visits). Advisory only — see PLAN-ORDER-ATTRIBUTION.md. */
  attribution: Attribution | null;
  paidAt: string | null;
  createdAt: string;
  /** When the ticket email last went out. Null means it never has — including for an order whose
   * delivery failed, since `fulfillOrder()` only sets this on success. */
  deliveredAt: string | null;
  /** The last delivery failure, verbatim from `Order.deliveryError`. Null once a send succeeds. */
  deliveryError: string | null;
  eventId: string;
  eventTitle: string;
  eventSlug: string;
  eventTimezone: string;
  tickets: OrderTicketRow[];
  /** See `OrderListItem.whatsapp`. */
  whatsapp: BookingWhatsApp | null;
  whatsappOptIn: boolean;
  /** When the WhatsApp box was ticked — the consent record, shown beside the badge. */
  whatsappOptInAt: string | null;
  /** Every WhatsApp message written for this booking, newest first (capped), with its reason. */
  whatsappMessages: NotificationListItem[];
  /** See `OrderListItem.paymentMode` — same snapshot column, same reasoning. */
  paymentMode: PaymentMode;
  upiUtr: string | null;
  paymentClaimedAt: string | null;
  verifiedAt: string | null;
  /** Free text from the verifier, kept for the panel's "already verified/rejected" history —
   * never shown to the buyer. */
  verificationNote: string | null;
  /**
   * Whether a refund on this order can be executed by us at all — `refundExecutorFor()` is not
   * `OFFLINE`, computed here rather than shipping `razorpayPaymentId` itself to the client (it is
   * an internal id, not display data). This is what `RefundPanel` uses to decide whether a
   * `FAILED` refund is a transient gateway failure worth retrying, or the offline rail's terminal
   * state, where retrying would just reproduce the identical refusal. It is an order-level fact
   * so every refund on the order shares it. (For a connected order it can change if the host reconnects another account.)
   */
  gatewayRefundable: boolean;
  /**
   * Who would execute a refund on this order — `refundExecutorFor()` verbatim, so the panel can
   * say "from your Razorpay account" for `CONNECTED` and not claim a connected order whose host
   * has since switched accounts is auto-refundable (that one is `OFFLINE`).
   */
  refundExecutor: RefundExecutor;
};

export type OrderListResult = {
  items: OrderListItem[];
  /** Rows matching the filters across every page, not just this one. */
  total: number;
  /**
   * The page actually returned, which is **not** necessarily the page asked for — `loadOrders()`
   * clamps against `total`. The caller must render this rather than the requested number, or a
   * stale `?page=7` shows the last page's rows under a control that says 7.
   */
  page: number;
  /** Rows per page, after the schema's bounds. */
  pageSize: number;
};

/**
 * Delivery-state predicate, kept identical to what `OrderTable` renders.
 *
 * `recordDelivery()` sets `deliveryError` on a failure but does not clear a previous
 * `deliveredAt`, so an order can legitimately carry both. **A failure wins** — that is what the
 * table shows and what an operator needs to act on, and if the two disagreed you would filter
 * for "Failed", see the row, and then not find it in the list you filtered.
 */
function deliveryWhere(filter: OrderDeliveryFilter): Prisma.OrderWhereInput {
  switch (filter) {
    case "FAILED":
      return { deliveryError: { not: null } };
    case "DELIVERED":
      return { deliveryError: null, deliveredAt: { not: null } };
    case "NEVER":
      return { deliveryError: null, deliveredAt: null };
  }
}

/**
 * The verification queue's own predicate: a claim has been submitted (`paymentClaimedAt` set)
 * and the order is still `PENDING` — CLAUDE.md "Direct UPI collection" is explicit that a
 * claimed-but-unverified order stays PENDING rather than getting a sixth `OrderStatus`, so this
 * is the only way to ask Postgres for "money waiting on a human". A verified or rejected claim
 * leaves this set — verifying flips the row to PAID via `markOrderPaidManually()`, and rejecting
 * clears `upiUtr`/`paymentClaimedAt` outright (`rejectUpiClaim()`), so neither lingers here for
 * an organizer to re-discover.
 */
const AWAITING_PAYMENT_WHERE: Prisma.OrderWhereInput = {
  status: "PENDING",
  paymentClaimedAt: { not: null },
};

/**
 * The dashboard order list, newest first, scoped to the org and narrowed by the filters.
 *
 * **Filtering and paging both happen in Postgres, not in the browser.** One page is fetched at a
 * time, so a client-side filter over it would quietly search only the rows on screen and report
 * "no results" for a buyer whose order is on page 3 — a search that lies is worse than no search.
 * Slicing one large fetch into pages in the browser is the same bug with a higher ceiling: it
 * still stops somewhere, and nothing on screen says where. `total` is counted against the same
 * predicate so the caller can say which slice of what it is showing.
 *
 * **The count runs before the query, not alongside it.** `page` is clamped against `total`
 * (`clampPage()`), so a stale `?page=7` over a two-page result set fetches page 2's rows in one
 * round trip instead of returning nothing. Racing the two in a `Promise.all` would save a
 * latency hop and hand back an empty array under a "312 orders" heading.
 */
export async function loadOrders(
  session: Session,
  opts?: {
    eventId?: string;
    /** Free text over reference, buyer name and buyer email. */
    q?: string;
    status?: OrderStatus;
    delivery?: OrderDeliveryFilter;
    /** `?payment=awaiting` — orders with a UPI claim on file that no one has verified or
     * rejected yet. Sorted oldest-claim-first when set, matching the
     * `@@index([orgId, status, paymentClaimedAt])` this queue reads through — the organizer
     * works the backlog in the order the buyers have been waiting, not newest-first. */
    awaitingPayment?: boolean;
    /** `?refund=outstanding` — paid orders not yet fully refunded. */
    refundOutstanding?: boolean;
    /** `?source=` / `?content=` — the link an order came from (`utmSource` / `utmContent`),
     * matched exactly but case-insensitively, the way the "Bookings by source" card groups. A
     * blank value narrows nothing. */
    source?: string;
    content?: string;
    /** `?paid=1` — PAID and PARTIALLY_REFUNDED only: exactly the set the "Bookings by source"
     * card counts, so its drill-down link lists the orders it counted and nothing else. */
    paidOnly?: boolean;
    /** 1-based, clamped against the real match count — see the note above. */
    page?: number;
    pageSize?: number;
  }
): Promise<OrderListResult> {
  const q = opts?.q?.trim();
  const source = opts?.source?.trim();
  const content = opts?.content?.trim();
  // Clauses that must intersect with `status` rather than replace it. One list, one `AND` key,
  // so a later spread can never silently drop an earlier clause.
  const and: Prisma.OrderWhereInput[] = [];
  if (opts?.refundOutstanding) and.push(refundOutstandingWhere());
  if (opts?.paidOnly) and.push({ status: { in: ["PAID", "PARTIALLY_REFUNDED"] } });

  const where: Prisma.OrderWhereInput = {
    // Tenant isolation, explicit as always — never from the request.
    orgId: session.orgId,
    ...(opts?.eventId ? { eventId: opts.eventId } : {}),
    ...(opts?.status ? { status: opts.status } : {}),
    // A delivery filter implies PAID: an unpaid order has no tickets and therefore no ticket
    // email, and letting PENDING rows match "Never sent" would bury the real failures.
    ...(opts?.delivery ? { status: "PAID" as const, ...deliveryWhere(opts.delivery) } : {}),
    ...(opts?.awaitingPayment ? AWAITING_PAYMENT_WHERE : {}),
    // Intersects with every filter above rather than replacing its `status`: under `AND`, a
    // `status=PENDING&refund=outstanding` URL matches nothing (true — a pending order owes no
    // refund) instead of silently dropping the status the organizer picked.
    ...(and.length ? { AND: and } : {}),
    // Exact, not `contains`: the breakdown card links here with the value it grouped on, and a
    // substring match would put "IMG-1" orders under "IMG-10". `ATTRIBUTION_FILTER_NONE` means
    // "empty", because the card groups on the empty side too. Prisma runs insensitive `equals`
    // as ILIKE, so the value is escaped or `IMG_07` would also match `IMGx07`.
    ...(source ? { utmSource: linkFilter(source) } : {}),
    ...(content ? { utmContent: linkFilter(content) } : {}),
    ...(q
      ? {
          OR: [
            { reference: { contains: q, mode: "insensitive" as const } },
            { buyerName: { contains: q, mode: "insensitive" as const } },
            { buyerEmail: { contains: q, mode: "insensitive" as const } },
          ],
        }
      : {}),
  };

  const total = await prisma.order.count({ where });
  const pageSize = opts?.pageSize ?? DEFAULT_ORDER_PAGE_SIZE;
  const page = clampPage(opts?.page ?? 1, total, pageSize);

  const orders = await prisma.order.findMany({
    where,
    // **The `id` tiebreaker is load-bearing, not tidiness.** Neither sort key is unique — two
    // orders placed in the same millisecond, or two UPI claims submitted together, order
    // arbitrarily between two queries. Under `skip`/`take` that is not a cosmetic wobble: the
    // same order can be returned on page 1 and again on page 2 while another is skipped
    // entirely, and nothing on screen says so. `id` is a `cuid()` and therefore not monotonic,
    // which is fine — offset stability needs the ordering to be *total*, not meaningful.
    orderBy: opts?.awaitingPayment
      ? [{ paymentClaimedAt: "asc" }, { id: "asc" }]
      : [{ createdAt: "desc" }, { id: "desc" }],
    take: pageSize,
    skip: (page - 1) * pageSize,
    include: {
      event: { select: { id: true, title: true } },
      _count: { select: { tickets: true } },
    },
  });

  const items = orders.map((o) => ({
    id: o.id,
    reference: o.reference,
    status: o.status,
    buyerName: o.buyerName,
    buyerEmail: o.buyerEmail,
    totalPaise: o.totalPaise,
    refundedPaise: o.refundedPaise,
    createdAt: o.createdAt.toISOString(),
    deliveredAt: o.deliveredAt ? o.deliveredAt.toISOString() : null,
    deliveryError: o.deliveryError,
    eventId: o.event.id,
    eventTitle: o.event.title,
    ticketCount: o._count.tickets,
    paymentMode: o.paymentModeSnapshot,
    upiUtr: o.upiUtr,
    paymentClaimedAt: o.paymentClaimedAt ? o.paymentClaimedAt.toISOString() : null,
    verifiedAt: o.verifiedAt ? o.verifiedAt.toISOString() : null,
    whatsapp: null as BookingWhatsApp | null,
    whatsappOptIn: o.whatsappOptIn,
    hasPhone: o.buyerPhone !== null,
  }));

  // One query for the whole page, never one per row.
  const badges = await loadBookingWhatsApp(session.orgId, items.map((i) => i.id));
  for (const item of items) item.whatsapp = badges.get(item.id) ?? null;

  return { items, total, page, pageSize };
}

/**
 * A standalone count, independent of whatever filters the page currently has applied — an
 * organizer filtering by event or by "failed" delivery still needs to know money is waiting
 * elsewhere, which is why this is not just `loadOrders({ awaitingPayment: true }).total`.
 */
export async function countOrdersAwaitingPayment(session: Session): Promise<number> {
  return prisma.order.count({
    where: { orgId: session.orgId, ...AWAITING_PAYMENT_WHERE },
  });
}

/**
 * One order, with its tickets, for the detail page's refund panel.
 *
 * An id belonging to another organization does not match `orgId: session.orgId`, so this
 * returns `null` and the page 404s — the same posture `loadEvent` already takes.
 */
export async function loadOrder(
  session: Session,
  orderId: string
): Promise<OrderDetail | null> {
  const order = await prisma.order.findFirst({
    where: { id: orderId, orgId: session.orgId },
    include: {
      event: { select: { id: true, title: true, slug: true, timezone: true } },
      tickets: {
        orderBy: { id: "asc" },
        include: {
          ticketType: { select: { name: true } },
          /*
           * PENDING and CLAIMED, and they answer different questions. The pending row is the live
           * offer and renders as an action; a claimed row is history, but it is the history that
           * decides where this ticket's email now goes. Untaken, so a ticket handed on twice
           * cannot fall outside a `take` and read as never transferred.
           */
          transfers: {
            where: { status: { in: ["PENDING", "CLAIMED"] } },
            orderBy: { createdAt: "desc" },
            select: { status: true, toEmail: true, expiresAt: true },
          },
        },
      },
      items: { select: { ticketTypeId: true, unitPricePaise: true, tierNameSnapshot: true } },
    },
  });
  if (!order) return null;

  // Only a connected-rail order depends on the org's live connection; skip the read otherwise.
  const liveAccountId =
    order.paymentModeSnapshot === "RAZORPAY_CONNECT"
      ? await getConnectionStatus(session.orgId).then((c) => (c?.connected ? c.accountId : null))
      : null;
  const refundExecutor = refundExecutorFor(order, liveAccountId);

  const priceByTier = new Map(order.items.map((i) => [i.ticketTypeId, i.unitPricePaise]));
  const [badges, messages] = await Promise.all([
    loadBookingWhatsApp(session.orgId, [order.id]),
    loadNotificationList({ orgId: session.orgId, orderId: order.id, pageSize: 20 }),
  ]);

  return {
    whatsapp: badges.get(order.id) ?? null,
    whatsappOptIn: order.whatsappOptIn,
    whatsappOptInAt: order.whatsappOptInAt ? order.whatsappOptInAt.toISOString() : null,
    whatsappMessages: messages.items,
    id: order.id,
    reference: order.reference,
    status: order.status,
    buyerName: order.buyerName,
    buyerEmail: order.buyerEmail,
    buyerPhone: order.buyerPhone,
    subtotalPaise: order.subtotalPaise,
    discountPaise: order.discountPaise,
    platformFeePaise: order.platformFeePaise,
    gatewayFeePaise: order.gatewayFeePaise,
    platformFeeBpsSnapshot: order.platformFeeBpsSnapshot,
    feeBearerSnapshot: order.feeBearerSnapshot,
    ticketGstPaise: order.ticketGstPaise,
    ticketGstBpsSnapshot: order.ticketGstBpsSnapshot,
    feeGstPaise: order.feeGstPaise,
    feeGstBpsSnapshot: order.feeGstBpsSnapshot,
    totalPaise: order.totalPaise,
    refundedPaise: order.refundedPaise,
    // `parseAttribution` re-normalises and yields null when every column is NULL.
    attribution: parseAttribution({
      utmSource: order.utmSource,
      utmMedium: order.utmMedium,
      utmCampaign: order.utmCampaign,
      utmContent: order.utmContent,
      utmTerm: order.utmTerm,
      referrerHost: order.referrerHost,
    }),
    paidAt: order.paidAt ? order.paidAt.toISOString() : null,
    createdAt: order.createdAt.toISOString(),
    deliveredAt: order.deliveredAt ? order.deliveredAt.toISOString() : null,
    deliveryError: order.deliveryError,
    paymentMode: order.paymentModeSnapshot,
    upiUtr: order.upiUtr,
    paymentClaimedAt: order.paymentClaimedAt ? order.paymentClaimedAt.toISOString() : null,
    verifiedAt: order.verifiedAt ? order.verifiedAt.toISOString() : null,
    verificationNote: order.verificationNote,
    gatewayRefundable: refundExecutor !== "OFFLINE",
    refundExecutor,
    eventId: order.event.id,
    eventTitle: order.event.title,
    eventSlug: order.event.slug,
    eventTimezone: order.event.timezone,
    tickets: order.tickets.map((t) => {
      // The partial unique index allows at most one PENDING row per ticket, so this is *the*
      // live offer rather than the newest of several.
      const pending = t.transfers.find((x) => x.status === "PENDING");
      return {
        id: t.id,
        code: t.code,
        attendeeName: t.attendeeName,
        attendeeEmail: t.attendeeEmail,
        status: t.status,
        checkedInAt: t.checkedInAt ? t.checkedInAt.toISOString() : null,
        tierName: t.ticketType.name,
        unitPricePaise: priceByTier.get(t.ticketTypeId) ?? 0,
        pendingTransfer: pending
          ? { toEmail: pending.toEmail, expiresAt: pending.expiresAt.toISOString() }
          : null,
        transferred: t.transfers.some((x) => x.status === "CLAIMED"),
      };
    }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Offline refunds — the buyer-VPA-collection state `RefundPanel` renders
//
// `QueuedRefundDto` / `OrderRefundSummaryDto` (`src/app/api/_dto.ts`, ef-api's) do not carry
// `buyerVpa` / `payoutReference` / `payoutMarkedAt` / `vpaClaimExpiresAt` — `GET /api/refunds`
// was built for the money-and-status view, not this one, and widening its allowlist belongs to
// ef-api. Read directly the same way `loadOrder`/`loadOrders` above already do for the same
// reason (no `GET /api/orders` yet): a Server Component with the session, scoped by
// `orgId: session.orgId`, no client-side Prisma. `RefundPanel`'s `onIssued`/`onChanged`
// callbacks call `router.refresh()`, which re-runs this on every action, so it stays current
// without a second fetch path.
// ─────────────────────────────────────────────────────────────────────────────

export type OfflineRefundState = {
  buyerVpa: string | null;
  buyerVpaCollectedAt: string | null;
  /** Set the moment a claim link is minted, before the buyer answers — lets the panel show
   *  "waiting on the buyer" across a reload, even though the claim token itself is never read
   *  back (`requestBuyerVpa`'s doc comment: returned once, at mint time, and never again). */
  vpaClaimExpiresAt: string | null;
  payoutReference: string | null;
  payoutMarkedAt: string | null;
};

/**
 * One order's `Refund` rows, reduced to the offline-payout fields, keyed by refund id.
 *
 * Org-scoped and, like `RefundPanel`'s own read of `GET /api/refunds`, meant only for an OWNER
 * — callers should skip this entirely for anyone else rather than fetch and hide it.
 */
export async function loadOfflineRefundState(
  session: Session,
  orderId: string
): Promise<Record<string, OfflineRefundState>> {
  const refunds = await prisma.refund.findMany({
    where: { orderId, orgId: session.orgId },
    select: {
      id: true,
      buyerVpa: true,
      buyerVpaCollectedAt: true,
      vpaClaimExpiresAt: true,
      payoutReference: true,
      payoutMarkedAt: true,
    },
  });

  const out: Record<string, OfflineRefundState> = {};
  for (const r of refunds) {
    out[r.id] = {
      buyerVpa: r.buyerVpa,
      buyerVpaCollectedAt: r.buyerVpaCollectedAt ? r.buyerVpaCollectedAt.toISOString() : null,
      vpaClaimExpiresAt: r.vpaClaimExpiresAt ? r.vpaClaimExpiresAt.toISOString() : null,
      payoutReference: r.payoutReference,
      payoutMarkedAt: r.payoutMarkedAt ? r.payoutMarkedAt.toISOString() : null,
    };
  }
  return out;
}

/** One organizer decision on a UPI claim, as the verification panel lists it. */
export type OrderVerificationHistoryEntry = {
  action: "VERIFIED" | "REJECTED";
  /** ISO instant. */
  at: string;
  /** Display name or email, snapshotted when the decision was made. */
  actor: string;
  note: string | null;
  /** The reference at the time. A reject clears `Order.upiUtr`, so this is where it survives. */
  utr: string | null;
};

/** Shape `rejectUpiClaim()` wrote into `Order.verificationNote` before the history table existed. */
const LEGACY_REJECTION = new RegExp(
  String.raw`^${UPI_REJECTION_PREFIX} at (\S+) by (\S+?)(?: \(utr (\S+?)\))?(?:: ([\s\S]*))?$`
);

/**
 * The verify / reject history of one order, oldest first.
 *
 * Org-scoped by `orgId: session.orgId` like every read here; a foreign order id yields `[]`.
 *
 * **Legacy fallback.** Orders decided before `OrderVerificationEvent` existed carry their only
 * record in `Order.verifiedAt` / `verificationNote`. With no event rows, one entry is synthesized
 * from those columns — a `UPI_CLAIM_REJECTED …` note becomes a REJECTED entry with the machine
 * prefix stripped, anything else with a `verifiedAt` becomes VERIFIED. Once an order has any
 * event row the columns are ignored, because they only ever hold the last write.
 */
export async function loadOrderVerificationHistory(
  session: Session,
  orderId: string
): Promise<OrderVerificationHistoryEntry[]> {
  const rows = await prisma.orderVerificationEvent.findMany({
    where: { orderId, orgId: session.orgId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  if (rows.length > 0) {
    // Rows written before a label could be resolved, or whose Admin has since changed, fall back
    // to the live Admin row, then to a neutral phrase — never to a raw id.
    const missing = [...new Set(rows.filter((r) => !r.actorLabel).map((r) => r.adminId))];
    const admins = missing.length
      ? await prisma.admin.findMany({
          where: { id: { in: missing }, orgId: session.orgId },
          select: { id: true, name: true, email: true },
        })
      : [];
    const byId = new Map(admins.map((a) => [a.id, a.name?.trim() || a.email]));
    return rows.map((r) => ({
      action: r.action,
      at: r.createdAt.toISOString(),
      actor: r.actorLabel ?? byId.get(r.adminId) ?? "an organizer",
      note: r.note,
      utr: r.utr,
    }));
  }

  const o = await prisma.order.findFirst({
    where: { id: orderId, orgId: session.orgId },
    select: { verifiedAt: true, verifiedByAdminId: true, verificationNote: true },
  });
  if (!o) return [];

  const legacy = o.verificationNote ? LEGACY_REJECTION.exec(o.verificationNote) : null;
  if (!legacy && !o.verifiedAt) return [];

  const adminId = legacy ? legacy[2] : o.verifiedByAdminId;
  const admin = adminId
    ? await prisma.admin.findFirst({
        where: { id: adminId, orgId: session.orgId },
        select: { name: true, email: true },
      })
    : null;
  const actor = admin ? admin.name?.trim() || admin.email : "an organizer";

  if (legacy) {
    const parsed = new Date(legacy[1]);
    return [
      {
        action: "REJECTED",
        at: Number.isNaN(parsed.getTime()) ? new Date(0).toISOString() : parsed.toISOString(),
        actor,
        note: legacy[4]?.trim() || null,
        utr: legacy[3] ?? null,
      },
    ];
  }
  return [
    {
      action: "VERIFIED",
      at: o.verifiedAt!.toISOString(),
      actor,
      note: o.verificationNote?.trim() || null,
      utr: null,
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Registration answers — the organizer read path `/dashboard/orders/[id]` is missing
//
// `src/lib/registration-forms.ts` has a complete rendering engine (`restoreForm` +
// `renderAnswers`) and, until now, zero consumers under `src/app/**` — organizers collect
// t-shirt sizes and emergency contacts they cannot see. This closes that gap.
//
// Rendered **through `Order.formSnapshot`**, never the live `RegistrationField` rows — the
// whole point of the snapshot is that archiving, renaming or re-optioning a field after this
// order was placed must not change what it shows. `restoreForm()` throws on a snapshot version
// this build does not understand; that is treated as a display fault local to this card, not a
// reason to 500 an otherwise-fine order page.
// ─────────────────────────────────────────────────────────────────────────────

export type OrderAnswersState =
  | { kind: "none" }
  | { kind: "unreadable"; detail: string }
  | {
      kind: "ready";
      perOrder: RenderedAnswer[];
      /** Keyed by `Ticket.id`. A ticket with no per-ticket answers is simply absent here rather
       * than mapped to `[]`, so the card can skip rendering a heading for it. */
      perTicket: Record<string, RenderedAnswer[]>;
      /**
       * `"stored"` — read from `RegistrationAnswer` rows, written when the order was paid.
       * `"submitted"` — the order has not minted yet, so these are the buyer's validated answers
       * as they sit in `Order.formSnapshot.checkout`. Tickets do not exist, hence `attendees`
       * (positional, by seat) instead of a `perTicket` map keyed by ticket id.
       */
      source: "stored" | "submitted";
      attendees: SubmittedAttendeeAnswers[];
    };

export type SubmittedAttendeeAnswers = {
  /** 1-based seat number, as the card prints it. */
  seat: number;
  name: string;
  tierName: string | null;
  answers: RenderedAnswer[];
};

/**
 * One order's registration answers, rendered through its snapshot.
 *
 * Org-scoped the same way `loadOrder` is (`where: { id, orgId: session.orgId }`), as a
 * standalone query rather than an extra `include` on `loadOrder` — this reads two extra
 * relations (`Order.answers` and every `Ticket.answers`) that no other consumer of `loadOrder`
 * needs, and `loadOrder` already has other in-flight edits landing on it this phase.
 *
 * Returns `"none"` only when there is genuinely nothing to show — no snapshot and no stored
 * answer anywhere on the order — so the card can render nothing rather than an empty shell for
 * the (still common) case of an event with no registration form at all. A snapshot that exists
 * but whose fields the buyer left blank still renders: `renderAnswers()` keeps a stable row per
 * field, blank or not, which is the point.
 */
export async function loadOrderRegistrationAnswers(
  session: Session,
  orderId: string
): Promise<OrderAnswersState> {
  const order = await prisma.order.findFirst({
    where: { id: orderId, orgId: session.orgId },
    select: {
      formSnapshot: true,
      answers: { select: { fieldId: true, value: true, valueJson: true } },
      tickets: {
        orderBy: { id: "asc" },
        select: {
          id: true,
          answers: { select: { fieldId: true, value: true, valueJson: true } },
        },
      },
    },
  });
  if (!order) return { kind: "none" };

  const hasAnyAnswer =
    order.answers.length > 0 || order.tickets.some((t) => t.answers.length > 0);
  if (order.formSnapshot === null && !hasAnyAnswer) return { kind: "none" };

  let snapshot;
  try {
    snapshot = restoreForm(order.formSnapshot);
  } catch (err) {
    // A wrong `version`, or a shape `snapshotFieldSchema` cannot parse — a historical or
    // programming fault, not something this organizer did. Surfaced as a card-local notice so
    // the rest of the order page (money, tickets, refunds) still renders.
    const detail = err instanceof FormEngineError ? err.message : "Unreadable form snapshot";
    return { kind: "unreadable", detail };
  }

  // Nothing stored and nothing minted: an order still waiting on payment (or on a human to verify
  // a UPI claim), cancelled or failed. Its answers exist only in the checkout envelope.
  if (!hasAnyAnswer && order.tickets.length === 0) {
    const envelope = readEnvelope(order.formSnapshot);
    if (envelope) {
      return renderSubmittedAnswers(session, orderId, snapshot, envelope);
    }
  }

  const perOrder = renderAnswers(snapshot, order.answers, { scope: "PER_ORDER" });
  const perTicket: Record<string, RenderedAnswer[]> = {};
  for (const t of order.tickets) {
    const rendered = renderAnswers(snapshot, t.answers, { scope: "PER_TICKET" });
    if (rendered.length > 0) perTicket[t.id] = rendered;
  }

  return { kind: "ready", perOrder, perTicket, source: "stored", attendees: [] };
}

/**
 * An unpaid order's answers, from the envelope.
 *
 * The rows are produced by `buildAnswerRows()` — the same conversion `markOrderPaid()` runs —
 * against placeholder ticket ids, then handed to the same `renderAnswers()` as the stored path.
 * A second encoder here is how a pending order and its paid self would end up showing the same
 * answer two ways. Nothing is written: the placeholders never leave this function.
 */
async function renderSubmittedAnswers(
  session: Session,
  orderId: string,
  snapshot: ReturnType<typeof restoreForm>,
  envelope: NonNullable<ReturnType<typeof readEnvelope>>
): Promise<OrderAnswersState> {
  const seatIds = envelope.submission.tickets.map((_, i) => `seat:${i}`);
  let rows;
  try {
    rows = buildAnswerRows({
      orderId,
      fields: snapshot.fields,
      submission: envelope.submission,
      ticketIds: seatIds,
    });
  } catch (err) {
    const detail = err instanceof FormEngineError ? err.message : "Unreadable submitted answers";
    return { kind: "unreadable", detail };
  }

  const stored = (r: { fieldId: string; value: string | null; valueJson: unknown }): StoredAnswer => ({
    fieldId: r.fieldId,
    value: r.value,
    valueJson: r.valueJson,
  });
  const perOrder = renderAnswers(
    snapshot,
    rows.filter((r) => r.orderId !== null).map(stored),
    { scope: "PER_ORDER" }
  );

  // Tier names, org-scoped: the plan's ids come from a JSON column and are not trusted.
  const tierIds = [...new Set(envelope.plan.map((p) => p.ticketTypeId))];
  const tiers = tierIds.length
    ? await prisma.ticketType.findMany({
        where: { id: { in: tierIds }, event: { orgId: session.orgId } },
        select: { id: true, name: true },
      })
    : [];
  const tierName = new Map(tiers.map((t) => [t.id, t.name]));

  const attendees: SubmittedAttendeeAnswers[] = seatIds.map((seatId, i) => ({
    seat: i + 1,
    name: envelope.attendees[i]?.name ?? "",
    tierName: tierName.get(envelope.plan[i]?.ticketTypeId ?? "") ?? null,
    answers: renderAnswers(
      snapshot,
      rows.filter((r) => r.ticketId === seatId).map(stored),
      { scope: "PER_TICKET" }
    ),
  }));

  return {
    kind: "ready",
    perOrder,
    perTicket: {},
    source: "submitted",
    attendees: attendees.filter((a) => a.answers.length > 0),
  };
}

/** One `?source=` / `?content=` value as a Prisma filter — see `loadOrders()`. */
function linkFilter(value: string): Prisma.StringNullableFilter<"Order"> | null {
  if (value === ATTRIBUTION_FILTER_NONE) return null;
  return { equals: escapeIlike(value), mode: "insensitive" };
}
