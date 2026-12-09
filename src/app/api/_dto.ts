import type {
  AdminRole,
  EventCategory,
  EventStatus,
  FeeBearer,
  OrderStatus,
  OrgPlan,
  Organization,
  PaymentMode,
  Event as PrismaEvent,
  PromoCode,
  PromoType,
  RefundStatus,
  TicketType,
} from "@prisma/client";
import type { ForwardTarget } from "@/lib/whatsapp-forward";
import type { GatewayFee } from "@/lib/platform-fees";
import type { WhatsAppSwitchView } from "@/lib/whatsapp-switch-rules";
import { resolveOrgLimits, type OrgLimits } from "@/lib/plan-limits";
import type {
  OrderRefundSummary,
  ProcessRefundResult,
  QueuedRefund,
  RefundLine,
  RefundQuote,
  RefundTicketSkip,
  RefundSkipReason,
  VoidAndQueueRefundResult,
} from "@/lib/refunds";

/**
 * The wire contract. `ef-ui` imports these types (type-only, so nothing server-side is pulled
 * into a client bundle) and builds its forms and tables against them.
 *
 * Underscore-prefixed and not named `route.ts`, so Next never routes it.
 *
 * Two rules this file exists to enforce:
 *   1. Every date crosses the wire as an ISO 8601 string. `NextResponse.json` would do that
 *      silently, but then the declared type would be `Date` and lie to the client. The mappers
 *      convert explicitly so the type is the truth.
 *   2. A DTO is an allowlist, never `...row`. `scannerPinHash`, payout details and the
 *      inventory counters only appear where they are meant to.
 */

const iso = (d: Date): string => d.toISOString();
const isoOrNull = (d: Date | null): string | null => (d ? d.toISOString() : null);

// ─────────────────────────────────────────────────────────────────────────────
// Organization
// ─────────────────────────────────────────────────────────────────────────────

/** Public-ish organization profile. Every admin, whatever their role, may read this. */
export type OrgDto = {
  id: string;
  name: string;
  slug: string;
  about: string | null;
  logoUrl: string | null;
  website: string | null;
  supportEmail: string | null;
  supportPhone: string | null;
  verified: boolean;
  createdAt: string;
  /**
   * Direct-UPI collection settings — where BUYERS send money, and what rail new events default
   * to. Visible to every admin, whatever their role: `collectionVpa` is printed on the public
   * checkout page for anyone to see, so gating it behind OWNER inside the org's own dashboard
   * would protect nothing. **This is deliberately not `finance.payoutVpa`** — that field is
   * where WE pay the organizer and stays OWNER-only below. See the comment on
   * `Organization.collectionVpa` in prisma/schema.prisma and on `collectionVpa` in
   * `orgUpdateSchema` (src/lib/validations.ts) for why the two must never be merged into one
   * "vpa" field.
   */
  collectionVpa: string | null;
  collectionVpaName: string | null;
  defaultPaymentMode: PaymentMode;
  /**
   * Brand accent colour for this organization's public pages, e.g. `#1F6FEB`. `null` when
   * unset. Validated at the DB level (`Organization.brandColor`'s CHECK) and again in
   * `orgUpdateSchema` against the identical pattern, so a value accepted by `PUT /api/org`
   * can never fail the constraint. Visible to every admin, same reasoning as `logoUrl`.
   */
  brandColor: string | null;
  /**
   * Fee configuration and payout details. `null` for anyone below OWNER — the fields are
   * absent from the payload entirely rather than blanked, so a UI cannot render an empty
   * form and imply the values are unset.
   */
  finance: OrgFinanceDto | null;
  /**
   * Where the organizer's own WhatsApp notifications go (`Organization.notificationPhone`, e.g.
   * "New booking for …"). `null` for anyone below OWNER, like `finance`: it is a private number,
   * deliberately not `supportPhone`, which is printed on public pages.
   */
  notifications: {
    notificationPhone: string | null;
    /**
     * Every WhatsApp gate for this org and the verdict (`resolveWhatsAppSwitch()`): the owner's
     * own switch is `orgEnabled`; the rest are read-only here and explain why the switch alone
     * may not be enough. `null` when the caller did not load it.
     */
    whatsapp: WhatsAppSwitchView | null;
  } | null;
  /**
   * The Razorpay Connect rail (PLAN-RAZORPAY-CONNECT.md). NEVER carries a token, encrypted or
   * not - by construction, because the loader selects status columns only.
   */
  razorpayConnect: RazorpayConnectDto;
  /**
   * The org's plan and what it allows, operator overrides applied (`resolveOrgLimits()` in
   * src/lib/plan-limits.ts). Visible to every admin: a
   * MANAGER sizing a tier or adding a question needs the limit as much as an OWNER does, and it
   * is not finance data. The server enforces it regardless; this is so the UI can say so first.
   */
  plan: OrgPlan;
  planLimits: OrgLimits;
};

