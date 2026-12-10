import type { EventCategory, FieldSemantic, FieldType } from "@prisma/client";

/**
 * Shared, non-secret constants. BLUEPRINT.md §7: city list, category labels, and
 * marketing copy live here as exported constants, never inlined in components.
 *
 * This file is shared-ownership (BUILD-PLAN.md §1) — it is written once in phase 0 and
 * touched thereafter only by the phase-owning agent, serially.
 *
 * The type-only `EventCategory` import is erased at build time, so client components can
 * import from this module without pulling in the Prisma runtime.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Cities — the /[city] discovery surface
// ─────────────────────────────────────────────────────────────────────────────

export type City = {
  /** Lowercase slug. Matches Event.city and is the /[city] route segment. */
  readonly slug: string;
  readonly label: string;
  readonly state: string;
};

/**
 * India only for MVP (BLUEPRINT.md §1.3). `generateStaticParams` for /[city] and
 * /[city]/[category] iterates this list, so adding a city is a deploy, not a migration.
 */
export const CITIES = [
  { slug: "bengaluru", label: "Bengaluru", state: "Karnataka" },
  { slug: "mumbai", label: "Mumbai", state: "Maharashtra" },
  { slug: "delhi", label: "Delhi", state: "Delhi" },
  { slug: "hyderabad", label: "Hyderabad", state: "Telangana" },
  { slug: "pune", label: "Pune", state: "Maharashtra" },
  { slug: "chennai", label: "Chennai", state: "Tamil Nadu" },
  { slug: "kolkata", label: "Kolkata", state: "West Bengal" },
  { slug: "ahmedabad", label: "Ahmedabad", state: "Gujarat" },
  { slug: "jaipur", label: "Jaipur", state: "Rajasthan" },
  { slug: "kochi", label: "Kochi", state: "Kerala" },
] as const satisfies readonly City[];

export const CITY_SLUGS = CITIES.map((c) => c.slug);

export function getCity(slug: string): City | undefined {
  return CITIES.find((c) => c.slug === slug);
}

// ─────────────────────────────────────────────────────────────────────────────
// Categories — mirrors the EventCategory enum in prisma/schema.prisma
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Keyed by the Prisma enum, so adding an EventCategory member without a label here is a
 * type error rather than a blank chip in the UI.
 */
export const CATEGORY_LABELS: Record<EventCategory, string> = {
  ENTERTAINMENT: "Entertainment",
  TECH: "Tech",
  BUSINESS: "Business",
  WORKSHOP: "Workshops",
  SPORTS_FITNESS: "Sports & Fitness",
  TRAVEL_ADVENTURE: "Travel & Adventure",
  COMMUNITY: "Community",
  EDUCATION: "Education",
  OTHER: "Other",
};

/** URL segment for /[city]/[category]. */
export const CATEGORY_SLUGS: Record<EventCategory, string> = {
  ENTERTAINMENT: "entertainment",
  TECH: "tech",
  BUSINESS: "business",
  WORKSHOP: "workshops",
  SPORTS_FITNESS: "sports-fitness",
  TRAVEL_ADVENTURE: "travel-adventure",
  COMMUNITY: "community",
  EDUCATION: "education",
  OTHER: "other",
};

export type CategoryOption = {
  readonly value: EventCategory;
  readonly slug: string;
  readonly label: string;
};

export const CATEGORIES: readonly CategoryOption[] = (
  Object.keys(CATEGORY_LABELS) as EventCategory[]
).map((value) => ({
  value,
  slug: CATEGORY_SLUGS[value],
  label: CATEGORY_LABELS[value],
}));

