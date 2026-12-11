import { z } from "zod";
import { attributionSchema } from "@/lib/attribution";
import { MAX_LIVE_EVENTS_OVERRIDE, MAX_SEATS_PER_EVENT_OVERRIDE } from "@/lib/plan-limits";
import { isValidVpa } from "@/lib/upi";
import {
  DEFAULT_PHONE_COUNTRY_CODE,
  E164_PATTERN,
  normalizeE164,
} from "@/lib/registration-forms";

/**
 * Shared request schemas. One definition per shape, used by the route handler and (later) by
 * the dashboard form, so client and server cannot disagree about what is valid.
 *
 * Conventions from BLUEPRINT.md §7:
 *   - money is `Int` paise, never a float
 *   - datetimes arrive as ISO 8601 strings and are stored UTC; `timezone` is a real column,
 *     so nothing here may fall back to the server's zone
 */

// ─────────────────────────────────────────────────────────────────────────────
// Primitives
// ─────────────────────────────────────────────────────────────────────────────

/** Lowercase, URL-safe, no leading/trailing/doubled hyphens. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, "Slug must be at least 3 characters")
  .max(80, "Slug must be at most 80 characters")
  .regex(SLUG_PATTERN, "Use lowercase letters, numbers and single hyphens");

/**
 * Best-effort slug from a title. Deterministic, so the same title always proposes the same
 * slug and a collision is a clean 409 rather than an accidental overwrite.
 */
export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

/** Paise. Non-negative integer — a float here is a bug, not a rounding preference. */
export const paiseSchema = z
  .number()
  .int("Amount must be a whole number of paise")
  .min(0, "Amount cannot be negative")
  .max(100_000_000, "Amount is too large");

/**
 * Phone. **Normalises into E.164 rather than merely checking for it** — the same shape (and the
 * same `normalizeE164`) the `PHONE` registration field has always used, so the buyer box at
 * checkout and a custom "contact number" field on the same page cannot disagree about whether
 * `98765 43210` is a phone number.
 *
 * A bare 10-digit number, a trunk zero, `00`-prefixed international dialling and a number that
 * already carries `+91` all land on one string, which is what stops the same person becoming two
 * `NotificationPreference` rows. An international number is never rewritten.
 *
 * ── Why a form may guess a country code and `whatsapp-share.ts` must not ──────────────────────
 *
 * `src/lib/whatsapp-share.ts` deliberately **strips** a phone rather than normalising it, and
 * that is not an inconsistency to tidy up later. There, the number picks the chat a bearer token
 * is pasted into with no human reading the result first, so guessing `+91` onto ten digits can
 * open a conversation with a real stranger; yielding no recipient at all (and therefore WhatsApp's
 * own chat picker) is the safe failure. Here, a person is looking at the field they just typed
 * and can correct what we show them. Same country code, opposite correct answers — do not make
 * the two "consistent".
 *
 * `E164_PATTERN` and `normalizeE164` are imported, never re-declared: CLAUDE.md's one-definition
 * rule, and a second copy of the country-code guess is exactly the drift it exists to stop.
 */
const PHONE_MAX_LENGTH = 24;

/** The one wording. Leads with what most people will type, since most people here are in India. */
const PHONE_ERROR = `Enter a valid phone number — 10 digits is fine, e.g. 9876543210 (or +${DEFAULT_PHONE_COUNTRY_CODE}9876543210)`;

/**
 * `allowBlank` decides only what `""` means, never what a *number* means.
 *
 * Blank is "not given", and it must stay blank rather than being normalised: `normalizeE164("")`
 * returns `"+"`, and `normalizeE164` of a null coerced to a string is worse. Every optional use
 * below goes through `optionalPhoneSchema` so no caller can reintroduce that by forgetting.
 */
function phoneField(allowBlank: boolean) {
  return z
    .string({ error: "Enter a phone number" })
    .trim()
    .max(PHONE_MAX_LENGTH, "That phone number is too long")
    .transform((raw) => (allowBlank && raw === "" ? "" : normalizeE164(raw)))
    .refine((value) => (allowBlank && value === "") || E164_PATTERN.test(value), PHONE_ERROR);
}

/** A phone number that must be there. Output is always E.164. */
export const phoneSchema = phoneField(false);

/**
 * A phone number that need not be there. `undefined` and `null` short-circuit untouched and `""`
 * survives as `""`, so `nullable()` below still reads it as "clear this column" and
 * `createPendingOrder()` still reads it as `null` — neither becomes `"+91"` or `"+"`.
 */
export const optionalPhoneSchema = phoneField(true).optional().nullable();

export const isoDateTimeSchema = z.iso.datetime({ offset: true });

/**
 * IANA zone. Validated against the runtime's own tz database rather than a hand-written list,
 * so "Asia/Kolkata" passes and "IST" does not.
 */
export const timezoneSchema = z.string().refine((tz) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, "Unknown timezone");

export const eventCategorySchema = z.enum([
  "ENTERTAINMENT",
  "TECH",
  "BUSINESS",
  "WORKSHOP",
  "SPORTS_FITNESS",
  "TRAVEL_ADVENTURE",
  "COMMUNITY",
  "EDUCATION",
  "OTHER",
]);

/** PATCH may set `status`; publish/unpublish is a status transition, not a separate route. */
export const eventStatusSchema = z.enum([
  "DRAFT",
  "PUBLISHED",
  "CANCELLED",
  "COMPLETED",
]);

/**
 * An optional absolute URL — `logoUrl`, `bannerUrl`, `website`, `onlineUrl`.
 *
 * **`z.url()` validates parseability, not scheme.** It accepts `javascript:alert(1)`,
 * `data:text/html,…`, `ftp://` and `mailto:` — verified against the installed Zod. Today every
 * consumer happens to be inert against those: an `<img src>` does not execute `javascript:`, and
 * the OpenGraph and JSON-LD sites are meta tags. It stops being inert the moment one of these
 * values reaches an `<a href>` or a CSS `url()`, and `onlineUrl` — the meeting link shown to
 * ticket holders — is the field most likely to.
 *
 * Restricting to http(s) is safe to apply retroactively precisely because no organizer can have
 * meant to store a `javascript:` URL. Note this is deliberately *not* a restriction to our own
 * blob host: the paste-a-URL path is retained by design, and an organizer serving their logo
 * from their own CDN must keep working — including on a `PUT /api/org` that only touches their
 * support phone number, since the whole object is revalidated every time.
 *
 * The length bound matches the column being unbounded text; a URL this long is a payload, not an
 * address.
 */
const optionalUrl = z
  .union([
    z
      .url()
      .max(2048, "That URL is too long")
      .refine((v) => /^https?:\/\//i.test(v), "Use an http:// or https:// address"),
    z.literal(""),
  ])
  .optional()
  .nullable();
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();

/**
 * Every rail. Mirrors `PaymentMode` in prisma/schema.prisma exactly.
 *
 * `GATEWAY` (IntelliForge's own Razorpay merchant account) was retired for new choices on
 * 2026-12-04 and **re-opened on 2026-12-06** beside Direct UPI and Razorpay Connect. It is the
 * only rail that charges a platform fee; the rate is the operator's (src/lib/platform-fees.ts).
 */
export const paymentModeSchema = z.enum(["UPI_VPA", "GATEWAY", "RAZORPAY_CONNECT"]);

// ─────────────────────────────────────────────────────────────────────────────
// Organization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * True when the payout UPI id (where IntelliForge pays the organizer) and the collection UPI id
 * (where buyers pay the organizer, printed publicly) are the same destination. VPAs are
 * case-insensitive at NPCI, so the comparison trims and lowercases; an empty or absent value on
 * either side is never "the same".
 *
 * Equal values are allowed — an organizer may well use one UPI id for both — but only when said
 * on purpose: the settings page has always warned that the two "must never hold the same value by
 * accident", and nothing enforced it (QA D4, 05/12/2026). Existing stored values are not touched;
 * the confirmation is asked for on the next save.
 */
export function sameVpa(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? "").trim().toLowerCase();
  const y = (b ?? "").trim().toLowerCase();
  return x !== "" && x === y;
}

export const SAME_VPA_CODE = "SAME_VPA";
export const SAME_VPA_MESSAGE =
  "Your payout UPI id and your collection UPI id are the same. Tick “Yes, these are intentionally the same” to save, or change one of them.";

export const orgBootstrapSchema = z.object({
  name: z.string().trim().min(2, "Name is required").max(120),
  /** Optional — derived from the name when absent. */
  slug: slugSchema.optional(),
});

export type OrgBootstrapInput = z.infer<typeof orgBootstrapSchema>;

/** `PUT /api/org/slug` -- the org's public `/o/<slug>` address (QA D10). */
export const orgSlugUpdateSchema = z.object({ slug: slugSchema }).strict();