/**
 * `configured` and `connected` are visible to every admin (a MANAGER's "Publish now" needs
 * them). The rest is `null` below OWNER and whenever the org never connected: the account id
 * and who connected it are settings-card detail, not something a scanner login needs.
 * `connected` is false for a revoked row (history), where `issue` may still be set.
 */
export type RazorpayConnectDto = {
  /** The platform has the OAuth app and encryption key set; false hides the Connect button. */
  configured: boolean;
  connected: boolean;
  accountId: string | null;
  mode: "test" | "live" | null;
  issue: "AUTH" | "ACCOUNT" | null;
  refreshExpiresAt: string | null;
  connectedAt: string | null;
  connectedByAdminId: string | null;
};

export type OrgFinanceDto = {
  /**
   * The *effective* take rate on this org's GATEWAY orders (`resolveGatewayFee()`), and whether
   * it is the org's own override or the platform rate it inherits. Read-only here: only the
   * operator sets either (`POST /api/admin/fees`). `null` only if the org row vanished mid-request.
   */
  gatewayFee: GatewayFee | null;
  feeBearer: FeeBearer;
  payoutAccountName: string | null;
  payoutAccountLast4: string | null;
  payoutIfsc: string | null;
  /**
   * The full VPA, not a masked one. It rides inside `finance`, which is `null` for anyone below
   * OWNER, so this is the same allowlist the bank details already sit behind — do not lift it
   * out to the top level of `OrgDto` to render on a shared screen.
   */
  payoutVpa: string | null;
};

export function toOrgDto(
  org: Organization,
  includeFinance: boolean,
  razorpayConnect: RazorpayConnectDto,
  /** `loadGatewayFee(orgId)`; read only when `includeFinance`, so pass `null` otherwise. */
  gatewayFee: GatewayFee | null = null,
  /** `loadWhatsAppSwitchView(org)`; read only when `includeFinance`, so pass `null` otherwise. */
  whatsapp: WhatsAppSwitchView | null = null
): OrgDto {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    about: org.about,
    logoUrl: org.logoUrl,
    website: org.website,
    supportEmail: org.supportEmail,
    supportPhone: org.supportPhone,
    verified: org.verified,
    createdAt: iso(org.createdAt),
    collectionVpa: org.collectionVpa,
    collectionVpaName: org.collectionVpaName,
    defaultPaymentMode: org.defaultPaymentMode,
    brandColor: org.brandColor,
    finance: includeFinance
      ? {
          gatewayFee,
          feeBearer: org.feeBearer,
          payoutAccountName: org.payoutAccountName,
          payoutAccountLast4: org.payoutAccountLast4,
          payoutIfsc: org.payoutIfsc,
          payoutVpa: org.payoutVpa,
        }
      : null,
    notifications: includeFinance ? { notificationPhone: org.notificationPhone, whatsapp } : null,
    razorpayConnect,
    plan: org.plan,
    planLimits: resolveOrgLimits(org.plan, org.planOverrides),
  };
}

/** POST /api/org/bootstrap */
export type OrgBootstrapDto = {
  orgId: string;
  slug: string;
  adminId: string;
  role: AdminRole;
};

// ─────────────────────────────────────────────────────────────────────────────
// TicketType
// ─────────────────────────────────────────────────────────────────────────────

export type TierDto = {
  id: string;
  eventId: string;
  name: string;
  description: string | null;
  pricePaise: number;
  sortOrder: number;
  /** Optional heading this tier sits under on the public list. `null` renders it ungrouped. */
  groupName: string | null;
  /** Orders groups against each other; `sortOrder` orders tiers within one. */
  groupSortOrder: number;
  /** Age floor in whole years, measured at the event's start. `null` admits everybody. */
  minAgeYears: number | null;
  quantityTotal: number;
  /**
   * Read-only here. Only `src/lib/inventory.ts` (phase 3) writes these — no route does.
   * Exposed because the tier editor has to show why a reduction was refused.
   */
  quantityHeld: number;
  quantitySold: number;
  quantityAvailable: number;
  minPerOrder: number;
  maxPerOrder: number;
  /** A ticket on this tier mints a meal coupon at payment time. */
  includesMeal: boolean;
  salesStartAt: string | null;
  salesEndAt: string | null;
  hidden: boolean;
  /** Comp-invite tier: public checkout cannot hold a seat on it at all. */
  inviteOnly: boolean;
  archivedAt: string | null;
};