export function getCategoryBySlug(slug: string): CategoryOption | undefined {
  return CATEGORIES.find((c) => c.slug === slug);
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform invariants
// ─────────────────────────────────────────────────────────────────────────────

export const CURRENCY = "INR";
export const LOCALE = "en-IN";

/** Display timezone. Event times are stored UTC with an explicit `timezone` column. */
export const DEFAULT_TIMEZONE = "Asia/Kolkata";

/** Checkout hold TTL — BLUEPRINT.md §4.1. cron/release-holds is the safety net. */
export const HOLD_TTL_MINUTES = 10;

/**
 * Hold TTL for an order on the **direct UPI** rail (`PaymentMode.UPI_VPA`), in minutes.
 *
 * Three hours, and the number is a judgement about which failure is more expensive.
 *
 * `HOLD_TTL_MINUTES` is 10 because a gateway checkout is one uninterrupted machine-paced
 * sequence: the buyer is redirected, pays, and Razorpay's webhook confirms within seconds. This
 * rail has a **human** in it twice. The buyer leaves the page, opens their UPI app, pays, hunts
 * for a 12-digit UTR in a transaction receipt, and types it back in — minutes, not seconds. Then
 * an organizer has to open their bank app, find the credit and approve it, and that step happens
 * on a person's schedule, not a request's.
 *
 * The two ways this number can be wrong are not symmetric:
 *
 *   - **Too short** and the buyer has genuinely paid real money into the organizer's account
 *     while the reap put their seats back on sale. Verification then hits `HOLD_EXPIRED`,
 *     `markOrderPaid()` refuses to mint (correctly — the seats may already belong to somebody
 *     else) and queues a refund the organizer has to make **by hand**, because there is no
 *     gateway on this rail to refund through. That is a support incident with somebody's money
 *     sitting in the wrong place.
 *   - **Too long** and an abandoned cart freezes inventory that nobody is going to buy. That is
 *     visible, self-healing, and costs a temporary `SOLD_OUT` on a tier.
 *
 * So the TTL is sized for the second-worst case rather than the best one: long enough for an
 * organizer to notice a claim and act on it within the same working session, short enough that
 * one abandoned checkout cannot hold seats for a whole day. Twenty-four hours was considered and
 * rejected — on a small tier it hands a single abandoned cart the power to close the event.
 *
 * `createPendingOrder()` clamps this so a hold never runs far past the point the event stops
 * being sellable — which is `endsAt`, not `startsAt`; see `upiHoldTtlMinutes()` in
 * `src/lib/checkout.ts`, which also says why `HOLD_TTL_MINUTES` remains the floor even for an
 * event ending sooner than that. It does **not** extend on claim: a claimed but
 * unverified order keeps the TTL it was created with, which is the behaviour the
 * `upi_vpa_collection` migration describes ("the hold keeps its normal TTL and expires if nobody
 * ever verifies").
 */
export const VPA_HOLD_TTL_MINUTES = 180;

/**
 * Fallback social card, for every page with no image of its own.
 *
 * Root-relative on purpose — `metadataBase` in `src/app/layout.tsx` resolves it, so the same
 * constant is correct on localhost, on a preview deployment and in production.
 *
 * Each page has to reach for this itself. Next replaces the whole `openGraph` object when a
 * child route defines one rather than merging field by field, so a default set only in the
 * root layout never reaches `/e/[slug]` or `/o/[orgSlug]` — both of which build their own.
 * That is exactly how the Outskill event went out with a blank preview card.
 */
export const OG_DEFAULT_IMAGE = "/og-default.png";
export const OG_DEFAULT_ALT = "EventsForge — ticketing and registrations for events in India";

// ─────────────────────────────────────────────────────────────────────────────
// Branding image uploads — shared by the client control and the server
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The upload cap, in bytes. BLUEPRINT.md §4.5 and `.claude/agents/ef-forms.md`: "Cap at 5 MB
 * and a fixed extension allowlist; an unbounded upload field is a liability."
 *
 * **This lives here rather than in `src/lib/blob.ts` because both halves need it.** The upload
 * control pre-checks a file before spending a 5 MB round trip on something the server will
 * refuse; the server re-checks because a client check is a convenience and never a guard. Two
 * copies of the number is exactly the drift CLAUDE.md's "five things have exactly one
 * definition" section exists to stop — and a client component cannot import `blob.ts`, which
 * pulls `@vercel/blob` and its Node dependencies into the browser bundle.
 */
export const MAX_IMAGE_UPLOAD_BYTES = 5 * 1024 * 1024;

/**
 * What an organizer may upload for a logo or an event banner.
 *
 * The server decides the real answer from the file's magic bytes (`sniffImageFormat()` in
 * `src/lib/blob.ts`) — this list is the `accept` attribute and the client-side pre-check, both
 * of which the uploader controls and neither of which is evidence of anything.
 *
 * **SVG is absent on purpose.** It is XML text with no magic number, so it would defeat the
 * server's one real control, and it can carry `<script>` that runs if the stored URL is opened
 * directly. It is also not rendered by WhatsApp, Slack or iMessage share cards, and both of
 * these fields feed OpenGraph images — so an SVG logo would silently produce a blank preview.
 */
export const UPLOADABLE_IMAGE_MIME = ["image/png", "image/jpeg", "image/webp"] as const;

/** The `accept` attribute for the file input. Derived, never written out a second time. */
export const UPLOAD_ACCEPT_ATTR = UPLOADABLE_IMAGE_MIME.join(",");

/**
 * What the composer writes for a tier the organizer marked **Unlimited**.
 *
 * There is no unlimited capacity in the schema: `TicketType.quantityTotal` is a required
 * non-nullable `Int`, `tierBase.quantityTotal` bounds it at 1,000,000, and
 * `TicketType_quantity_check` backs the counters at the DB level. Modelling a true absence of
 * a limit would mean a nullable column, a migration to relax that CHECK, and an audit of every
 * read in `src/lib/inventory.ts` — the one file CLAUDE.md says not to touch casually.
 *
 * So "Unlimited" is a **label over a very large number**, and two consequences follow that are
 * worth knowing rather than discovering:
 *
 *   - This is exactly the Zod maximum, so an unlimited tier sits at the ceiling and cannot be
 *     edited upward. That is the intended trade — nothing sells a million seats.
 *   - CSV exports and the API report the number, not the word. Only the UI says "Unlimited".
 */
export const UNLIMITED_CAPACITY = 1_000_000;

/**
 * At or above this, a capacity is *displayed* as "Unlimited" rather than as a number.
 *
 * A floor rather than an equality test, because an unlimited tier stops equalling
 * `UNLIMITED_CAPACITY` the moment somebody buys a seat — availability is
 * `quantityTotal - held - sold`, so the number a page renders is 999,993, not 1,000,000. A
 * genuinely huge real tier reads as "Unlimited" too, which is the better of the two lies:
 * "142,000 available" tells an attendee nothing they did not already know.
 */
export const UNLIMITED_CAPACITY_FLOOR = 100_000;

// ── Razorpay Connect (PLAN-RAZORPAY-CONNECT.md) ────────────────────────────────────────────────

/**
 * What `GET /api/org/razorpay/callback` redirects back with: `/dashboard/settings?razorpay=<x>`.
 * The URL carries only this enum; every sentence is ours, never anything from the query string.
 */
export const RAZORPAY_CONNECT_OUTCOMES = {
  connected: { tone: "success", text: "Razorpay account connected." },
  denied: {
    tone: "info",
    text: "Razorpay was not connected: the request was declined on Razorpay's page.",
  },
  invalid_state: {
    tone: "error",
    text: "That connection attempt expired or came from another browser. Press Connect Razorpay to start again.",
  },
  owner_only: {
    tone: "error",
    text: "Only an owner of this organization can connect a Razorpay account.",
  },
  account_in_use: {
    tone: "error",
    text: "That Razorpay account is already connected to another organization. Disconnect it there first, or use a different account.",
  },
  plan_limit: {
    tone: "error",
    text: "Selling through your own Razorpay account is not included in your plan. Use Direct UPI, or ask IntelliForge to move you to a larger plan.",
  },
  not_configured: {
    tone: "error",
    text: "Connecting a Razorpay account is not available on this platform yet.",
  },
  rate_limited: {
    tone: "error",
    text: "Too many connection attempts. Wait a few minutes and try again.",
  },
  error: {
    tone: "error",
    text: "Something went wrong while connecting Razorpay. Nothing was saved; try again.",
  },
} as const;

export type RazorpayConnectOutcome = keyof typeof RAZORPAY_CONNECT_OUTCOMES;

/** Reconnect is offered once the refresh token has this long (or less) left. */
export const RAZORPAY_RECONNECT_WINDOW_DAYS = 30;

/** Where an organizer finishes Razorpay's own account activation (KYC). */
export const RAZORPAY_DASHBOARD_URL = "https://dashboard.razorpay.com";

/** The "How buyers pay" choice for the connected rail, one label per surface density. */
export const RAZORPAY_CONNECT_LABELS = {
  short: "Your Razorpay account",
  long: "Your Razorpay account — money goes straight to your Razorpay balance, no platform fee",
  hint: "Buyers pay through Razorpay into your own account. Refunds are sent from it too.",
  unavailable: "Your Razorpay account (not available yet)",
  notConnected:
    "Connect your Razorpay account in Settings to publish on this rail (owners only).",
} as const;

/**
 * The IntelliForge Razorpay gateway (`PaymentMode.GATEWAY`): buyers pay into IntelliForge's own
 * merchant account and the organizer is paid out through the settlement ledger. Retired for new
 * choices on 2026-12-04, re-opened on 2026-12-06. The only rail with a platform fee, so every
 * label says so — never with a number, because the rate is per organization and set by the
 * operator (src/lib/platform-fees.ts); the Billing page shows the real figure.
 */
export const GATEWAY_LABELS = {
  short: "IntelliForge Razorpay",
  long: "IntelliForge Razorpay — cards, UPI and netbanking; we pay you out, minus a platform fee",
  hint: "Buyers pay through Razorpay into IntelliForge's account. We pay you out, minus a platform fee shown on your Billing page.",
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Homepage copy — `src/app/page.tsx` and `src/components/public/home/*`
// ─────────────────────────────────────────────────────────────────────────────
//
// **Every claim below names its source.** The homepage is the most-read surface we have and the
// one with no reviewer between a sentence and a prospect, so a line that cannot point at the
// file that makes it true does not ship. When a source changes, grep this block.
//
// Things deliberately NOT claimed (2026-12-05): Razorpay / card payments on new events (the
// Connect rail is built but has not carried a real payment — CLAUDE.md "The third rail"), GST
// or invoices (nothing in the repo), payout timing beyond "it is already yours" on UPI, and any
// customer, count or testimonial.

/** A help article id, e.g. `"organizers/promo-codes"`. Resolved to an href by `helpHref()`. */
type HelpId = import("@/lib/help/registry").HelpArticleId;

export type HomeOutcome = {
  readonly key: "sell" | "register" | "scan";
  readonly eyebrow: string;
  readonly title: string;
  readonly body: string;
  readonly points: readonly string[];
  readonly help: HelpId;
  readonly helpLabel: string;
};

export const HOME_OUTCOMES: readonly HomeOutcome[] = [
  {
    key: "sell",
    eyebrow: "Sell",
    title: "Free and paid tickets, one page",
    // prisma TicketType.pricePaise/quantityTotal/salesStartAt/salesEndAt; promo-codes.mdx;
    // getting-paid-to-your-upi-id.mdx + verifying-a-upi-payment.mdx (buyer → organizer VPA,
    // organizer approves); markOrderPaid reason FREE (₹0 skips payment).
    body: "Set up ticket types with their own price, capacity and sales window. Buyers pay by UPI straight to your own UPI ID, and you confirm each payment.",
    points: ["Free tickets skip payment entirely", "Promo codes with usage caps", "On Direct UPI, your money never passes through us"],
    help: "organizers/ticket-types-and-capacity",
    helpLabel: "Ticket types and capacity",
  },
  {
    key: "register",
    eyebrow: "Register",
    title: "Ask exactly what you need",
    // prisma FieldType (TEXT…FILE), FieldScope PER_ORDER/PER_TICKET; registration-questions.mdx;
    // the-attendee-list.mdx (CSV export).
    body: "Add your own registration questions — short answers, choices, dates, phone numbers, checkboxes — once per order or for every ticket.",
    points: ["Answers per attendee, not just per buyer", "Export the attendee list as CSV", "Questions can be required or optional"],
    help: "organizers/registration-questions",
    helpLabel: "Registration questions",
  },
  {
    key: "scan",
    eyebrow: "Scan",
    title: "Check people in from any phone",
    // install-the-scanner-and-sign-in.mdx ("nothing to download from an app store and no
    // EventsForge account"); download-the-list-and-scan-offline.mdx; check-in conditional
    // UPDATE (CLAUDE.md "Check-in") → duplicate scans are refused with when/by whom.
    body: "Volunteers open the scanner in their phone's browser with a door PIN. Download the list once and it keeps scanning without signal, then syncs.",
    points: ["Nothing to install, no staff accounts", "Works offline at the venue", "Second scan of a ticket is caught"],
    help: "door/download-the-list-and-scan-offline",
    helpLabel: "Scanning offline",
  },
];

/** "Create, publish, scan". Sources: create-and-publish-an-event.mdx (event + first ticket
 *  type on one screen; draft or publish), setting-the-door-pin.mdx. */
export const HOME_STEPS = [
  { n: "1", title: "Create", body: "Name the event and its first ticket type on one screen." },
  { n: "2", title: "Publish", body: "Your event gets its own page and link to share." },
  { n: "3", title: "Scan", body: "Set a door PIN and hand the scanner link to your volunteers." },
] as const;

/** Trust facts. Each is true of every new event today (Direct UPI is the default rail). */
export const HOME_TRUST = [
  {
    // when-you-get-paid.mdx: "You are already paid… it never passes through us at any point."
    title: "Paid straight to you",
    body: "On Direct UPI the buyer pays your own UPI ID. The money never passes through us, so there is no payout to wait for.",
  },
  {
    // attendees/getting-a-refund.mdx ("the organizer… sets the refund policy and decides each
    // request"); refunding-a-direct-upi-payment.mdx; refunds void the ticket (refunds.ts).
    title: "Refunds on your terms",
    body: "You set the refund policy and decide each request. A refunded ticket stops working at the door, and the refund is recorded against the order.",
  },
  {
    // CLAUDE.md "Check-in" + "The PWA and the door scanner": HMAC-signed QR, scanner holds no
    // signing secret, one check-in per ticket.
    title: "Tickets that can't be copied in",
    body: "Every ticket carries a signed QR. The scanner can only recognise tickets we issued, and each one gets in once.",
  },
] as const;

/**
 * **Facts the owner has not supplied yet.** `null` means "unknown": the slot renders a visible
 * TODO in development and **nothing at all in production** (`TodoSlot`, asserted by
 * `tests/unit/home-placeholders.test.ts`). Fill a value in and the real copy renders instead.
 * Never fill one with a guess.
 */
export const HOME_PENDING: {
  /** A support email or WhatsApp number shown on the homepage, e.g. "support@…". */
  supportContact: string | null;
  /** How GST / invoices are handled for organizers. Nothing in the repo states it. */
  gstInvoices: string | null;
  /** A real organizer quote, with attribution the organizer has approved. */
  organizerQuote: { quote: string; name: string; event: string } | null;
  /** The price of a plan above Free, as display text (e.g. "₹… per month"). */
  paidPlanPrice: string | null;
} = {
  supportContact: null,
  gstInvoices: null,
  organizerQuote: null,
  paidPlanPrice: null,
};

/**
 * The one pricing statement on the homepage. Sources: choosing-how-buyers-pay.mdx ("No platform
 * fee is charged on either rail"; Direct UPI "nobody takes a cut"); plan-limits.ts PLAN_LIMITS
 * .FREE and ticket-types-and-capacity.mdx "On the Free plan" (1 live event, 100 seats/event).
 * The Free limits are derived from PLAN_LIMITS at render, never retyped here.
 */
export const HOME_PRICING = {
  platformFee: "₹0",
  // Qualified since 2026-12-06: the IntelliForge Razorpay gateway is a live rail again and is the
  // one rail that carries a platform fee, so an unqualified "₹0" stopped being true.
  platformFeeLabel: "platform fee on Direct UPI and your own Razorpay account",
  gateway: "No gateway charge on Direct UPI — buyers pay you directly",
  larger: "Bigger events: ask us to move you to a larger plan",
} as const;

/**
 * The one organizer call to action, used verbatim everywhere on the public surface. "free" is
 * honest because the Free plan exists and charges nothing (HOME_PRICING states its limits).
 * Always `/sign-up`: the person clicking has no account yet.
 */
/**
 * `shortLabel` is the phone header's form only (below `sm`): the header also carries the
 * wordmark, "Sign in" and the theme toggle, and the full label wraps it onto two lines at
 * 360-390px. Every other placement uses `label`.
 */
export const PRIMARY_CTA = {
  label: "Create your event, free",
  shortLabel: "Create event",
  href: "/sign-up",
} as const;

/**
 * Event-type cards. Every field is a real builder field: `type` is a Prisma `FieldType`, and a
 * `semantic` is a built-in `FieldSemantic` whose label comes from `FIELD_SEMANTIC_LABELS`, so
 * nothing here can name a field the builder cannot make. No FILE fields — the Free plan does
 * not include them. Sources for the "why" lines: FieldScope PER_TICKET (answers per attendee),
 * TicketType.minAgeYears measured at Event.startsAt (eligibility.test.ts),
 * RegistrationField.optionLimits ("approximate"), the-attendee-list.mdx (CSV export).
 */
export type HomeSegmentField = { readonly type: FieldType } & (
  | { readonly semantic: FieldSemantic; readonly label?: never }
  | { readonly label: string; readonly semantic?: never }
);

export const HOME_SEGMENTS: readonly {
  readonly key: string;
  readonly title: string;
  readonly why: string;
  readonly fields: readonly HomeSegmentField[];
}[] = [
  {
    key: "treks",
    title: "Treks",
    why: "Emergency details for every trekker on the booking, not just the person who paid.",
    fields: [
      { semantic: "EMERGENCY_CONTACT_NAME", type: "TEXT" },
      { semantic: "EMERGENCY_CONTACT_PHONE", type: "PHONE" },
      { semantic: "BLOOD_GROUP", type: "SELECT" },
    ],
  },
  {
    key: "marathons",
    title: "Marathons",
    why: "Age limits per race category, checked against date of birth on race day, and T-shirt sizes with approximate caps.",
    fields: [
      { semantic: "TSHIRT_SIZE", type: "SELECT" },
      { semantic: "DATE_OF_BIRTH", type: "DATE" },
      { semantic: "EMERGENCY_CONTACT_PHONE", type: "PHONE" },
    ],
  },
  {
    key: "conferences",
    title: "Conferences",
    why: "Know who is in the room and order the right lunches, with every answer in the attendee CSV.",
    fields: [
      { label: "Company", type: "TEXT" },
      { label: "Role", type: "TEXT" },
      { label: "Dietary preference", type: "SELECT" },
    ],
  },
  {
    key: "workshops",
    title: "Workshops",
    why: "Pitch the session at the right level before anyone walks in.",
    fields: [
      { label: "Experience level", type: "SELECT" },
      { label: "What do you hope to learn?", type: "TEXTAREA" },
      { label: "Bringing a laptop?", type: "CHECKBOX" },
    ],
  },
];

/**
 * Most rows any one list in a manifest delta carries. The route caps each list here, and the
 * door scanner treats a list that comes back exactly this long as truncated and downloads the
 * whole manifest instead — otherwise the rows past the cap would never arrive. Client-safe on
 * purpose: both sides must agree on the number.
 */
export const MANIFEST_DELTA_LIMIT = 10_000;

/**
 * How far before the last delta's cut the scanner asks from again. Covers a check-in stamped
 * just before a cut but committed just after it, and clock skew between server instances. The
 * overlap is harmless: every delta list merges idempotently (upsert by id, set union, earliest
 * time wins).
 */
export const MANIFEST_DELTA_OVERLAP_MS = 60_000;