export const orgUpdateSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    about: optionalText(2000),
    logoUrl: optionalUrl,
    website: optionalUrl,
    supportEmail: z.union([z.email(), z.literal("")]).optional().nullable(),
    /**
     * Printed on the public event page and in the ticket email, so an organizer types it once
     * and every attendee reads it. Accepts what they know their own number as — ten digits — and
     * stores E.164, exactly like the buyer box at checkout. `""` still clears the column.
     */
    supportPhone: optionalPhoneSchema,
    /**
     * The organizer's own WhatsApp number for "new booking" notifications — private, OWNER-only,
     * and never `supportPhone` (which is public). Indian mobiles only: Omnly is configured for +91,
     * and refusing here beats a notification that fails on every booking. `""` clears it.
     */
    notificationPhone: optionalPhoneSchema.refine(
      (value) => value == null || value === "" || /^\+91[6-9]\d{9}$/.test(value),
      "WhatsApp notifications can only go to an Indian mobile number (+91 followed by 10 digits)"
    ),
    /**
     * The organizer's own WhatsApp switch (`Organization.whatsappEnabled`). OWNER-only like every
     * field here. Its sibling `whatsappBlocked` is the operator's and is refused by the route,
     * not silently stripped by this schema — see `WHATSAPP_OPERATOR_ONLY` in `PUT /api/org`.
     */
    whatsappEnabled: z.boolean().optional(),
    feeBearer: z.enum(["BUYER", "ORGANIZER"]).optional(),
    payoutAccountName: optionalText(120),
    payoutAccountLast4: z
      .union([z.string().regex(/^\d{4}$/, "Last 4 digits only"), z.literal("")])
      .optional()
      .nullable(),
    payoutIfsc: z
      .union([
        z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "Invalid IFSC"),
        z.literal(""),
      ])
      .optional()
      .nullable(),
    /**
     * Payout UPI id (VPA), e.g. `girish@okhdfcbank`.
     *
     * Lowercased on the way in. VPAs are case-insensitive at NPCI, so storing `Girish@OKHDFCBank`
     * and `girish@okhdfcbank` as two different strings would make the same destination look like
     * a changed one in an audit of who was paid what.
     *
     * The pattern is Razorpay's own (`handle@bank`, 2–256 / 2–64) rather than a tighter guess.
     * It is a *shape* check and nothing more: a VPA that is well-formed and belongs to a
     * stranger passes, and UPI has no recall once a transfer completes. Whoever settles must
     * still confirm the payee name the UPI app shows before sending — see the note rendered
     * next to this field in `org-form.tsx`.
     */
    payoutVpa: z
      .union([
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(
            /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/,
            "Use a UPI id like name@bank"
          ),
        z.literal(""),
      ])
      .optional()
      .nullable(),
    /**
     * Where BUYERS send money on the direct-UPI rail. **Not `payoutVpa`.**
     *
     * `Organization.collectionVpa`'s schema comment is explicit about why these stay two
     * columns: this one is printed on the public checkout page and encoded into the UPI
     * intent link every anonymous buyer's phone opens — published, not protected. `payoutVpa`
     * is the opposite exposure class (OWNER-only, never rendered in full below that role). The
     * org route maps this field to `collectionVpa` and only that column; see the comment there.
     *
     * Validated with `isValidVpa()` from `src/lib/upi.ts` — the same function `buildUpiIntentUri()`
     * calls before ever encoding this into a link — rather than a second copy of the pattern, so
     * a VPA accepted here can never be one the checkout page then refuses to link.
     */
    collectionVpa: z
      .union([
        z
          .string()
          .trim()
          .toLowerCase()
          .refine(isValidVpa, "Use a UPI id like name@bank"),
        z.literal(""),
      ])
      .optional()
      .nullable(),
    /**
     * Advisory payee name shown on the checkout page before the buyer's UPI app opens. The bank
     * still shows whatever name is actually registered against `collectionVpa` — see
     * `buildUpiIntentUri()`.
     */
    collectionVpaName: optionalText(120),
    /**
     * Seeds `Event.paymentMode` for events created after this changes. Never moves a live
     * event's rail — `Event.paymentMode` is read at order creation and snapshotted, so this
     * column only ever affects the next `POST /api/events`.
     */
    defaultPaymentMode: paymentModeSchema.optional(),
    /**
     * `Organization.brandColor` — mirrors the DB CHECK exactly (`^#[0-9a-fA-F]{6}$` or NULL),
     * so a value this schema accepts can never fail the constraint at the database. `""` and
     * `null` both clear it via `nullable()` in the route, same as every other optional text
     * field on this schema.
     */
    brandColor: z
      .union([
        z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a 6-digit hex colour like #1F6FEB"),
        z.literal(""),
      ])
      .optional()
      .nullable(),
    /**
     * Not a column. Confirms that `payoutVpa` and `collectionVpa` are *intentionally* the same
     * UPI id (QA D4, 05/12/2026). Read by the refine below and by `PUT /api/org`, which also
     * checks it against the stored value when a body carries only one of the two; the handler's
     * update `data` is an explicit field list, so this can never be persisted.
     */
    acknowledgeSameVpa: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).filter((k) => k !== "acknowledgeSameVpa").length > 0, "Nothing to update")
  /*
   * Both arrive in one body (the settings form always sends both): refuse equal values unless
   * the owner ticked "these are intentionally the same". The handler repeats the check with the
   * stored value filling in whichever side the body left out, so a partial PUT cannot walk round
   * it.
   */
  .refine((v) => v.acknowledgeSameVpa === true || !sameVpa(v.payoutVpa, v.collectionVpa), {
    message: SAME_VPA_MESSAGE,
    path: ["acknowledgeSameVpa"],
  });

export type OrgUpdateInput = z.infer<typeof orgUpdateSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Event
// ─────────────────────────────────────────────────────────────────────────────