export function toTierDto(tier: TicketType): TierDto {
  return {
    id: tier.id,
    eventId: tier.eventId,
    name: tier.name,
    description: tier.description,
    pricePaise: tier.pricePaise,
    sortOrder: tier.sortOrder,
    groupName: tier.groupName,
    groupSortOrder: tier.groupSortOrder,
    minAgeYears: tier.minAgeYears,
    quantityTotal: tier.quantityTotal,
    quantityHeld: tier.quantityHeld,
    quantitySold: tier.quantitySold,
    quantityAvailable: Math.max(
      0,
      tier.quantityTotal - tier.quantityHeld - tier.quantitySold
    ),
    minPerOrder: tier.minPerOrder,
    maxPerOrder: tier.maxPerOrder,
    includesMeal: tier.includesMeal,
    salesStartAt: isoOrNull(tier.salesStartAt),
    salesEndAt: isoOrNull(tier.salesEndAt),
    hidden: tier.hidden,
    inviteOnly: tier.inviteOnly,
    archivedAt: isoOrNull(tier.archivedAt),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Event
// ─────────────────────────────────────────────────────────────────────────────

/** Row shape for the dashboard event list. Deliberately lighter than `EventDto`. */
export type EventListItemDto = {
  id: string;
  slug: string;
  title: string;
  summary: string | null;
  bannerUrl: string | null;
  category: EventCategory;
  status: EventStatus;
  startsAt: string;
  endsAt: string;
  timezone: string;
  isOnline: boolean;
  city: string | null;
  venueName: string | null;
  publishedAt: string | null;
  tierCount: number;
  createdAt: string;
  /**
   * Which rail this event's buyers pay on. Snapshotted onto each `Order.paymentModeSnapshot`
   * at checkout — this is the *live* setting, not any particular order's history.
   */
  paymentMode: PaymentMode;
  /** `Event.hiddenFromPublic`: unlisted from `/` and the org page; `/e/<slug>` still sells. */
  hiddenFromPublic: boolean;
};

export type EventDto = EventListItemDto & {
  description: string | null;
  onlineUrl: string | null;
  venueAddress: string | null;
  state: string | null;
  pincode: string | null;
  latitude: number | null;
  longitude: number | null;
  /** Whether a door PIN is configured. The PIN itself — and its hash — never leaves the
   * database; only this boolean and the timestamp below do. */
  hasScannerPin: boolean;
  /** When the current PIN was set, powering "PIN set DD/MM/YYYY" in the dashboard. `null`
   * when no PIN has ever been set. Written only by `setEventScannerPin()`
   * (src/lib/auth.ts) via `PUT /api/events/[id]/scanner-pin`. */
  scannerPinSetAt: string | null;
  /** Whether holders may hand a ticket on. Enforced in `initiateTransfer()`, not in a route. */
  transfersEnabled: boolean;
  /** Ticket-holder-only group link (`Event.attendeeGroupUrl`). Safe here: this DTO is only ever
   * served to MANAGER+ on the event's own org. Never add it to a public shape. */
  attendeeGroupUrl: string | null;
  /** Event-wide sales cutoff, or `null` for none. Enforced inside `takeHold()`. */
  registrationClosesAt: string | null;
  cancelledAt: string | null;
  updatedAt: string;
  tiers: TierDto[];
};

export function toEventListItemDto(
  event: PrismaEvent & { _count?: { ticketTypes: number } }
): EventListItemDto {
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    summary: event.summary,
    bannerUrl: event.bannerUrl,
    category: event.category,
    status: event.status,
    startsAt: iso(event.startsAt),
    endsAt: iso(event.endsAt),
    timezone: event.timezone,
    isOnline: event.isOnline,
    city: event.city,
    venueName: event.venueName,
    publishedAt: isoOrNull(event.publishedAt),
    tierCount: event._count?.ticketTypes ?? 0,
    createdAt: iso(event.createdAt),
    paymentMode: event.paymentMode,
    hiddenFromPublic: event.hiddenFromPublic,
  };
}

export function toEventDto(
  event: PrismaEvent & { ticketTypes?: TicketType[] }
): EventDto {
  const tiers = event.ticketTypes ?? [];
  return {
    ...toEventListItemDto({ ...event, _count: { ticketTypes: tiers.length } }),
    description: event.description,
    onlineUrl: event.onlineUrl,
    venueAddress: event.venueAddress,
    state: event.state,
    pincode: event.pincode,
    latitude: event.latitude,
    longitude: event.longitude,
    hasScannerPin: Boolean(event.scannerPinHash),
    scannerPinSetAt: isoOrNull(event.scannerPinSetAt),
    transfersEnabled: event.transfersEnabled,
    attendeeGroupUrl: event.attendeeGroupUrl,
    registrationClosesAt: isoOrNull(event.registrationClosesAt),
    cancelledAt: isoOrNull(event.cancelledAt),
    updatedAt: iso(event.updatedAt),
    tiers: tiers.map(toTierDto),
  };
}

/** GET /api/events */
export type EventListDto = {
  events: EventListItemDto[];
  total: number;
  limit: number;
  offset: number;
};

/**
 * Message for a refused `quantityTotal` reduction.
 *
 * `ApiResponse` has exactly two branches and the failure branch carries a string, so the
 * numbers go in the sentence rather than in a sibling field — the union stays the one shape
 * every handler returns. The tier editor can show this verbatim, which is the difference
 * between a usable error and a support ticket.
 *
 * These are counts of the caller's own tickets, not record ids, so nothing leaks.
 */
export function tierCapacityConflictMessage(t: {
  quantityHeld: number;
  quantitySold: number;
}): string {
  const floor = t.quantitySold + t.quantityHeld;
  return `Capacity cannot go below ${floor} — ${t.quantitySold} sold and ${t.quantityHeld} currently held`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Refunds — PLAN-REFUNDS-SCANNER.md §R4. `src/lib/refunds.ts` owns the domain types; every
// mapper here does exactly one thing beyond a passthrough — turn a `Date` into an ISO string —
// because that is the one place a DTO silently lying about its own type would slip in.
// ─────────────────────────────────────────────────────────────────────────────

export type RefundTicketSkipDto = {
  ticketId: string;
  reason: RefundSkipReason;
  checkedInAt: string | null;
  code: string | null;
  attendeeName: string | null;
};

function toRefundTicketSkipDto(skip: RefundTicketSkip): RefundTicketSkipDto {
  return {
    ticketId: skip.ticketId,
    reason: skip.reason,
    checkedInAt: isoOrNull(skip.checkedInAt),
    code: skip.code,
    attendeeName: skip.attendeeName,
  };
}

export type RefundLineDto = RefundLine;

export type RefundFeeBreakdownDto = {
  chargedPaise: number;
  bearer: FeeBearer;
  alreadyReturnedPaise: number;
  returningPaise: number;
  retainedAfterPaise: number;
};

export type RefundQuoteDto = {
  orderId: string;
  orgId: string;
  eventId: string;
  reference: string;
  orderStatus: OrderStatus;
  totalPaise: number;
  refundedPaise: number;
  remainingPaise: number;
  amountPaise: number;
  feePortionPaise: number;
  ticketPortionPaise: number;
  clampedPaise: number;
  ticketIds: string[];
  skipped: RefundTicketSkipDto[];
  lines: RefundLineDto[];
  moneyOnly: boolean;
  resultingOrderStatus: OrderStatus;
  isFullRefund: boolean;
  fee: RefundFeeBreakdownDto;
};

function toRefundQuoteDto(quote: RefundQuote): RefundQuoteDto {
  return {
    orderId: quote.orderId,
    orgId: quote.orgId,
    eventId: quote.eventId,
    reference: quote.reference,
    orderStatus: quote.orderStatus,
    totalPaise: quote.totalPaise,
    refundedPaise: quote.refundedPaise,
    remainingPaise: quote.remainingPaise,
    amountPaise: quote.amountPaise,
    feePortionPaise: quote.feePortionPaise,
    ticketPortionPaise: quote.ticketPortionPaise,
    clampedPaise: quote.clampedPaise,
    ticketIds: quote.ticketIds,
    skipped: quote.skipped.map(toRefundTicketSkipDto),
    lines: quote.lines,
    moneyOnly: quote.moneyOnly,
    resultingOrderStatus: quote.resultingOrderStatus,
    isFullRefund: quote.isFullRefund,
    fee: quote.fee,
  };
}

export type QueuedRefundDto = {
  id: string;
  orgId: string;
  orderId: string;
  amountPaise: number;
  feePortionPaise: number;
  /** Exactly what was voided — see `QueuedRefund`'s doc comment. Empty for a goodwill refund. */
  ticketIds: string[];
  status: RefundStatus;
  requestKey: string | null;
  razorpayRefundId: string | null;
  reason: string | null;
  createdAt: string;
};

function toQueuedRefundDto(refund: QueuedRefund): QueuedRefundDto {
  return {
    id: refund.id,
    orgId: refund.orgId,
    orderId: refund.orderId,
    amountPaise: refund.amountPaise,
    feePortionPaise: refund.feePortionPaise,
    ticketIds: refund.ticketIds,
    status: refund.status,
    requestKey: refund.requestKey,
    razorpayRefundId: refund.razorpayRefundId,
    reason: refund.reason,
    createdAt: iso(refund.createdAt),
  };
}

/** POST /api/refunds success body. */
export type RefundCreateDto = {
  refund: QueuedRefundDto;
  /** True when a refund with this idempotency key already existed and nothing new was
   * written — the double-clicked button. `refund` is the original row either way. */
  alreadyQueued: boolean;
  /** Null only when `alreadyQueued` — the authoritative quote computed under the order lock. */
  quote: RefundQuoteDto | null;
  order: { refundedPaise: number; status: OrderStatus } | null;
  /**
   * `releaseSoldSeats()`'s per-ticket outcome, verbatim (mirrors `quote.skipped` when a quote
   * is present) — so a caller renders "2 already refunded, 1 was scanned at 19:42" without
   * having to know whether to look at the top level or drill into a possibly-null quote.
   */
  skipped: RefundTicketSkipDto[];
};

export function toRefundCreateDto(
  result: Extract<VoidAndQueueRefundResult, { ok: true }>
): RefundCreateDto {
  const quote = result.quote ? toRefundQuoteDto(result.quote) : null;
  return {
    refund: toQueuedRefundDto(result.refund),
    alreadyQueued: result.alreadyQueued,
    quote,
    order: result.order,
    skipped: quote?.skipped ?? [],
  };
}

/** GET /api/refunds — plain org-scoped list (no `orderId` filter). */
export type RefundListDto = {
  refunds: QueuedRefundDto[];
  total: number;
  limit: number;
  offset: number;
};

export function toRefundListDto(
  refunds: QueuedRefund[],
  total: number,
  limit: number,
  offset: number
): RefundListDto {
  return { refunds: refunds.map(toQueuedRefundDto), total, limit, offset };
}

/** GET /api/refunds?orderId=... — one order's refund state, including the fee actually
 * retained (computed by `getOrderRefundSummary()`, never recomputed here). */
export type OrderRefundSummaryDto = {
  orderId: string;
  totalPaise: number;
  refundedPaise: number;
  remainingPaise: number;
  fee: RefundFeeBreakdownDto;
  refunds: QueuedRefundDto[];
};

export function toOrderRefundSummaryDto(
  summary: OrderRefundSummary
): OrderRefundSummaryDto {
  return {
    orderId: summary.orderId,
    totalPaise: summary.totalPaise,
    refundedPaise: summary.refundedPaise,
    remainingPaise: summary.remainingPaise,
    fee: summary.fee,
    refunds: summary.refunds.map(toQueuedRefundDto),
  };
}

/** POST /api/refunds/[id]/retry. No `Date` field to convert — passed through as-is. */
export type RefundRetryDto = ProcessRefundResult;

// ─────────────────────────────────────────────────────────────────────────────
// Manifest — PLAN-REFUNDS-SCANNER.md §S3
// ─────────────────────────────────────────────────────────────────────────────

/** One ticket's offline-verifiable entry. Deliberately minimal — id, a truncated HMAC, the
 * printable code, attendee name and tier name. No email, no phone, no answers: this leaves
 * the building on a shared door device. */
export type ManifestTicketDto = {
  id: string;
  hmac: string;
  code: string;
  name: string;
  tierName: string;
  /**
   * When the server latched this ticket in, or null. Lets every phone count the whole event's
   * progress and refuse a rescan made on *another* phone while offline — docs/scanner/
   * PROPOSAL-progress.md §A. Advisory: the check-in endpoint's conditional UPDATE is still the
   * only latch, and a phone treats this as evidence for amber, never as a check-in.
   */
  checkedInAt: string | null;
  /** Who latched it, resolved by `checkedInByLabel()` exactly as the 409 resolves it. */
  checkedInBy: string | null;
};

/**
 * One meal coupon's offline-verifiable entry — the `MealCoupon` analogue of `ManifestTicketDto`.
 * `hmac` comes from `manifestHmacForMeal()` (`src/lib/meal-coupons.ts`), the same truncated,
 * per-key-version match key `manifestHmacFor()` produces for tickets, so the counter scanner can
 * verify a scanned coupon against the cached manifest by string comparison alone. `name` is the
 * ticket's attendee name at the moment this page was cut — a snapshot, same caveat as everywhere
 * else a name rides along with an id.
 */
export type ManifestMealDto = {
  couponId: string;
  code: string;
  ticketId: string;
  name: string;
  hmac: string;
  /** When the coupon was collected, or null — the cut-time half of the delta's `redeemed`. */
  redeemedAt: string | null;
};

/** GET /api/events/[id]/manifest */
export type EventManifestDto = {
  eventId: string;
  keyVersion: string;
  issuedAt: string;
  ttlSeconds: number;
  tickets: ManifestTicketDto[];
  /**
   * One entry per ISSUED ticket that has a meal coupon (a tier with `includesMeal`). Scoped to
   * the same page of tickets as `tickets` above — a scanner paging through `nextCursor` collects
   * both lists across pages exactly the way it already does for `tickets`.
   */
  meals: ManifestMealDto[];
  /** Keyset cursor for the next page; `null` when this page is the last one. */
  nextCursor: string | null;
  /** HMAC over the rest of this object (stable key order), so a tampered cache is detectable
   * offline without a network round trip. */
  signature: string;
};

export type ManifestRevocationDto = {
  id: string;
  status: "REFUNDED" | "VOIDED";
};

/** GET /api/events/[id]/manifest/delta?since=... — revocations and renames. */
export type EventManifestDeltaDto = {
  eventId: string;
  keyVersion: string;
  issuedAt: string;
  revoked: ManifestRevocationDto[];
  /**
   * Tickets ISSUED since `since` — sold, imported or re-issued after the cached list was cut.
   *
   * **This is not an optimisation, it is the difference between a working door and a broken
   * one.** Without it a scanner that cached a manifest before the last ticket sold refuses
   * every later attendee as unknown, forever, because nothing else ever re-downloads the list.
   * That is not hypothetical: on 2026-08-08 a manifest cached four days early held 2 of 51
   * tickets and the door turned away 96% of the event. See PRODUCTION-HARDENING §1.9.
   */
  added: ManifestTicketDto[];
  /**
   * Entries whose displayed details changed since `since` — today, only a ticket that changed
   * hands via `TicketTransfer`.
   *
   * Full `ManifestTicketDto` entries rather than a `{id, name}` patch, so the scanner can fold
   * them in with the same upsert-by-id it already uses for additions (`applyDelta`). A bespoke
   * patch shape would be a second merge path to keep correct, and the door is the worst place
   * to discover that only one of them was.
   */
  renamed: ManifestTicketDto[];
  /**
   * Meal coupons a scanner should (re-)learn about since `since`: newly issued (mirrors `added`)
   * or attached to a renamed ticket (mirrors `renamed` — the coupon's `name` snapshot goes stale
   * the same way a ticket's does). Upserted by `couponId`, the same pattern `applyDelta` already
   * uses for `added`/`renamed` tickets.
   */
  mealsAdded: ManifestMealDto[];
  /**
   * Coupons collected since `since`. Mirrors `revoked` for tickets — a coupon redeemed at one
   * food stall must show as gone at every other stall's cached manifest within seconds of
   * reconnecting, the same "stale cache" problem `revoked` exists to shorten.
   *
   * Named `redeemed`, not `mealsRedeemed` — the scanner PWA's `deltaSync()`
   * (`src/components/scan/scanner-screen.tsx`) reads `body.data?.redeemed` directly through its
   * own `parseRedemptions()`, which also accepts a bare `couponId` string or a `by`/`redeemedBy`
   * attribution field; this route sends the richer `{ couponId, redeemedAt }` shape.
   */
  redeemed: { couponId: string; redeemedAt: string }[];
  /**
   * Tickets checked in since `since`, from any scanner — mirrors `redeemed` for meals. Upserted by
   * `ticketId` into the cached manifest. Advisory, like `ManifestTicketDto.checkedInAt`.
   */
  checkedIn: { ticketId: string; checkedInAt: string; by: string }[];
  signature: string;
};

// ─────────────────────────────────────────────────────────────────────────────
// Orders
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/orders/[id]/resend — what actually went out.
 *
 * `toEmails` is echoed back deliberately: the organizer pressing "Resend" is usually acting on
 * "they didn't get it", and the single most common cause is that the address on the order is not
 * the address they are checking. Showing it turns a blind retry into a diagnosis.
 *
 * A **list**, because a ticket that has been transferred goes to its new holder and not to the
 * buyer. An order where one seat of four changed hands sends two emails, and naming only the
 * buyer would report a delivery the new holder's copy did not have.
 */
export type OrderResendDto = {
  toEmails: string[];
  resentAt: string;
};

// ─────────────────────────────────────────────────────────────────────────────
// Direct UPI collection — the organizer-facing verification queue
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The four payment-rail facts every Order-shaped DTO carries once a second rail exists.
 *
 * `paymentMode` is `Order.paymentModeSnapshot` — the rail *this order* was placed on, never
 * `Event.paymentMode`, which can move under a live event without changing what an already-placed
 * order means (CLAUDE.md, "Payment — dual-path idempotency" / the schema note on
 * `Order.paymentModeSnapshot`). No live route in this wave returns a full order-detail payload —
 * `/dashboard/orders/[id]` reads the database directly rather than through this file — but the
 * shape is fixed here so a future `GET /api/orders/[id]` (or any other consumer built against
 * `_dto.ts`) cannot disagree with `POST /api/orders/[id]/verify-payment` and `.../reject-payment`
 * about what these four columns are called.
 */
export type OrderPaymentDto = {
  paymentMode: PaymentMode;
  upiUtr: string | null;
  paymentClaimedAt: string | null;
  verifiedAt: string | null;
};

/**
 * `POST /api/orders/[id]/verify-payment` success body.
 *
 * `recipients` is `FulfillResult.recipients` verbatim, from the same mint-and-deliver path
 * every other confirmation rail uses (`markOrderPaidManually()` → `fulfillOrder()`) — never
 * re-derived via `groupByCurrentHolder()` here. CLAUDE.md is explicit about why: a panel naming
 * an address the send skipped sends the organizer chasing "she never got it" to the wrong inbox.
 * Empty when delivery was not attempted or reported nothing sent.
 */
export type OrderVerifyDto = {
  orderId: string;
  status: "PAID";
  ticketCount: number;
  verifiedAt: string;
  recipients: string[];
};

/**
 * `POST /api/orders/[id]/reject-payment` success body. `clearedUtr` is the reference that was
 * on the order before this call — reported because the column itself is now `null`, so this is
 * the only place that reference is still visible after a rejection.
 */
export type OrderRejectDto = {
  orderId: string;
  clearedUtr: string | null;
  rejectedAt: string;
};

// ─────────────────────────────────────────────────────────────────────────────
// Order stats and export — the manual stand-in for the `reconcile-orders` sweep, which has a
// handler but no schedule pointing at it (`vercel.json` is `{ "crons": [] }`).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `GET /api/orders/stats` — every number computed with a Postgres `groupBy`/`count`/`aggregate`,
 * never by fetching rows and counting them in JS (CLAUDE.md, "Order search" makes the same point
 * about filtering; the same reasoning applies to aggregation once an org has thousands of orders).
 *
 *   - `leads` — orders stuck at `PENDING`: someone who started checkout and never finished. The
 *     row already exists before payment, so this is not an estimate.
 *   - `paid` — orders that successfully took money (`PAID` or `PARTIALLY_REFUNDED`; the latter
 *     did pay, and later gave some of it back).
 *   - `refunded` — orders with any refund activity (`REFUNDED` or `PARTIALLY_REFUNDED`).
 *   - `revenuePaise` — `SUM(totalPaise - refundedPaise)` over every order that ever took money
 *     (`PAID`, `PARTIALLY_REFUNDED`, `REFUNDED`), i.e. what is currently retained, not what was
 *     ever charged.
 *   - `conversionBps` — `paid / (leads + paid)`, in basis points, `0` when the denominator is 0.
 *   - `upiAwaitingVerification` — `PENDING` orders with a UTR claimed but not yet verified,
 *     using the `@@index([orgId, status, paymentClaimedAt])` CLAUDE.md documents for exactly
 *     this screen.
 *   - `stuckPaidNoTicket` — `PAID` orders with zero tickets. Structurally should be
 *     unreachable (minting shares a transaction with the status flip — CLAUDE.md, "Payment —
 *     dual-path idempotency"), which is exactly why it is worth counting rather than assuming
 *     away: it is the number that would have caught the 2026-08-18 incident by hand.
 */
export type OrderStatsDto = {
  leads: number;
  paid: number;
  refunded: number;
  revenuePaise: number;
  conversionBps: number;
  upiAwaitingVerification: number;
  stuckPaidNoTicket: number;
};

// ─────────────────────────────────────────────────────────────────────────────
// Order → WhatsApp resend
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `POST /api/orders/[id]/whatsapp` success body — "Resend ticket on WhatsApp", through Omnly.
 *
 * `toPhone` is the number the queued messages are addressed to, reported by
 * `resendOrderTicketsWhatsApp()` rather than re-derived — the same reason `OrderResendDto.toEmails`
 * is. One number, not a list: WhatsApp goes to the booking's buyer only, and only for tickets they
 * still hold (a transferred ticket is not resent to the buyer, whose link was rotated away).
 *
 * `queued` is how many messages this press wrote; 0 means a racing press already queued the same
 * resend. Queued is not delivered — the badge on the order shows what happened next.
 */
export type OrderWhatsappDto = {
  toPhone: string;
  queued: number;
  resentAt: string;
};

/**
 * `GET /api/orders/[id]/whatsapp-forward` success body — the *manual* rail, and not a send.
 *
 * One entry per current holder, each carrying a finished `wa.me` URL for the organizer's own
 * WhatsApp to open. Nothing has been delivered when this returns, which is why there is no
 * `resentAt` to report: `OrderWhatsappDto` describes what a send reached, this describes what a
 * send *would* say.
 *
 * A list for the same reason as `toEmails`/`toPhones` — a transferred ticket belongs to its new
 * holder — and the split is `buildOrderForwards()`, so the panel and the message cannot disagree
 * about which links are in which chat. `phone: null` on a target is ordinary: WhatsApp opens its
 * contact picker instead of a chat.
 */
export type OrderWhatsappForwardDto = {
  targets: ForwardTarget[];
};

// ─────────────────────────────────────────────────────────────────────────────
// Meal coupon redemption
// ─────────────────────────────────────────────────────────────────────────────

/** `POST /api/coupons/[id]/redeem` success body. */
export type MealCouponRedeemDto = {
  code: string;
  ticketId: string;
  attendeeName: string;
  tierName: string;
  redeemedAt: string;
};

/**
 * The **same three values** `CheckinForbiddenReason` uses — not a parallel vocabulary. A coupon
 * hangs off a ticket, so `redeemMealCoupon()`'s `TICKET_NOT_VALID` (the underlying ticket was
 * refunded or voided) is reported here as `REFUNDED`, exactly the label the check-in route
 * already uses for that same condition. A counter operator and a door operator read the same
 * word for the same fact, and the scanner PWA's shared rejection copy (`rejectionCopy()` in
 * `scanner-screen.tsx`) depends on the two routes never inventing their own reason strings.
 */
export type MealCouponRedeemForbiddenReason = "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE";

// ─────────────────────────────────────────────────────────────────────────────
// Branding image uploads
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `POST /api/org/logo` and `POST /api/org/event-banner` success body.
 *
 * The client only strictly needs `url` — it writes that into the field the organizer was
 * already editing. `width`/`height` let the control show what was actually stored, which is not
 * always what was picked: the server contains a large image within a ceiling, so an organizer
 * who uploads a 4000 px poster should be able to see it landed at 1600.
 *
 * **Both are `0` when `sharp` could not be loaded** (`src/lib/blob.ts` degrades to storing the
 * original bytes on the magic-byte verdict alone). Zero is the honest answer there — the server
 * genuinely does not know the dimensions — and the control must print nothing rather than
 * render "0 × 0".
 */
export type UploadedImageDto = {
  url: string;
  contentType: string;
  width: number;
  height: number;
};

// ─────────────────────────────────────────────────────────────────────────────
// PromoCode
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A promo code as the dashboard sees it.
 *
 * `redemptions` is here and `maxRedemptions` is here, and **`redemptionsRemaining` is here as
 * well rather than being left to the client to subtract.** The cap alone does not answer the
 * question an organizer is actually asking, and a client-side subtraction is a second place the
 * `null`-means-unlimited rule has to be remembered — which is exactly how one screen ends up
 * rendering "-3 left" for an unlimited code.
 *
 * `redemptions` is read-only on the wire. It is written only by the conditional UPDATE inside
 * `redeemPromoCode()`, and `promoUpdateSchema` does not accept it in either direction.
 */
export type PromoDto = {
  id: string;
  eventId: string | null;
  code: string;
  type: PromoType;
  valueBps: number | null;
  valuePaise: number | null;
  /** Fewest tickets a cart must hold for the code to apply; `null` is no minimum. */
  minQuantity: number | null;
  maxRedemptions: number | null;
  redemptions: number;
  /** `null` when `maxRedemptions` is null — unlimited, not zero. */
  redemptionsRemaining: number | null;
  startsAt: string | null;
  endsAt: string | null;
  active: boolean;
  createdAt: string;
};

export function toPromoDto(promo: PromoCode): PromoDto {
  return {
    id: promo.id,
    eventId: promo.eventId,
    code: promo.code,
    type: promo.type,
    valueBps: promo.valueBps,
    valuePaise: promo.valuePaise,
    minQuantity: promo.minQuantity,
    maxRedemptions: promo.maxRedemptions,
    redemptions: promo.redemptions,
    /*
     * Clamped at zero. `redemptions` can legitimately equal the cap, and a cap lowered below a
     * count already taken is allowed (the code simply stops working) — so the subtraction can
     * go negative, and "-4 remaining" is not a thing to render.
     */
    redemptionsRemaining:
      promo.maxRedemptions === null
        ? null
        : Math.max(0, promo.maxRedemptions - promo.redemptions),
    startsAt: isoOrNull(promo.startsAt),
    endsAt: isoOrNull(promo.endsAt),
    active: promo.active,
    createdAt: iso(promo.createdAt),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Comp invites
// ─────────────────────────────────────────────────────────────────────────────

/**
 * One issued comp ticket, as `POST /api/events/[id]/invites` reports it.
 *
 * **`delivered` and `deliveryError` are first-class fields, not an afterthought.** A minted
 * ticket and a sent email are two outcomes, and this route can succeed at the first while
 * failing the second — that is `fulfillOrder()`'s standing posture, and it is the everyday case
 * in local development, where `unusableBaseUrl()` refuses to mail a `localhost` link. A DTO that
 * reported only success would let the dashboard say "invite sent" over a mail that never left,
 * which is how somebody arrives at a door expecting to be on a list nobody told them about.
 *
 * `recipients` comes from the sender (`FulfillResult.recipients`) rather than being re-derived
 * from the request, for the reason `OrderResendDto.toEmails` gives: deriving "who did this go
 * to" a second time is how a toast ends up naming an address the mail never reached.
 *
 * No ticket token, deliberately. `OrderTicketRow` carries none either — a bearer credential in a
 * dashboard response is exposed on every render, not only when somebody means to share it.
 */
export type InviteDto = {
  orderId: string;
  reference: string;
  ticketCount: number;
  delivered: boolean;
  deliveryError: string | null;
  recipients: string[];
};

/** `PUT /api/org/slug` (QA D10). `changed` is false when the slug submitted was already current. */
export type OrgSlugDto = { slug: string; previousSlug: string; changed: boolean };
