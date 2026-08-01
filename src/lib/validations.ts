import { z } from "zod";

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

const optionalUrl = z.union([z.url(), z.literal("")]).optional().nullable();
const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();

// ─────────────────────────────────────────────────────────────────────────────
// Organization
// ─────────────────────────────────────────────────────────────────────────────

export const orgBootstrapSchema = z.object({
  name: z.string().trim().min(2, "Name is required").max(120),
  /** Optional — derived from the name when absent. */
  slug: slugSchema.optional(),
});

export type OrgBootstrapInput = z.infer<typeof orgBootstrapSchema>;

export const orgUpdateSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    about: optionalText(2000),
    logoUrl: optionalUrl,
    website: optionalUrl,
    supportEmail: z.union([z.email(), z.literal("")]).optional().nullable(),
    supportPhone: z
      .union([
        z.string().regex(/^\+[1-9]\d{7,14}$/, "Use E.164 format, e.g. +919876543210"),
        z.literal(""),
      ])
      .optional()
      .nullable(),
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
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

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
  scannerPin: z
    .union([z.string().regex(/^\d{4,8}$/, "PIN must be 4-8 digits"), z.literal("")])
    .optional()
    .nullable(),
};

export const eventCreateSchema = z
  .object(eventBase)
  .refine((v) => new Date(v.endsAt) > new Date(v.startsAt), {
    message: "Event must end after it starts",
    path: ["endsAt"],
  });

export type EventCreateInput = z.infer<typeof eventCreateSchema>;

/**
 * Every field optional, including `status` — publishing is `{ status: "PUBLISHED" }`.
 * The start/end ordering check only runs when both are present; a PATCH that moves only the
 * end date is validated against the stored start in the handler.
 */
export const eventUpdateSchema = z
  .object({
    ...eventBase,
    title: eventBase.title.optional(),
    startsAt: isoDateTimeSchema.optional(),
    endsAt: isoDateTimeSchema.optional(),
    status: eventStatusSchema.optional(),
  })
  .refine(
    (v) =>
      v.startsAt === undefined ||
      v.endsAt === undefined ||
      new Date(v.endsAt) > new Date(v.startsAt),
    { message: "Event must end after it starts", path: ["endsAt"] }
  )
  .refine((v) => Object.keys(v).length > 0, "Nothing to update");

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