const eventBase = {
  title: z.string().trim().min(3, "Title is required").max(180),
  slug: slugSchema.optional(),
  summary: optionalText(300),
  description: optionalText(20_000),
  bannerUrl: optionalUrl,
  category: eventCategorySchema.optional(),
  startsAt: isoDateTimeSchema,
  endsAt: isoDateTimeSchema,
  timezone: timezoneSchema.optional(),
  isOnline: z.boolean().optional(),
  onlineUrl: optionalUrl,
  venueName: optionalText(180),
  venueAddress: optionalText(400),
  city: z
    .union([slugSchema, z.literal("")])
    .optional()
    .nullable(),
  state: optionalText(80),
  pincode: z
    .union([z.string().regex(/^\d{6}$/, "Invalid PIN code"), z.literal("")])
    .optional()
    .nullable(),
  latitude: z.number().min(-90).max(90).optional().nullable(),
  longitude: z.number().min(-180).max(180).optional().nullable(),
  /**
   * Which rail this event's buyers pay on. On create, absent means "seed from
   * `Organization.defaultPaymentMode`" (the route reads that, not the column default — see
   * `POST /api/events`); on update, absent means "leave it alone". Switching an event onto
   * `UPI_VPA` is unrestricted here — the refusal is at *publish* time
   * (`PATCH /api/events/[id]`), because a DRAFT event with no collection VPA yet is not a bug,
   * it is every event before its organizer finishes Settings.
   */
  paymentMode: paymentModeSchema.optional(),
  /**
   * Whether holders may hand a ticket on. Absent means "leave it alone" on update and "use the
   * column default (true)" on create.
   */
  transfersEnabled: z.boolean().optional(),
  /**
   * `Event.hiddenFromPublic` -- unlisted from `/` and the org page, and noindex. Not a sales
   * gate: `/e/<slug>` still sells. Absent means "leave it alone" / the column default (false).
   */
  hiddenFromPublic: z.boolean().optional(),
  /**
   * `Event.attendeeGroupUrl` — ticket holders only, see the schema note. **https only**, unlike
   * `optionalUrl`: this is printed as a button in an email and on a page a holder trusts, and a
   * plain-http invite is one a network in between can rewrite. Every real group-invite host
   * (WhatsApp, Telegram, Signal) serves https.
   */
  attendeeGroupUrl: z
    .union([
      z
        .url()
        .max(2048, "That URL is too long")
        .refine((v) => /^https:\/\//i.test(v), "Use an https:// link"),
      z.literal(""),
    ])
    .optional()
    .nullable(),
  /**
   * Event-wide sales cutoff. Refused if it falls after `endsAt` — `takeHold()` stops selling at
   * `endsAt` regardless, so a deadline past that point is a control that does nothing, and a
   * control that does nothing is worse than no control: the organizer believes registration is
   * governed by a date that has no effect.
   *
   * A deadline in the *past* is deliberately allowed. That is how an organizer closes entries
   * immediately, and refusing it would leave them setting a time one minute from now and
   * waiting.
   */
  registrationClosesAt: isoDateTimeSchema.optional().nullable(),
  /**
   * Deliberately absent. A PIN has to be scrypt-hashed before it is stored (migration 0003
   * dropped the plaintext `scannerPin` column for exactly this reason), so it cannot share a
   * schema with fields written verbatim — see `scannerPinSetSchema` below and
   * `PUT /api/events/[id]/scanner-pin`. Zod strips unknown keys on parse, so a `scannerPin` in
   * the request body is now silently discarded rather than silently *accepted and dropped by
   * the handler* — the trap PLAN-REFUNDS-SCANNER.md §S1 "Priority 1" called out.
   */
};

/** A deadline after the event's own end is a control with no effect — see `eventBase`. */
const deadlineWithinEvent = (v: {
  endsAt?: string;
  registrationClosesAt?: string | null;
}): boolean =>
  !v.endsAt ||
  v.registrationClosesAt == null ||
  new Date(v.registrationClosesAt) <= new Date(v.endsAt);

const DEADLINE_MESSAGE = "Registration must close no later than the event ends";

export const eventCreateSchema = z
  .object(eventBase)
  .refine((v) => new Date(v.endsAt) > new Date(v.startsAt), {
    message: "Event must end after it starts",
    path: ["endsAt"],
  })
  .refine(deadlineWithinEvent, {
    message: DEADLINE_MESSAGE,
    path: ["registrationClosesAt"],
  });

export type EventCreateInput = z.infer<typeof eventCreateSchema>;

/**
 * How far in the past a *new* event's start may be. An organizer who types "starts now" and
 * spends a few minutes on the rest of the form must not be refused for the clock having moved;
 * a start an hour or a day ago is a mistake (usually the wrong year or date) and is.
 */
export const START_PAST_GRACE_MS = 10 * 60_000;

export const START_IN_PAST_MESSAGE = "The event can't start in the past";

/**
 * True when `startsAtIso` is earlier than `now` by more than `START_PAST_GRACE_MS`. Pure: the
 * clock is an argument, so callers read it inside a handler (never during render) and tests
 * pin it. An unparseable value is not "in the past" — shape errors are the schema's business.
 */
export function startIsInPast(startsAtIso: string, now: Date): boolean {
  const t = new Date(startsAtIso).getTime();
  if (Number.isNaN(t)) return false;
  return t < now.getTime() - START_PAST_GRACE_MS;
}

/**
 * `eventCreateSchema` plus "start not in the past", for **create and duplicate only**.
 *
 * Kept out of `eventCreateSchema` itself so that schema stays time-independent (its tests use
 * fixed dates) and so edits of existing events — which legitimately keep a past start — can
 * never inherit the rule. `eventUpdateSchema` deliberately has no counterpart.
 */
export function eventCreateSchemaAt(now: Date) {
  return eventCreateSchema.refine((v) => !startIsInPast(v.startsAt, now), {
    message: START_IN_PAST_MESSAGE,
    path: ["startsAt"],
  });
}

/**
 * Every field optional, including `status` — publishing is `{ status: "PUBLISHED" }`.
 * The start/end ordering check only runs when both are present; a PATCH that moves only the
 * end date is validated against the stored start in the handler.
 */
/** `409 code` for an unpublish that would take the public page away from ticket holders. */
export const UNPUBLISH_HAS_TICKETS_CODE = "UNPUBLISH_HAS_TICKETS";

export function unpublishHasTicketsMessage(count: number): string {
  return `${count} ${count === 1 ? "person holds a ticket" : "people hold tickets"} to this event. Unpublishing removes its public page; their tickets stay valid. If the event is not happening, cancel it instead.`;
}

export const eventUpdateSchema = z
  .object({
    ...eventBase,
    title: eventBase.title.optional(),
    startsAt: isoDateTimeSchema.optional(),
    endsAt: isoDateTimeSchema.optional(),
    status: eventStatusSchema.optional(),
    /**
     * Not a column. Confirms an unpublish (PUBLISHED -> DRAFT) of an event that has ISSUED
     * tickets (`UNPUBLISH_HAS_TICKETS`). Read by the PATCH handler only; the handler's update
     * `data` is an explicit field list, so this can never be persisted, and it is ignored on
     * every other transition.
     */
    acknowledgeIssuedTickets: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.startsAt === undefined ||
      v.endsAt === undefined ||
      new Date(v.endsAt) > new Date(v.startsAt),
    { message: "Event must end after it starts", path: ["endsAt"] }
  )
  /*
   * Only checkable here when both arrive together. A PATCH that moves only one of them is
   * validated against the stored value in the handler — the same split the start/end ordering
   * check above already lives with, and for the same reason.
   */
  .refine(deadlineWithinEvent, {
    message: DEADLINE_MESSAGE,
    path: ["registrationClosesAt"],
  })
  // The acknowledgement is not an edit: a body carrying only it changes nothing.
  .refine(
    (v) => Object.keys(v).filter((k) => k !== "acknowledgeIssuedTickets").length > 0,
    "Nothing to update"
  );

export type EventUpdateInput = z.infer<typeof eventUpdateSchema>;

export const eventListQuerySchema = z.object({
  status: eventStatusSchema.optional(),
  q: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type EventListQuery = z.infer<typeof eventListQuerySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// TicketType
// ─────────────────────────────────────────────────────────────────────────────

const tierBase = {
  name: z.string().trim().min(1, "Tier name is required").max(120),
  description: optionalText(500),
  /**
   * The heading this tier sits under on the public list. Matched by **exact string**, so two
   * tiers group together only if they are spelled identically — the tier editor offers the
   * event's existing group names precisely so that is the easy path rather than a trap.
   *
   * `optionalText` trims and treats `""` as null via `nullable()` at the call site, which is
   * what makes clearing the box mean "ungrouped" rather than "a group called empty string".
   */
  groupName: optionalText(80),
  groupSortOrder: z.number().int().min(0).max(999).optional(),
  /**
   * Age floor in whole years, measured **at the event's start** — "age on race day", which is
   * how every event with a limit states it.
   *
   * Bounded 0–120 to match `TicketType_min_age_range`; a fat-fingered `1800` is a tier nobody
   * can buy, and it would fail silently at checkout rather than here. `null` clears the floor.
   */
  minAgeYears: z
    .number()
    .int("Minimum age must be a whole number of years")
    .min(0)
    .max(120, "That is not a plausible minimum age")
    .optional()
    .nullable(),
  pricePaise: paiseSchema,
  sortOrder: z.number().int().min(0).max(999).optional(),
  /**
   * `quantityTotal` is the only counter a route may write. `quantityHeld` and `quantitySold`
   * belong to src/lib/inventory.ts (phase 3) and are absent from this schema on purpose — an
   * unknown key is stripped by Zod, so a client cannot smuggle one through.
   */
  quantityTotal: z
    .number()
    .int("Quantity must be a whole number")
    .min(0)
    .max(1_000_000),
  minPerOrder: z.number().int().min(1).max(100).optional(),
  maxPerOrder: z.number().int().min(1).max(100).optional(),
  salesStartAt: isoDateTimeSchema.optional().nullable(),
  salesEndAt: isoDateTimeSchema.optional().nullable(),
  hidden: z.boolean().optional(),
  /**
   * Only an organizer issuing a comp invite may hold a seat on this tier — see
   * `src/lib/invites.ts` and the `inviteOnly` conjunct in `takeHold()`.
   *
   * Stronger than `hidden`, which only unlists. Editable through this route like any other tier
   * property: turning it *on* takes a tier off sale for the public, turning it *off* puts it
   * back, and neither touches a ticket already issued on it.
   */
  inviteOnly: z.boolean().optional(),
  /**
   * Whether a ticket on this tier comes with a meal, which mints one `MealCoupon` per ticket at
   * payment time (`markOrderPaid()` step 2b).
   *
   * Read at mint time and never again, so un-ticking it later cannot retract a coupon already
   * issued — the same snapshot discipline `OrderItem` applies to price.
   *
   * This is NOT the same thing as selling a separate free "food" tier. That mints an ordinary
   * ticket with an *entry* QR: it consumes inventory, scans green at the door, and produces no
   * MealCoupon at all, so the food counter refuses it as UNKNOWN. The meal rail is this flag.
   */
  includesMeal: z.boolean().optional(),
};

/** Shared across create and update, which have different required sets but the same rules. */
type TierOrdering = {
  minPerOrder?: number | undefined;
  maxPerOrder?: number | undefined;
  salesStartAt?: string | null | undefined;
  salesEndAt?: string | null | undefined;
};

const perOrderRangeIsSane = (v: TierOrdering) =>
  v.minPerOrder === undefined ||
  v.maxPerOrder === undefined ||
  v.maxPerOrder >= v.minPerOrder;

const salesWindowIsSane = (v: TierOrdering) =>
  !v.salesStartAt ||
  !v.salesEndAt ||
  new Date(v.salesEndAt) > new Date(v.salesStartAt);

export const tierCreateSchema = z
  .object(tierBase)
  .refine(perOrderRangeIsSane, {
    message: "Max per order must be at least the minimum",
    path: ["maxPerOrder"],
  })
  .refine(salesWindowIsSane, {
    message: "Sales must end after they start",
    path: ["salesEndAt"],
  });

export type TierCreateInput = z.infer<typeof tierCreateSchema>;

/**
 * `id` identifies the tier; the handler still scopes it by event and org before writing.
 * Reducing `quantityTotal` below `quantitySold + quantityHeld` is refused by the handler with
 * a 409 carrying the current numbers — it is not expressible here because it depends on rows.
 */
export const tierUpdateSchema = z
  .object({
    ...tierBase,
    id: z.string().min(1, "Tier id is required"),
    name: tierBase.name.optional(),
    pricePaise: paiseSchema.optional(),
    quantityTotal: tierBase.quantityTotal.optional(),
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Nothing to update")
  .refine(perOrderRangeIsSane, {
    message: "Max per order must be at least the minimum",
    path: ["maxPerOrder"],
  })
  .refine(salesWindowIsSane, {
    message: "Sales must end after they start",
    path: ["salesEndAt"],
  });

export type TierUpdateInput = z.infer<typeof tierUpdateSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// PromoCode
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `src/lib/promo.ts` has redeemed codes since it shipped and `/api/checkout/hold` calls it, but
 * nothing has ever *written* a `PromoCode` row — there was no route and no screen, so a code
 * could only be inserted by hand in SQL. These are the schemas for the writer.
 *
 * **`redemptions` is absent on purpose, in both directions.** It is incremented by the
 * conditional UPDATE inside `redeemPromoCode()`, which is what makes `maxRedemptions` hold under
 * concurrency, and an editable counter is simply a way to hand out more discounts than the cap
 * allows. An unknown key is stripped by Zod, so a client cannot smuggle one through — the same
 * reasoning `tierBase` records for `quantityHeld` / `quantitySold`.
 */

/**
 * Codes are trimmed and uppercased before storage, so `spring24` and `Spring24` are one code
 * rather than two.
 *
 * The reason is the buyer, not tidiness. A code is typed off a poster or out of a WhatsApp
 * message, phone keyboards capitalise the first letter on their own, and `@@unique([eventId,
 * code])` is case-*sensitive* — so storing what the organizer happened to type means the same
 * printed word can exist twice and match neither of them.
 *
 * **This must agree with `normalizePromoCode()` in `src/lib/promo.ts`**, which is applied to
 * what the *buyer* types at checkout. Two normalisations that disagree produce a code that
 * saves cleanly and can never be redeemed, with nothing in the row to explain why. They are
 * not one function because `promo.ts` imports Prisma and this module is reachable from client
 * components — the same split, and the same remedy, as `help/registry.ts` and `help/links.ts`:
 * `tests/unit/promo-code-schema.test.ts` asserts the two agree rather than trusting them to.
 *
 * Restricted to A–Z, 0–9 and `-`, which also removes any question about inner whitespace:
 * `SPRING 24` is refused at creation rather than silently becoming `SPRING24` here and staying
 * `SPRING 24` on the buyer's side.
 */
const promoCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(3, "A promo code needs at least 3 characters")
  .max(32, "A promo code cannot be longer than 32 characters")
  .regex(/^[A-Z0-9-]+$/, "Use letters, numbers and hyphens only");

/**
 * 10,000 bps = 100%, and that is deliberately allowed: a full-value code is the normal way to
 * comp a guest, and `computeOrderMoney()` already treats a net of zero as carrying no platform
 * fee and skipping Razorpay entirely. Above 100% is meaningless — `computeDiscountPaise()`
 * clamps into `[0, subtotal]` — so it is refused here rather than silently clamped, since a
 * `50000` typed into a percent box is a fat finger and not an intention.
 */
const promoBpsSchema = z
  .number()
  .int("Percentage must be a whole number of basis points")
  .min(1, "A discount of zero is not a discount")
  .max(10_000, "A discount cannot exceed 100%");

const promoBase = {
  code: promoCodeSchema,
  type: z.enum(["PERCENT", "FLAT", "FLAT_PER_TICKET"]),
  valueBps: promoBpsSchema.optional().nullable(),
  valuePaise: paiseSchema.optional().nullable(),
  /**
   * The fewest tickets a cart must hold for the code to apply at all. `null` is no minimum.
   * Applies to every type. A minimum of 1 is accepted (it is "no minimum" said out loud);
   * 0 and below are refused to match `PromoCode_min_quantity_positive`.
   */
  minQuantity: z
    .number()
    .int("Minimum tickets must be a whole number")
    .min(1, "Minimum tickets must be at least 1 - leave it empty for no minimum")
    .max(100, "Minimum tickets cannot be more than 100")
    .optional()
    .nullable(),
  /**
   * `null` is unlimited, and it is the default. A cap of 0 would be a code that can never be
   * redeemed, which is what `active: false` is for and says far more clearly.
   */
  maxRedemptions: z
    .number()
    .int("Redemption cap must be a whole number")
    .min(1, "A cap of zero would make the code unusable — deactivate it instead")
    .max(1_000_000)
    .optional()
    .nullable(),
  startsAt: isoDateTimeSchema.optional().nullable(),
  endsAt: isoDateTimeSchema.optional().nullable(),
  active: z.boolean().optional(),
};

type PromoWindow = {
  type?: "PERCENT" | "FLAT" | "FLAT_PER_TICKET";
  valueBps?: number | null | undefined;
  valuePaise?: number | null | undefined;
  startsAt?: string | null | undefined;
  endsAt?: string | null | undefined;
};

const promoWindowIsSane = (v: PromoWindow) =>
  !v.startsAt || !v.endsAt || new Date(v.endsAt) > new Date(v.startsAt);

/**
 * The value column must match the type. `PromoRecord` carries both as nullable and
 * `computeDiscountPaise()` switches on `type`, so a PERCENT row with only `valuePaise` set
 * discounts nothing — a code that validates, saves, and silently does not work. Refusing the
 * mismatch here is the only place that can tell the difference between "no discount configured"
 * and "the discount was put in the other box".
 */
const promoValueMatchesType = (v: PromoWindow) => {
  if (v.type === "PERCENT") return v.valueBps != null;
  if (v.type === "FLAT" || v.type === "FLAT_PER_TICKET") return v.valuePaise != null;
  return true;
};

/**
 * FLAT_PER_TICKET multiplies valuePaise by a ticket count and the DB CHECK
 * `PromoCode_flat_per_ticket_value` requires > 0; zero passes `paiseSchema` and would surface as
 * a 500 from the constraint. FLAT 0 is deliberately untouched: it is accepted today and that
 * CHECK does not cover it.
 */
const perTicketValueIsPositive = (v: PromoWindow) =>
  v.type !== "FLAT_PER_TICKET" || v.valuePaise == null || v.valuePaise >= 1;
const PER_TICKET_MESSAGE = "A per-ticket discount must be at least 1 paise";

export const promoCreateSchema = z
  .object(promoBase)
  .refine(promoValueMatchesType, {
    message: "Set a percentage for a percent code, or an amount for a flat or per-ticket one",
    path: ["valueBps"],
  })
  .refine(perTicketValueIsPositive, { message: PER_TICKET_MESSAGE, path: ["valuePaise"] })
  .refine(promoWindowIsSane, {
    message: "The code must expire after it starts",
    path: ["endsAt"],
  });

export type PromoCreateInput = z.infer<typeof promoCreateSchema>;

export const promoUpdateSchema = z
  .object({
    ...promoBase,
    id: z.string().min(1, "Promo code id is required"),
    code: promoCodeSchema.optional(),
    type: promoBase.type.optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Nothing to update")
  .refine(promoValueMatchesType, {
    message: "Set a percentage for a percent code, or an amount for a flat or per-ticket one",
    path: ["valueBps"],
  })
  .refine(perTicketValueIsPositive, { message: PER_TICKET_MESSAGE, path: ["valuePaise"] })
  .refine(promoWindowIsSane, {
    message: "The code must expire after it starts",
    path: ["endsAt"],
  });

export type PromoUpdateInput = z.infer<typeof promoUpdateSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Checkout — the only schemas here that parse input from an anonymous caller
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Everything below is stricter than the organizer schemas above, for one reason: an
 * unauthenticated stranger on the public internet posts it, and `/api/checkout/hold` mutates
 * inventory before any money changes hands. Bounds are the cheapest layer of the DoS defence
 * — the rate limiter is the next one, and `takeHold()`'s conditional UPDATE is the last.
 *
 * Note what is deliberately *not* here: prices, fees, totals, orgId. The client sends what it
 * wants to buy and who it is; every number is computed server-side from the tier rows
 * (`computeOrderMoney`). A price arriving in a request body is a price a buyer can edit.
 */

const buyerSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120, "Name is too long"),
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(200),
  phone: optionalPhoneSchema,
});

/**
 * Per-line and per-cart caps. `maxPerOrder` on the tier is the real limit and `takeHold()`
 * enforces it against the row; these exist so an absurd payload is rejected before it reaches
 * a query at all.
 */
const cartItemSchema = z.object({
  ticketTypeId: z.string().min(1, "Ticket type is required"),
  quantity: z
    .number()
    .int("Quantity must be a whole number")
    .min(1, "Quantity must be at least 1")
    .max(50, "That is more tickets than any tier allows in one order"),
});

export const checkoutHoldSchema = z.object({
  eventId: z.string().min(1, "Event is required"),
  buyer: buyerSchema,
  items: z
    .array(cartItemSchema)
    .min(1, "Choose at least one ticket")
    .max(20, "Too many ticket types in one order"),
  /**
   * Registration answers, passed through untouched. Shape is per-event and unknowable here —
   * `validateSubmission()` in src/lib/registration-forms.ts builds the real schema from the
   * event's live `RegistrationField` rows, and `createPendingOrder` calls it before any seat
   * is reserved.
   */
  form: z
    .object({
      order: z.unknown().optional(),
      tickets: z.array(z.unknown()).max(1000).optional(),
    })
    .optional(),
  attendees: z
    .array(
      z.object({
        name: z.string().trim().max(120).optional().nullable(),
        email: z.string().trim().toLowerCase().email().max(200).optional().nullable(),
        phone: optionalPhoneSchema,
      })
    )
    .max(1000)
    .optional(),
  promoCode: z.string().trim().max(64).optional().nullable(),
  /**
   * Consent to be told about FUTURE events — `NotificationPreference.marketingOptIn`, written
   * by `recordMarketingConsent()` in `src/lib/notifications.ts`. Defaults **false** and must
   * never be derived from any other field on this cart: a pre-ticked box, or one inferred from
   * `whatsappOptIn`-shaped fields elsewhere, is not consent under the DPDP Act. The checkbox
   * that sets this is the only thing that may.
   */
  marketingOptIn: z.boolean().default(false),
  /**
   * "Send my tickets and event updates on WhatsApp" — for THIS booking, to `buyer.phone`.
   * Defaults **false**, ships unticked, never derived from `marketingOptIn` or from a phone being
   * present. Ignored when there is no phone. Written by `recordCheckoutWhatsAppConsent()`.
   */
  whatsappOptIn: z.boolean().default(false),
  /**
   * Which link brought this booking (UTM tags + referrer host), captured in the browser. Advisory
   * only: `attributionSchema` never fails, so a malformed value becomes `null` and the hold goes
   * ahead — attribution must never 400 a checkout (PLAN-ORDER-ATTRIBUTION D2).
   */
  attribution: attributionSchema,
});

export type CheckoutHoldInput = z.infer<typeof checkoutHoldSchema>;

/**
 * The client fallback. Razorpay's Checkout handler hands back exactly these three fields, in
 * this casing — they are kept snake_case because renaming them at the boundary is one more
 * place a typo goes unnoticed until a real payment fails to confirm.
 *
 * All three are optional together: a ₹0 order never sees Razorpay and confirms on `orderId`
 * alone (§4.7). When they are absent on a *paid* order the handler does not trust the caller —
 * it re-fetches the payment from the gateway.
 */
export const checkoutConfirmSchema = z
  .object({
    orderId: z.string().min(1, "Order is required"),
    razorpay_order_id: z.string().trim().min(1).max(200).optional(),
    razorpay_payment_id: z.string().trim().min(1).max(200).optional(),
    razorpay_signature: z.string().trim().min(1).max(500).optional(),
  })
  .refine(
    (v) =>
      // Either none of the gateway fields, or the order/payment pair. A signature on its own
      // is meaningless and a payment id without an order id cannot be checked against the row.
      (!v.razorpay_order_id && !v.razorpay_payment_id && !v.razorpay_signature) ||
      Boolean(v.razorpay_order_id && v.razorpay_payment_id),
    { message: "Provide both razorpay_order_id and razorpay_payment_id", path: ["razorpay_payment_id"] }
  );

export type CheckoutConfirmInput = z.infer<typeof checkoutConfirmSchema>;

/**
 * `POST /api/checkout/claim` — the buyer reports a UPI reference. Public, like the schemas
 * above it.
 *
 * `utr` is bounded here only enough to stop an absurd payload from reaching the database; the
 * real shape check — exactly 12 ASCII digits, after stripping whitespace and the zero-width
 * characters a copy-paste drags in — is `normalizeUtr()` in `src/lib/upi.ts`, called inside
 * `claimUpiPayment()`. Duplicating that regex here would be a second place it could drift.
 */
export const checkoutClaimSchema = z.object({
  orderId: z.string().min(1, "Order is required"),
  utr: z
    .string()
    .trim()
    .min(1, "Enter the UPI reference (UTR)")
    .max(64, "That reference is too long"),
});

export type CheckoutClaimInput = z.infer<typeof checkoutClaimSchema>;

/**
 * `POST /api/checkout/quote` — what a cart would cost, before any seat is held. Public.
 *
 * The cart half of `checkoutHoldSchema`, with the same item and promo bounds, so the quote and
 * the hold accept exactly the same carts. No buyer, no form, no consent: the quote writes
 * nothing and needs nothing it would have to store. As with the hold, no price, fee or total is
 * accepted from the client — every number comes back from the server.
 */
export const checkoutQuoteSchema = z.object({
  eventId: z.string().min(1, "Event is required"),
  items: z
    .array(cartItemSchema)
    .min(1, "Choose at least one ticket")
    .max(20, "Too many ticket types in one order"),
  promoCode: z.string().trim().max(64).optional().nullable(),
});

export type CheckoutQuoteInput = z.infer<typeof checkoutQuoteSchema>;

/**
 * `POST /api/checkout/cancel` — the buyer releases a PENDING direct-UPI order's seats from the
 * payment step. Public, like `/claim`: the order id is the capability, returned only to the buyer
 * who took the hold. Every refusal is `cancelOrderByBuyer()`'s, in `src/lib/checkout.ts`.
 */
export const checkoutCancelSchema = z.object({
  orderId: z.string().trim().min(1, "Order is required").max(64, "That order id is too long"),
});

export type CheckoutCancelInput = z.infer<typeof checkoutCancelSchema>;

/**
 * `POST /api/checkout/release` — the buyer abandons an unpaid Razorpay-rail order from the review
 * step so a corrected cart can take its seats. Both ids are required: the pair is the binding
 * (see `releaseCheckoutHold()`), and the Razorpay id is the half nobody else can know.
 */
export const checkoutReleaseSchema = z.object({
  orderId: z.string().trim().min(1, "Order is required").max(64),
  razorpayOrderId: z.string().trim().min(1, "Order is required").max(200),
});

export type CheckoutReleaseInput = z.infer<typeof checkoutReleaseSchema>;

/**
 * `POST /api/orders/[id]/verify-payment` and `.../reject-payment` — both take an optional free
 * text note and nothing else. The body may be entirely absent; both routes default a missing or
 * unparseable body to `{}` before this parses it, so "no note" never 400s.
 */
export const orderNoteSchema = z.object({
  note: z.string().trim().max(500).optional().nullable(),
});

export type OrderNoteInput = z.infer<typeof orderNoteSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Scanner — door PIN and check-in. PLAN-REFUNDS-SCANNER.md §S0-S2.
// ─────────────────────────────────────────────────────────────────────────────

const doorPinSchema = z
  .string()
  .trim()
  .regex(/^\d{4,8}$/, "PIN must be 4-8 digits");

/**
 * `PUT /api/events/[id]/scanner-pin`. `pin` absent, `null`, or `""` all mean "clear the PIN" —
 * the route accepts a null/empty body for exactly that (PLAN-REFUNDS-SCANNER.md §S1
 * "Priority 1"). A present, non-empty `pin` must be 4-8 digits like the old inline field was.
 */
export const scannerPinSetSchema = z.object({
  pin: z.union([doorPinSchema, z.literal("")]).nullable().optional(),
});

export type ScannerPinSetInput = z.infer<typeof scannerPinSetSchema>;

/**
 * `POST /api/scan/[eventId]/auth` — the PIN exchange. Public and unauthenticated by design (a
 * door volunteer has no Clerk account), so this is the only gate standing between a guesser
 * and 10,000 four-digit PINs; `rateLimitAsync()` in the route is the other half.
 *
 * `label` names the device/gate ("gate-2") so the check-in it later performs can attribute
 * itself in `Ticket.checkInSource` as `"pin:gate-2"` — optional because most venues run one
 * door and "gate" is a fine default.
 */
export const scannerPinExchangeSchema = z.object({
  pin: doorPinSchema,
  label: z.string().trim().max(40).optional(),
});

export type ScannerPinExchangeInput = z.infer<typeof scannerPinExchangeSchema>;

/**
 * `POST /api/tickets/[id]/checkin`. `eventId` is required so `requireScannerAccess()` has
 * something to authorize against before any ticket lookup happens. Exactly one of `qr` (the
 * raw signed payload the scanner read off the camera — re-verified server-side by
 * `verifyTicketQr()`) or `code` (the typable `EF-XXXXXX-NN` fallback for a denied camera) must
 * be present; the URL `[id]` alone is never trusted as authorization for a scan.
 */
export const ticketCheckinSchema = z
  .object({
    eventId: z.string().min(1, "Event is required"),
    qr: z.string().trim().min(1).max(500).optional(),
    code: z.string().trim().min(1).max(64).optional(),
  })
  .refine((v) => Boolean(v.qr) || Boolean(v.code), {
    message: "Provide a scanned QR payload or a ticket code",
    path: ["qr"],
  });

export type TicketCheckinInput = z.infer<typeof ticketCheckinSchema>;

/**
 * `POST /api/coupons/[id]/redeem`. Mirrors `ticketCheckinSchema` exactly, field for field —
 * same authorization dependency (`requireScannerAccess(eventId)` needs `eventId` out of the
 * body before it can decide access), same "exactly one of a scanned payload or a typed
 * fallback" shape. The URL `[id]` alone is never trusted as authorization for a redemption,
 * same as it is not for a check-in.
 */
export const mealCouponRedeemSchema = z
  .object({
    eventId: z.string().min(1, "Event is required"),
    qr: z.string().trim().min(1).max(500).optional(),
    code: z.string().trim().min(1).max(64).optional(),
  })
  .refine((v) => Boolean(v.qr) || Boolean(v.code), {
    message: "Provide a scanned QR payload or a coupon code",
    path: ["qr"],
  });

export type MealCouponRedeemInput = z.infer<typeof mealCouponRedeemSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Refunds — PLAN-REFUNDS-SCANNER.md §R4
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Client-supplied idempotency material for a money-only ("goodwill") refund.
 *
 * `src/lib/refunds.ts`'s `voidAndQueueRefund()` requires a caller-derived `requestKey`, never
 * a randomised one — the money-only path voids no ticket, so it has no one-shot
 * `ISSUED → REFUNDED` latch protecting it, and `requestKey`'s uniqueness is the *only* guard
 * against a double-clicked button queuing two goodwill refunds. A ticket-based refund derives
 * its key from the (sorted) ticket ids themselves; a goodwill refund voids nothing, so there
 * is no ticket list to derive from, and the route needs this from the client instead. The
 * client must reuse the same value on a retry of the same logical refund, not regenerate one
 * per attempt.
 */
export const refundIdempotencyKeySchema = z
  .string()
  .trim()
  .min(1, "Required")
  .max(128, "Too long")
  .regex(/^[A-Za-z0-9_-]+$/, "Use letters, numbers, hyphens or underscores");

export const refundCreateSchema = z.object({
  orderId: z.string().min(1, "Order is required"),
  /**
   * The three-way switch `RefundRequest.ticketIds` (`src/lib/refunds.ts`) documents: absent
   * refunds everything still voidable, a list refunds exactly those (re-checked server-side
   * against the order — never trusted as-is), and `[]` is money-only ("goodwill" — nothing is
   * voided and `amountPaise` is then required).
   */
  ticketIds: z
    .array(z.string().min(1, "Ticket id required"))
    .max(1000, "Too many tickets in one request")
    .optional(),
  /** Only used for a money-only refund; refused by `src/lib/refunds.ts` when tickets are named
   * — the amount is derived from them, never trusted from the client. */
  amountPaise: z
    .number()
    .int("Amount must be a whole number of paise")
    .positive("Amount must be greater than zero")
    .max(100_000_000, "Amount is too large")
    .optional(),
  reason: z.string().trim().max(500).optional().nullable(),
  /** Required only for a money-only refund (`ticketIds: []`) — see `refundIdempotencyKeySchema`. */
  idempotencyKey: refundIdempotencyKeySchema.optional(),
  /**
   * Set by the dashboard only after the organizer has confirmed the `GATEWAY_UNREFUNDABLE`
   * warning: this order was settled outside Razorpay, so the tickets can be voided but the money
   * has to be returned by hand. Defaults to false, so a caller that does not know about the
   * condition cannot accidentally accept the liability on someone's behalf.
   */
  acknowledgeOfflineRefund: z.boolean().optional(),
});

export type RefundCreateInput = z.infer<typeof refundCreateSchema>;

export const refundListQuerySchema = z.object({
  /** When present, the response is that one order's refund summary (fee-retained math
   * included) rather than a plain org-wide list. */
  orderId: z.string().min(1).optional(),
  status: z.enum(["PENDING", "PROCESSED", "FAILED"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type RefundListQuery = z.infer<typeof refundListQuerySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Manifest — PLAN-REFUNDS-SCANNER.md §S3
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Keyset pagination over `ISSUED` tickets, ordered ascending by id. `limit` defaults to (and
 * caps at) 10,000 — PLAN-REFUNDS-SCANNER.md §S3's own size note (~600KB before gzip at 5,000
 * tickets) is comfortable up to that default, so a typical event is one request with
 * `nextCursor: null`; only an event bigger than that needs the scanner to loop.
 */
export const manifestQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(10_000).default(10_000),
});

export type ManifestQuery = z.infer<typeof manifestQuerySchema>;

/** `GET /api/events/[id]/manifest/delta` — `since` is the parent manifest's `issuedAt`. */
export const manifestDeltaQuerySchema = z.object({
  since: isoDateTimeSchema,
});

export type ManifestDeltaQuery = z.infer<typeof manifestDeltaQuerySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * First message only. Zod's full issue tree names internal paths, and a 4xx body says what is
 * wrong with the request, not what the schema looks like.
 */
export function firstIssueMessage(error: z.ZodError, fallback = "Invalid input"): string {
  const issue = error.issues[0];
  if (!issue) return fallback;
  const path = issue.path.filter((p) => typeof p === "string").join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

/** `null` and `""` both mean "clear this column"; `undefined` means "leave it alone". */
export function nullable<T>(value: T | null | undefined): T | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dashboard order list — search and filters
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every filter is optional and every one of them tolerates junk by falling back to "no filter".
 *
 * These arrive from `searchParams`, which is to say from whatever the user last pasted into the
 * address bar. A bad value must narrow nothing rather than 400 the page — an ops screen that
 * shows an error instead of the order list is worse than one that ignores a typo in the query
 * string. That is why this is used with `.catch()` at the call site rather than `safeParse` and
 * an error branch.
 */
export const ORDER_DELIVERY_FILTERS = ["DELIVERED", "NEVER", "FAILED"] as const;
export type OrderDeliveryFilter = (typeof ORDER_DELIVERY_FILTERS)[number];

/**
 * The rows-per-page choices the pager offers, and the bounds the schema enforces.
 *
 * The offered list and the accepted range are deliberately **not** the same check. The `Select`
 * renders these three, but the URL is the state here and a hand-edited `?pageSize=75` is a
 * legitimate thing for an organizer to do — so the schema bounds the number rather than matching
 * it against the list. What must not get through is the number that turns a `take` into a table
 * dump, which is what `ORDER_PAGE_SIZE_MAX` is for.
 */
export const ORDER_PAGE_SIZES = [20, 50, 100, 200] as const;
/**
 * 20, so a page fits a laptop viewport without scrolling the filters off the top. Every row here
 * carries actions — resend, WhatsApp forward, verify a UPI claim — so this screen is worked
 * row by row rather than skimmed, and a longer page mostly means more scrolling back up.
 *
 * Changing it is safe for existing links: `?pageSize=` is explicit in any URL that was shared
 * with a different size, and the schema still accepts anything between the MIN and MAX below.
 */
export const DEFAULT_ORDER_PAGE_SIZE = 20;
export const ORDER_PAGE_SIZE_MIN = 10;
export const ORDER_PAGE_SIZE_MAX = 200;

export const orderListQuerySchema = z.object({
  /** Free text, matched against order reference, buyer name and buyer email. */
  q: z.string().trim().max(120).optional().catch(undefined),
  status: z
    .enum(["PENDING", "PAID", "FAILED", "CANCELLED", "REFUNDED", "PARTIALLY_REFUNDED"])
    .optional()
    .catch(undefined),
  eventId: z.string().trim().min(1).max(64).optional().catch(undefined),
  /**
   * Delivery state of the ticket email. Implies `status: PAID` at the query site — an unpaid
   * order has no tickets, so it has no ticket email, and letting PENDING rows surface under
   * "Never sent" would fill the one view built for finding real delivery failures with rows
   * that were never supposed to have been sent anything.
   */
  delivery: z.enum(ORDER_DELIVERY_FILTERS).optional().catch(undefined),
  /**
   * 1-based page number. Unbounded above on purpose — `loadOrders()` clamps against the real
   * match count, which is the only place the last page is known. Rejecting `?page=999` here
   * would 400 a stale bookmark; clamping renders the last page instead.
   */
  page: z.coerce.number().int().min(1).default(1).catch(1),
  /**
   * Rows per page. **Bounded server-side**, because this number becomes a `take` — an
   * organizer's pasted `?pageSize=100000` must not turn an ops screen into a full table dump.
   */
  pageSize: z.coerce
    .number()
    .int()
    .min(ORDER_PAGE_SIZE_MIN)
    .max(ORDER_PAGE_SIZE_MAX)
    .default(DEFAULT_ORDER_PAGE_SIZE)
    .catch(DEFAULT_ORDER_PAGE_SIZE),
});

export type OrderListQuery = z.infer<typeof orderListQuerySchema>;

/**
 * `GET /api/orders/stats`. Every filter optional; `eventId` narrows to one event, `from`/`to`
 * bound `Order.createdAt`. Unlike `orderListQuerySchema` this is a MANAGER+ reporting screen,
 * not a query string a stray browser paste can corrupt, so a bad value 400s rather than
 * silently narrowing nothing.
 */
export const orderStatsQuerySchema = z.object({
  eventId: z.string().trim().min(1).max(64).optional(),
  from: isoDateTimeSchema.optional(),
  to: isoDateTimeSchema.optional(),
});

export type OrderStatsQuery = z.infer<typeof orderStatsQuerySchema>;

/** `GET /api/orders/export`. `type` decides which set of statuses is streamed as CSV. */
export const orderExportQuerySchema = z.object({
  type: z.enum(["leads", "paid"]),
});

export type OrderExportQuery = z.infer<typeof orderExportQuerySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Attendees
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Offered in the rows-per-page control. Starts higher than the order list's 20: an attendee
 * manifest is read as a list to scan rather than a queue to work through, and a 12,000-person
 * event at 20 a page is 600 pages.
 */
export const ATTENDEE_PAGE_SIZES = [50, 100, 200] as const;

export const DEFAULT_ATTENDEE_PAGE_SIZE = 50;
export const ATTENDEE_PAGE_SIZE_MIN = 10;
export const ATTENDEE_PAGE_SIZE_MAX = 200;

/**
 * `GET /api/events/[id]/attendees/export` and the `/dashboard/events/[id]/attendees` screen.
 *
 * **`.catch()` on every filter, exactly as `orderListQuerySchema` does.** These values come from
 * whatever is in the address bar — a shared link, a back button, a half-edited query string —
 * and an ops screen that 400s over a typo is worse than one that ignores it. A malformed filter
 * narrows nothing rather than erroring.
 *
 * `pageSize` is bounded server-side because it becomes a `take`: a pasted `?pageSize=100000`
 * must not turn a 12,000-ticket event into one response. The export ignores paging entirely and
 * streams the whole match set in keyset batches, which is why it shares the *filters* here and
 * not the page fields.
 */
export const attendeeQuerySchema = z.object({
  /** Free text over ticket code, attendee name/email, order reference and buyer name/email. */
  q: z.string().trim().max(120).optional().catch(undefined),
  tierId: z.string().trim().min(1).max(64).optional().catch(undefined),
  status: z.enum(["ISSUED", "REFUNDED", "VOIDED"]).optional().catch(undefined),
  /**
   * Presence of `Ticket.checkedInAt`, not a derived "attended" concept. A ticket scanned before
   * it was voided is still checked in, and the filter says so — see `attendeeWhere()`.
   */
  checkedIn: z.enum(["yes", "no"]).optional().catch(undefined),
  /** Unbounded above; `loadAttendees()` clamps against the real match count. */
  page: z.coerce.number().int().min(1).default(1).catch(1),
  pageSize: z.coerce
    .number()
    .int()
    .min(ATTENDEE_PAGE_SIZE_MIN)
    .max(ATTENDEE_PAGE_SIZE_MAX)
    .default(DEFAULT_ATTENDEE_PAGE_SIZE)
    .catch(DEFAULT_ATTENDEE_PAGE_SIZE),
});

export type AttendeeQuery = z.infer<typeof attendeeQuerySchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Ticket transfers
// ─────────────────────────────────────────────────────────────────────────────

/** A recipient address. Lowercased at the lib boundary, not here, so both surfaces agree. */
const transferEmailSchema = z
  .string()
  .trim()
  .min(3, "Enter an email address")
  .max(254, "That email address is too long")
  .email("Enter a valid email address");

/**
 * The holder's own bearer token, from `/t/[token]`.
 *
 * This *is* the authorization for the attendee-driven paths — attendees have no accounts
 * (BLUEPRINT §2) and the token in their URL is the credential the wallet page already runs on.
 * Length-bounded so a junk value is rejected before it reaches a database lookup.
 */
const ticketTokenSchema = z
  .string()
  .trim()
  .min(20, "Invalid ticket link")
  .max(200, "Invalid ticket link");

/** POST /api/transfers — the holder offers their ticket to someone else. */
export const transferCreateSchema = z.object({
  ticketToken: ticketTokenSchema,
  toEmail: transferEmailSchema,
  toName: z.string().trim().max(120).optional().nullable(),
});
export type TransferCreateInput = z.infer<typeof transferCreateSchema>;

/** POST /api/tickets/[id]/transfer — an organizer does it on the holder's behalf. */
export const transferCreateByOrganizerSchema = z.object({
  toEmail: transferEmailSchema,
  toName: z.string().trim().max(120).optional().nullable(),
});
export type TransferCreateByOrganizerInput = z.infer<typeof transferCreateByOrganizerSchema>;

/** POST /api/transfers/withdraw — the holder changes their mind before it is claimed. */
export const transferWithdrawSchema = z.object({
  ticketToken: ticketTokenSchema,
});
export type TransferWithdrawInput = z.infer<typeof transferWithdrawSchema>;

/**
 * POST /api/transfers/claim — the incoming holder accepts.
 *
 * `answers` is deliberately `unknown`: it is keyed by `RegistrationField.id` and its per-field
 * shapes are generated at request time by `src/lib/registration-forms.ts` from the event's own
 * field list. Re-describing them here would be a second source of truth that drifts, and
 * `claimTransfer()` validates against the live definitions before anything is written.
 */
export const transferClaimSchema = z.object({
  claimToken: z.string().trim().min(20, "Invalid transfer link").max(200, "Invalid transfer link"),
  attendeeName: z.string().trim().min(1, "Enter your name").max(120, "That name is too long"),
  /**
   * The incoming holder's own number, and the same rule as the buyer box at checkout — ten digits
   * is a phone number. `claimTransfer()` already pipes this through `normalizeE164()` before it
   * writes `Ticket.attendeePhone`, but with nothing refusing junk first, so `"call me"` was stored
   * as `"+"` — a value `notify()` would go on to attempt a WhatsApp send against. Normalising at
   * the boundary means the column holds the same shape whichever door a ticket came in through.
   */
  attendeePhone: optionalPhoneSchema,
  answers: z.unknown().optional(),
});
export type TransferClaimInput = z.infer<typeof transferClaimSchema>;

/**
 * Offline refunds — the organizer asking, and the buyer answering.
 *
 * `replace` is opt-in and never defaulted true: overwriting a destination the buyer has already
 * given is a deliberate correction, not something a repeated click should do.
 */
export const refundRequestVpaSchema = z.object({
  replace: z.boolean().optional(),
});
export type RefundRequestVpaInput = z.infer<typeof refundRequestVpaSchema>;

/**
 * The buyer's own submission. The VPA rule is `isValidVpa()`'s pattern, lower-cased exactly as
 * `payoutVpa` and `collectionVpa` are — three places storing a UPI address must agree on what one
 * looks like, or an address accepted on one screen is refused on another.
 */
export const buyerVpaSubmitSchema = z.object({
  claimToken: z.string().trim().min(20, "Invalid refund link").max(200, "Invalid refund link"),
  vpa: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/, "Use a UPI id like name@bank"),
});
export type BuyerVpaSubmitInput = z.infer<typeof buyerVpaSubmitSchema>;

/**
 * The reference for a transfer the organizer made by hand.
 *
 * Deliberately NOT the 12-digit UTR rule `normalizeUtr()` enforces on the collection side: an
 * offline refund is often paid by IMPS or NEFT, whose references are neither 12 characters nor all
 * digits. A stricter rule here would push organizers into inventing a number to get past the form.
 */
export const refundPayoutSchema = z.object({
  payoutReference: z
    .string()
    .trim()
    .min(1, "Enter the reference your bank or UPI app gave you")
    .max(128, "That reference is too long"),
});
export type RefundPayoutInput = z.infer<typeof refundPayoutSchema>;

/**
 * `POST /api/admin/settlements` — cut a batch for one event.
 *
 * Takes an event id and **not** an org id. `cutSettlement()` derives the organization from the
 * event; accepting both would let a mismatched pair file a batch under the wrong organization,
 * and there is no reason to accept an argument whose only possible effect is to be wrong.
 *
 * `cutoff` is an operator override for the `SETTLEMENT_HOLD_HOURS` default — useful for settling
 * an event that finished long ago, and the thing a test drives to avoid waiting 48 hours.
 */
/**
 * Why an operator made a change, recorded in the `OperatorAction` log. Optional in the shape,
 * because the curl path predates the log; `reasonRefusal()` (src/lib/operators.ts) requires it
 * of a console (Clerk) caller. Bounded to match CHECK OperatorAction_reason_length.
 */
export const operatorReason = z.string().max(500, "Keep the reason under 500 characters").optional();

export const settlementCutSchema = z.object({
  eventId: z.string().trim().min(1, "Choose an event to settle"),
  cutoff: z.iso.datetime({ offset: true }).optional(),
  reason: operatorReason,
});
export type SettlementCutInput = z.infer<typeof settlementCutSchema>;

/**
 * `POST /api/admin/settlements/settle` — record one bank transfer against one or more batches.
 *
 * **`ids` is a list because one transfer may cover several events** (PLAN-SETTLEMENT.md D2): a
 * per-id endpoint would let a three-event transfer half-succeed and leave two batches claiming a
 * UTR the third does not.
 *
 * `utrReference` is deliberately NOT validated as a 12-digit UTR, exactly as
 * `refundPayoutSchema.payoutReference` is not — a payout is usually NEFT/IMPS/RTGS, whose
 * references are neither, and a stricter rule pushes organizers into inventing a number.
 */
export const settlementSettleSchema = z.object({
  ids: z
    .array(z.string().trim().min(1))
    .min(1, "Choose at least one settlement to mark paid")
    .max(100, "Too many settlements in one transfer"),
  utrReference: z
    .string()
    .trim()
    .min(1, "Enter the reference your bank gave you")
    .max(128, "That reference is too long"),
  notes: z.string().trim().max(2000, "That note is too long").optional(),
  reason: operatorReason,
});
export type SettlementSettleInput = z.infer<typeof settlementSettleSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Comp invites
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `POST /api/events/[id]/invites` — issue one comp ticket to one person.
 *
 * `answers` is deliberately `unknown`. The registration form's shape is not knowable here: it is
 * generated per event from that event's live `RegistrationField` rows, and
 * `src/lib/registration-forms.ts` is the one place allowed to build the schema that judges it.
 * A second, weaker guess at the shape in this file would be a validator that disagrees with the
 * real one — so this schema checks the envelope and `validateSubmission()`, called inside
 * `createPendingOrder()`, checks the contents. That is the same division checkout already uses.
 */
export const inviteCreateSchema = z.object({
  ticketTypeId: z.string().trim().min(1, "Choose which ticket type to issue"),
  name: z.string().trim().min(1, "Enter a name").max(120, "That name is too long"),
  email: z.email("Enter a valid email address"),
  phone: optionalPhoneSchema,
  /**
   * Whatever the organizer calls this person — "Co-host", "Volunteer, gate 2", "Sponsor guest".
   *
   * Lands on `Order.verificationNote` through `markOrderPaid()`'s `manual` envelope, which is
   * the only audit trail a comp has. Optional, because "here is a free ticket" is a complete
   * thought on its own.
   */
  note: z.string().trim().max(500, "That note is too long").optional().nullable(),
  /**
   * Split by `FieldScope`, the same split checkout posts. `unknown` on both halves: the shape is
   * per-event and only `buildFieldSchema()` may judge it (see above).
   */
  answers: z
    .object({ order: z.unknown().optional(), ticket: z.unknown().optional() })
    .optional(),
});
export type InviteCreateInput = z.infer<typeof inviteCreateSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Organization plans — POST /api/admin/orgs/plan (ADMIN_SECRET)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The operator names an org by **slug or id**, exactly one: the slug is what an operator reads off
 * `/o/[orgSlug]`, the id is what a script or the database hands them. Accepting both under one key
 * would let a slug that happens to look like a cuid resolve to a different org.
 */
export const orgPlanSetSchema = z
  .object({
    orgId: z.string().trim().min(1).max(64).optional(),
    orgSlug: z.string().trim().min(1).max(80).optional(),
    plan: z.enum(["FREE", "PARTNER", "PRO"]),
    reason: operatorReason,
  })
  .refine((v) => (v.orgId === undefined) !== (v.orgSlug === undefined), {
    message: "Name the organization by orgId or orgSlug, not both",
  });

export type OrgPlanSetInput = z.infer<typeof orgPlanSetSchema>;

/**
 * WhatsApp notification list — `/dashboard/notifications` and `GET /api/admin/notifications`.
 * Same posture as `orderListQuerySchema`: a malformed param narrows nothing rather than erroring,
 * and `pageSize` is bounded because it becomes a `take`. `orgSlug` is read only by the admin route;
 * the dashboard page scopes by the session's org and ignores it.
 */
export const NOTIFICATION_FILTER_STATES = [
  "QUEUED",
  "SENT",
  "DELIVERED",
  "READ",
  "FAILED",
  "NO_CONSENT",
  "OFF",
  "CANCELLED",
] as const;
export const NOTIFICATION_FILTER_TYPES = [
  "TICKET_ISSUED",
  "EVENT_REMINDER_24H",
  "EVENT_REMINDER_2H",
  "EVENT_UPDATED",
  "EVENT_CANCELLED",
  "ORGANIZER_NEW_ORDER",
] as const;

export const notificationListQuerySchema = z.object({
  state: z.enum(NOTIFICATION_FILTER_STATES).optional().catch(undefined),
  type: z.enum(NOTIFICATION_FILTER_TYPES).optional().catch(undefined),
  eventId: z.string().trim().min(1).max(64).optional().catch(undefined),
  orgSlug: z.string().trim().min(1).max(80).optional().catch(undefined),
  page: z.coerce.number().int().min(1).default(1).catch(1),
  pageSize: z.coerce.number().int().min(10).max(200).default(50).catch(50),
});

export type NotificationListQuery = z.infer<typeof notificationListQuerySchema>;

/**
 * The platform take rate on GATEWAY orders, as the operator sets it. Bounded rather than free:
 * bps is capped at 2500 (25%) and the flat component at ₹100, because these multiply into every
 * gateway order and a fat-fingered `30000` would otherwise be a silently accepted 300% fee. The
 * same bounds are CHECKed in SQL (migration 20261207120000_platform_fee_settings).
 */
/** Also imported by src/lib/platform-fees.ts — defined here so this client-safe module never
 *  imports the Prisma-backed one. */
export const MAX_FEE_BPS = 2500;
export const MAX_FEE_FLAT_PAISE = 10_000;

const feeBps = z
  .number()
  .int("Use a whole number of basis points")
  .min(0, "Cannot be negative")
  .max(MAX_FEE_BPS, "That is over 25% — enter basis points, where 300 = 3%");
const feeFlatPaise = z
  .number()
  .int("Use a whole number of paise")
  .min(0, "Cannot be negative")
  .max(MAX_FEE_FLAT_PAISE, "That is over ₹100 per ticket");

const orgRef = {
  orgId: z.string().trim().min(1).max(64).optional(),
  orgSlug: z.string().trim().min(1).max(80).optional(),
  reason: operatorReason,
};
const oneOrgRef = (v: { orgId?: string; orgSlug?: string }) =>
  (v.orgId === undefined) !== (v.orgSlug === undefined);
const ONE_ORG_REF = "Name the organization by orgId or orgSlug, not both";

/**
 * POST /api/admin/fees. Three shapes:
 *
 *   { scope: "PLATFORM", bps, flatPaise }             the platform rate
 *   { scope: "ORG", orgSlug | orgId, bps, flatPaise }  an org override (always a pair)
 *   { scope: "ORG", orgSlug | orgId, inherit: true }   clear the override
 */
export const feeSetSchema = z.union([
  z.object({ scope: z.literal("PLATFORM"), bps: feeBps, flatPaise: feeFlatPaise, reason: operatorReason }).strict(),
  z
    .object({ scope: z.literal("ORG"), ...orgRef, bps: feeBps, flatPaise: feeFlatPaise })
    .strict()
    .refine(oneOrgRef, { message: ONE_ORG_REF }),
  z
    .object({ scope: z.literal("ORG"), ...orgRef, inherit: z.literal(true) })
    .strict()
    .refine(oneOrgRef, { message: ONE_ORG_REF }),
]);

export type FeeSetInput = z.infer<typeof feeSetSchema>;

/** GST rates in basis points. 4000 covers the highest GST slab (40%) with nothing to spare. */
export const MAX_GST_BPS = 4000;

const gstBps = z
  .number()
  .int("Use a whole number of basis points")
  .min(0, "Cannot be negative")
  .max(MAX_GST_BPS, "That is over 40% — enter basis points, where 1800 = 18%");

/**
 * POST /api/admin/gst. Two shapes:
 *
 *   { scope: "PLATFORM", ticketGstBps, feeGstBps }                     the platform rates
 *   { scope: "ORG", orgSlug | orgId, ticketGstBps?, feeGstBps? }       an org override PATCH
 *
 * In the ORG shape each rate is independent: a number overrides it, `null` clears the override
 * (inherit the platform rate), and an absent key leaves it alone. At least one must be present.
 */
export const gstSetSchema = z.union([
  z
    .object({ scope: z.literal("PLATFORM"), ticketGstBps: gstBps, feeGstBps: gstBps, reason: operatorReason })
    .strict(),
  z
    .object({
      scope: z.literal("ORG"),
      ...orgRef,
      ticketGstBps: gstBps.nullable().optional(),
      feeGstBps: gstBps.nullable().optional(),
    })
    .strict()
    .refine(oneOrgRef, { message: ONE_ORG_REF })
    .refine((v) => v.ticketGstBps !== undefined || v.feeGstBps !== undefined, {
      message: "Give ticketGstBps, feeGstBps or both (null inherits the platform rate)",
    }),
]);

export type GstSetInput = z.infer<typeof gstSetSchema>;

/**
 * POST /api/admin/whatsapp. Two shapes:
 *
 *   { scope: "PLATFORM", enabled }              the platform switch, for every organization
 *   { scope: "ORG", orgSlug | orgId, blocked }  the operator's block on one organization
 *
 * There is deliberately no shape that writes an organization's own `whatsappEnabled`: that is the
 * organizer's switch (`PUT /api/org`), and an operator writing it would be overwritten by the
 * owner's next save. Blocking is the operator's lever, and it survives whatever the owner does.
 */
export const whatsappSwitchSetSchema = z.union([
  z.object({ scope: z.literal("PLATFORM"), enabled: z.boolean(), reason: operatorReason }).strict(),
  z
    .object({ scope: z.literal("ORG"), ...orgRef, blocked: z.boolean() })
    .strict()
    .refine(oneOrgRef, { message: ONE_ORG_REF }),
]);

export type WhatsAppSwitchSetInput = z.infer<typeof whatsappSwitchSetSchema>;

/**
 * POST /api/admin/orgs/limits — per-organization overrides of the plan limits. Two shapes:
 *
 *   { orgSlug | orgId, limits: { maxSeatsPerEvent: 500, fileQuestions: true, ... } }
 *   { orgSlug | orgId, inherit: true }   drop every override; the plan applies again
 *
 * In `limits`, each key is optional and a key left out is left as it is. A number or boolean sets
 * the override, `null` on a numeric limit means unlimited, and `"inherit"` removes that one
 * override. The bounds are `plan-limits.ts`'s, which also re-validates the stored shape on read.
 */
const inheritOr = <T extends z.ZodTypeAny>(t: T) => z.union([t, z.literal("inherit")]);
const planOverridePatchSchema = z
  .object({
    maxLiveEvents: inheritOr(
      z
        .number()
        .int("Use a whole number of events")
        .min(1, "At least 1 — use \"inherit\" to go back to the plan")
        .max(MAX_LIVE_EVENTS_OVERRIDE, `At most ${MAX_LIVE_EVENTS_OVERRIDE}; use null for unlimited`)
        .nullable()
    ),
    maxSeatsPerEvent: inheritOr(
      z
        .number()
        .int("Use a whole number of seats")
        .min(1, "At least 1 — use \"inherit\" to go back to the plan")
        .max(MAX_SEATS_PER_EVENT_OVERRIDE, `At most ${MAX_SEATS_PER_EVENT_OVERRIDE}; use null for unlimited`)
        .nullable()
    ),
    fileQuestions: inheritOr(z.boolean()),
    razorpayConnect: inheritOr(z.boolean()),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Name at least one limit to change" });

export const orgPlanOverridesSetSchema = z.union([
  z
    .object({ ...orgRef, limits: planOverridePatchSchema })
    .strict()
    .refine(oneOrgRef, { message: ONE_ORG_REF }),
  z
    .object({ ...orgRef, inherit: z.literal(true) })
    .strict()
    .refine(oneOrgRef, { message: ONE_ORG_REF }),
]);

export type OrgPlanOverridesSetInput = z.infer<typeof orgPlanOverridesSetSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// The /admin operator console — read queries
// ─────────────────────────────────────────────────────────────────────────────

/** `GET /api/admin/orgs`. Same posture as the other list queries: a malformed param narrows nothing. */
export const adminOrgListQuerySchema = z.object({
  q: z.string().trim().min(1).max(100).optional().catch(undefined),
  plan: z.enum(["FREE", "PARTNER", "PRO"]).optional().catch(undefined),
  /** Only orgs with an operator override: of the limits, of the fee, or of either. */
  custom: z.enum(["limits", "fee", "any"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).default(1).catch(1),
  pageSize: z.coerce.number().int().min(10).max(100).default(25).catch(25),
});
export type AdminOrgListQuery = z.infer<typeof adminOrgListQuerySchema>;

export const OPERATOR_ACTION_KINDS = [
  "PLAN_SET",
  "LIMITS_SET",
  "ORG_FEE_SET",
  "PLATFORM_FEE_SET",
  "SETTLEMENT_CUT",
  "SETTLEMENT_PAID",
  "WHATSAPP_PLATFORM_SET",
  "WHATSAPP_ORG_BLOCK_SET",
  "PLATFORM_GST_SET",
  "ORG_GST_SET",
] as const;

/** `GET /api/admin/actions`. `kind` may repeat (`?kind=PLAN_SET&kind=LIMITS_SET`). */
export const adminActionListQuerySchema = z.object({
  orgId: z.string().trim().min(1).max(64).optional().catch(undefined),
  kinds: z.array(z.enum(OPERATOR_ACTION_KINDS)).max(OPERATOR_ACTION_KINDS.length).catch([]),
  cursor: z.string().trim().min(1).max(64).optional().catch(undefined),
  take: z.coerce.number().int().min(1).max(100).default(30).catch(30),
});
