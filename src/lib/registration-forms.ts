import { z } from "zod";
import type {
  FieldScope,
  FieldSemantic,
  FieldType,
  Prisma,
  RegistrationField,
} from "@prisma/client";

/**
 * The registration-form engine. BLUEPRINT.md §4.5, §1.1.
 *
 * Custom registration forms are what make EventsForge a registration platform rather than a
 * payments wrapper — a marathon needs t-shirt size, a trek needs a medical declaration. That
 * makes the *integrity* of this module a product concern, not a convenience: an organizer who
 * cannot trust the CSV three months later has no reason to switch.
 *
 * ── The five invariants ───────────────────────────────────────────────────────
 *
 *  1. **One function builds the validator, and both sides call it.** `buildFieldSchema()` is
 *     the only place in the repo that turns a field definition into a Zod schema. There is no
 *     second, "client-side" copy — if there were, the two would drift, and the drift surfaces
 *     as a buyer who cannot complete checkout with nothing on screen explaining why. The
 *     per-type constructors live in `FIELD_VALIDATORS`, keyed by the Prisma `FieldType` enum,
 *     so a new member added to the enum without a validator here is a **compile error**.
 *
 *  2. **Server validation is authoritative and re-runs on every submission.** The client call
 *     is a convenience that shortens the feedback loop. Nothing here trusts a client-supplied
 *     value: `SELECT`/`MULTISELECT` values are re-checked against the stored `options`, lengths
 *     are re-capped, `FILE` references are re-measured.
 *
 *  3. **Fields are archived, never deleted.** Nothing in this module or in
 *     `/api/events/[id]/fields` hard-deletes a `RegistrationField`; a delete would orphan every
 *     `RegistrationAnswer` already collected. Archiving removes it from the live form and keeps
 *     it in exports.
 *
 *  4. **The form is snapshotted onto the order at checkout.** `snapshotForm()` copies the
 *     *whole* definition — label, help text, type, options, order, tier scoping — onto
 *     `Order.formSnapshot`. Exports render through `restoreForm()` + `renderAnswers()`, never
 *     from the live field list. This is what makes an export faithful after a field has been
 *     archived, renamed, reordered, or had an option removed. BLUEPRINT.md §4.5 names this the
 *     single most common source of "the CSV doesn't match what people filled in" bugs, and the
 *     snapshot is how it is designed out rather than tested for.
 *
 *  5. **Writing answers is idempotent.** `RegistrationAnswer` carries
 *     `@@unique([fieldId, ticketId])` and `@@unique([fieldId, orderId])`; `persistAnswers()`
 *     upserts against exactly those constraints. Phase 5's checkout retries (webhook racing the
 *     client fallback), and a retry must converge on the same rows rather than raising P2002 or
 *     doubling them.
 *
 * ── Scope routing ────────────────────────────────────────────────────────────
 *
 * `FieldScope.PER_ORDER` answers attach to the `Order` (billing address, company name).
 * `PER_TICKET` answers attach to each `Ticket` (t-shirt size, emergency contact). A four-ticket
 * order with two per-ticket fields therefore produces **eight** rows, not two.
 *
 * `ticketTypeIds` narrows a field to specific tiers, and **empty means every tier**. Only the
 * fields that apply to the tiers actually in the cart are validated — a "VIP dinner preference"
 * bound to the VIP tier must not block a general-admission buyer.
 *
 * ── Why this module has no runtime dependency but Zod ─────────────────────────
 *
 * The checkout renderer and the builder UI are client components. Every non-Zod import here is
 * `import type`, so nothing pulls the Prisma runtime into a client bundle, and `persistAnswers`
 * takes the caller's transaction client rather than importing `@/lib/prisma` — the same shape as
 * `consumeHold(tx, …)` in `src/lib/inventory.ts`, and the reason phase 5 can write answers
 * inside the same transaction that mints the tickets. `tests/unit/registration-forms.test.ts`
 * asserts this structurally; do not add a value import.
 *
 * There is no `prisma.$transaction` in this file. Per BUILD-PLAN.md the caller owns the
 * transaction boundary, because the answers have to land with the tickets or not at all.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Bumped only when the snapshot *shape* changes. `restoreForm()` refuses a version it does not
 * understand rather than guessing — a silently mis-parsed snapshot is precisely the failure this
 * whole mechanism exists to prevent.
 */
export const FORM_SNAPSHOT_VERSION = 1 as const;

/** Every member of the Prisma `FieldType` enum. A missing member fails to typecheck. */
export const FIELD_TYPES = [
  "TEXT",
  "TEXTAREA",
  "EMAIL",
  "PHONE",
  "NUMBER",
  "SELECT",
  "MULTISELECT",
  "CHECKBOX",
  "DATE",
  "FILE",
] as const satisfies readonly FieldType[];

export const FIELD_SCOPES = ["PER_ORDER", "PER_TICKET"] as const satisfies readonly FieldScope[];

/** Types whose answer is chosen from `options`. */
export const CHOICE_FIELD_TYPES = ["SELECT", "MULTISELECT"] as const satisfies readonly FieldType[];

export function isChoiceField(type: FieldType): boolean {
  return type === "SELECT" || type === "MULTISELECT";
}

export const DEFAULT_TEXT_MAX_LENGTH = 500;
export const DEFAULT_TEXTAREA_MAX_LENGTH = 5_000;
export const EMAIL_MAX_LENGTH = 254;
/** Digits in the canonical string form of a `NUMBER` answer, sign and decimal point aside. */
export const NUMBER_MAX_DIGITS = 15;
export const MAX_OPTIONS_PER_FIELD = 100;
export const MAX_OPTION_LENGTH = 120;
export const MAX_LABEL_LENGTH = 160;
export const MAX_HELP_TEXT_LENGTH = 500;

/** BLUEPRINT.md §4.5 — an unbounded upload field on a public checkout endpoint is a liability. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_NAME_LENGTH = 200;

/**
 * Fixed allowlist. Registration attachments in practice are a PDF (medical declaration, ID) or
 * a photo.
 *
 * **The extension in a filename is not evidence of anything.** A `.pdf` suffix costs an attacker
 * nothing. This list is a first, cheap filter; the upload route must independently verify the
 * *content type* of the bytes it received and reject a mismatch, and the storage bucket must
 * serve these with a non-executable content-type and `Content-Disposition: attachment`.
 * Validating the reference is all this module can do — it never sees the bytes.
 */
export const ALLOWED_FILE_EXTENSIONS = [
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "heic",
] as const;

/** The companion allowlist for the upload route's server-side content-type check. */
export const ALLOWED_FILE_CONTENT_TYPES: Record<
  (typeof ALLOWED_FILE_EXTENSIONS)[number],
  readonly string[]
> = {
  pdf: ["application/pdf"],
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  webp: ["image/webp"],
  heic: ["image/heic", "image/heif"],
};

/**
 * India only for MVP (BLUEPRINT.md §1.3), so a bare 10-digit number is assumed Indian. A number
 * that already carries a country code is never rewritten.
 */
export const DEFAULT_PHONE_COUNTRY_CODE = "91";

/** E.164: `+` then 8-15 digits, first non-zero. Same pattern as `validations.ts`. */
export const E164_PATTERN = /^\+[1-9]\d{7,14}$/;

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A field definition, normalised and wire-safe.
 *
 * This one type is simultaneously the API response body, the input to `buildFieldSchema()`, and
 * the element stored in `Order.formSnapshot`. That is deliberate: the client cannot build a
 * *different* validator from the server because it is handed the same structure the server used,
 * and the snapshot is not a lossy projection of the row — it is the row.
 *
 * `options` is always an array (`[]` when the type has no choices) and `ticketTypeIds` is always
 * an array (`[]` meaning every tier), so no consumer needs a null check to render.
 */
export type FormFieldDef = {
  id: string;
  label: string;
  helpText: string | null;
  type: FieldType;
  scope: FieldScope;
  required: boolean;
  sortOrder: number;
  options: string[];
  maxLength: number | null;
  ticketTypeIds: string[];
  /** ISO 8601, or null while the field is live. Present in the snapshot for audit clarity. */
  archivedAt: string | null;
};

/** A validated `FILE` answer. The bytes live in Vercel Blob; this is the reference. */
export type FileAnswer = {
  url: string;
  name: string;
  sizeBytes: number;
  contentType: string | null;
};

export type AnswerValue = string | number | boolean | string[] | FileAnswer;

/** Keyed by `RegistrationField.id`. A key absent means the buyer left it blank. */
export type AnswerMap = Record<string, AnswerValue | undefined>;

/**
 * The Zod schema `buildFieldSchema()` produces. Deliberately typed by its *output* rather than
 * as a `ZodObject<…>`: the shape is dynamic, and a consumer that reaches into `.shape` to
 * reconstruct validation is reintroducing the divergence this module exists to prevent. Render
 * from `FormFieldDef[]`, validate through this.
 */
export type FieldSchema = z.ZodType<AnswerMap, unknown>;

export type BuildFieldSchemaOptions = {
  /** Restrict to one scope. Omitted, every scope is included — rarely what you want. */
  scope?: FieldScope;
  /** The tiers actually in the cart. Omitted, no tier filtering is applied. */
  ticketTypeIds?: readonly string[];
  /** Archived fields are excluded by default. Exports pass `true` to re-validate history. */
  includeArchived?: boolean;
};

/** Thrown for programming errors — never for buyer input, which returns issues instead. */
export class FormEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormEngineError";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Normalisation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Prisma row → `FormFieldDef`. The only place `options` (a `Json?` column) is coerced, so a
 * legacy row holding a string, an object, or nulls inside the array cannot reach a validator.
 */
export function toFormFieldDef(row: RegistrationField): FormFieldDef {
  return {
    id: row.id,
    label: row.label,
    helpText: row.helpText,
    type: row.type,
    scope: row.scope,
    required: row.required,
    sortOrder: row.sortOrder,
    options: coerceOptions(row.options),
    maxLength: row.maxLength,
    ticketTypeIds: [...row.ticketTypeIds],
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
  };
}

/** Defensive: `Json?` can hold anything a past migration or a manual fix put there. */
function coerceOptions(raw: Prisma.JsonValue | null | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") out.push(item);
  }
  return out;
}

/**
 * E.164 for WhatsApp delivery (BLUEPRINT.md §7). Pure and total — it never throws; an input it
 * cannot make sense of comes back in a shape the E.164 pattern rejects, so the *schema* reports
 * the failure with the field's label attached rather than this function reporting it without one.
 */
export function normalizeE164(
  raw: string,
  defaultCountryCode: string = DEFAULT_PHONE_COUNTRY_CODE
): string {
  const compact = raw.trim();
  if (compact.startsWith("+")) {
    return `+${compact.slice(1).replace(/\D/g, "")}`;
  }

  const digits = compact.replace(/\D/g, "");
  // International prefix dialled the old way.
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  // Bare national number.
  if (digits.length === 10) return `+${defaultCountryCode}${digits}`;
  // National number with a trunk zero.
  if (digits.length === 11 && digits.startsWith("0")) {
    return `+${defaultCountryCode}${digits.slice(1)}`;
  }
  return `+${digits}`;
}

/** Ascending `sortOrder`, ties broken by id so the order is total and stable across processes. */
export function sortFields(fields: readonly FormFieldDef[]): FormFieldDef[] {
  return [...fields].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Empty `ticketTypeIds` means every tier — the rule BLUEPRINT.md §4.5 states explicitly. */
export function fieldAppliesToTiers(
  field: FormFieldDef,
  ticketTypeIds: readonly string[]
): boolean {
  if (field.ticketTypeIds.length === 0) return true;
  return field.ticketTypeIds.some((id) => ticketTypeIds.includes(id));
}

/** The fields a given scope and cart actually put on screen, in display order. */
export function applicableFields(
  fields: readonly FormFieldDef[],
  opts: BuildFieldSchemaOptions = {}
): FormFieldDef[] {
  const selected = fields.filter((f) => {
    if (!opts.includeArchived && f.archivedAt) return false;
    if (opts.scope && f.scope !== opts.scope) return false;
    if (opts.ticketTypeIds && !fieldAppliesToTiers(f, opts.ticketTypeIds)) return false;
    return true;
  });
  return sortFields(selected);
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-type validators
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `""`, `null`, whitespace and `[]` all mean "left blank", and blank is `undefined` everywhere
 * below so requiredness is decided in exactly one place.
 *
 * `false` is **not** blank: an unticked optional consent box is a real answer of "no".
 */
function blankToUndefined(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string" && value.trim() === "") return undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  return value;
}

function textCap(field: FormFieldDef, fallback: number): number {
  if (field.maxLength && field.maxLength > 0) return Math.min(field.maxLength, fallback);
  return fallback;
}

/**
 * One constructor per `FieldType`, keyed by the enum. Adding a member to `FieldType` in
 * `prisma/schema.prisma` without adding an entry here is a type error — which is the point.
 * Nothing about a field's type is decided by an `if` chain that could quietly fall through to a
 * permissive default.
 *
 * Each returns the validator for a **present** value. Requiredness is layered on afterwards by
 * `buildFieldSchema`, so "is it there" and "is it valid" never disagree between two code paths.
 */
const FIELD_VALIDATORS: Record<FieldType, (field: FormFieldDef) => z.ZodType> = {
  TEXT: (field) =>
    z
      .string({ error: `${field.label} must be text` })
      .trim()
      .max(textCap(field, DEFAULT_TEXT_MAX_LENGTH), {
        error: `${field.label} must be at most ${textCap(field, DEFAULT_TEXT_MAX_LENGTH)} characters`,
      }),

  TEXTAREA: (field) =>
    z
      .string({ error: `${field.label} must be text` })
      .trim()
      .max(textCap(field, DEFAULT_TEXTAREA_MAX_LENGTH), {
        error: `${field.label} must be at most ${textCap(field, DEFAULT_TEXTAREA_MAX_LENGTH)} characters`,
      }),

  EMAIL: (field) =>
    z
      .string({ error: `${field.label} must be text` })
      .trim()
      .toLowerCase()
      .max(textCap(field, EMAIL_MAX_LENGTH), {
        error: `${field.label} is too long`,
      })
      .pipe(z.email({ error: `${field.label} must be a valid email address` })),

  /**
   * Normalises *into* E.164 rather than merely checking for it. The stored value is what
   * `notifications.ts` hands WhatsApp, so "98765 43210" and "+91 98765-43210" must not become
   * two different rows for the same person.
   */
  PHONE: (field) =>
    z
      .string({ error: `${field.label} must be text` })
      .trim()
      .max(24, { error: `${field.label} is too long` })
      .transform((raw) => normalizeE164(raw))
      .refine((value) => E164_PATTERN.test(value), {
        error: `${field.label} must be a valid phone number, e.g. +919876543210`,
      }),

  /**
   * `NaN` and `Infinity` are rejected explicitly. `z.number()` alone lets `Infinity` through as a
   * number, and either one round-trips through `String()` into a value no downstream consumer —
   * CSV, PDF, an organizer's spreadsheet — can do anything with.
   */
  NUMBER: (field) =>
    z
      .preprocess((raw) => {
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          // Only a plain decimal literal. `Number()` maps "0x10", "1e999" and " " to values a
          // buyer never typed.
          if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) return raw;
          return Number(trimmed);
        }
        return raw;
      }, z.number({ error: `${field.label} must be a number` }))
      .refine((n) => Number.isFinite(n), { error: `${field.label} must be a number` })
      .refine(
        (n) => digitCount(n) <= Math.min(field.maxLength ?? NUMBER_MAX_DIGITS, NUMBER_MAX_DIGITS),
        {
          error: `${field.label} has too many digits`,
        }
      ),

  /**
   * The submitted value is checked against the stored `options`. The client renders a `<select>`,
   * but the client is not what posts to the API — anything can, and an unlisted value would make
   * every downstream count ("how many mediums?") quietly wrong.
   */
  SELECT: (field) =>
    z
      .string({ error: `${field.label} must be one of the listed options` })
      .trim()
      .refine((value) => field.options.includes(value), {
        error: `${field.label} must be one of the listed options`,
      }),

  MULTISELECT: (field) =>
    z
      .array(z.string().trim(), { error: `${field.label} must be a list of options` })
      .max(Math.max(field.options.length, 1), { error: `${field.label} has too many selections` })
      .refine((values) => values.every((v) => field.options.includes(v)), {
        error: `${field.label} must only contain the listed options`,
      })
      .refine((values) => new Set(values).size === values.length, {
        error: `${field.label} must not repeat an option`,
      })
      // Stored in the option order the organizer defined, not the click order, so two identical
      // answers compare equal and an export column is stable.
      .transform((values) => field.options.filter((o) => values.includes(o))),

  /**
   * Accepts the string forms an HTML form and a JSON client each produce. Requiredness for a
   * checkbox means "ticked" — see `buildFieldSchema`.
   */
  CHECKBOX: (field) =>
    z.preprocess((raw) => {
      if (raw === "true" || raw === "on" || raw === 1) return true;
      if (raw === "false" || raw === "off" || raw === 0) return false;
      return raw;
    }, z.boolean({ error: `${field.label} must be ticked or left unticked` })),

  /**
   * Calendar date, no time, no zone. A date of birth or an arrival day is not an instant, and
   * storing one as a timestamp is how it shifts by a day for half the country. `z.iso.date()`
   * rejects 2026-02-30, not just a malformed string.
   */
  DATE: (field) =>
    z
      .string({ error: `${field.label} must be a date` })
      .trim()
      // Tolerate a full ISO datetime from a native picker; the date part is what is kept.
      .transform((raw) => (raw.length > 10 && raw[10] === "T" ? raw.slice(0, 10) : raw))
      .pipe(z.iso.date({ error: `${field.label} must be a valid date (YYYY-MM-DD)` })),

  /**
   * Validates the **reference**, never the bytes — this module does not upload and never sees
   * them. See `ALLOWED_FILE_EXTENSIONS`: the extension is a cheap filter, not proof, and the
   * upload route owns the content-type check.
   */
  FILE: (field) =>
    z
      .object(
        {
          url: z.url({ error: `${field.label} must be an uploaded file` }),
          name: z
            .string()
            .trim()
            .min(1, { error: `${field.label} is missing a filename` })
            .max(MAX_FILE_NAME_LENGTH, { error: `${field.label} has too long a filename` }),
          sizeBytes: z
            .number({ error: `${field.label} is missing a file size` })
            .int({ error: `${field.label} has an invalid file size` })
            .positive({ error: `${field.label} must not be empty` })
            .max(MAX_FILE_BYTES, {
              error: `${field.label} must be at most ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB`,
            }),
          contentType: z.string().trim().max(120).nullish(),
        },
        { error: `${field.label} must be an uploaded file` }
      )
      .refine((file) => isAllowedFileName(file.name), {
        error: `${field.label} must be one of: ${ALLOWED_FILE_EXTENSIONS.join(", ")}`,
      })
      .transform(
        (file): FileAnswer => ({
          url: file.url,
          name: file.name,
          sizeBytes: file.sizeBytes,
          contentType: file.contentType ?? null,
        })
      ),
};

function digitCount(n: number): number {
  return String(Math.abs(Math.trunc(n))).length;
}

/** Extension allowlist, plus the obvious path- and null-byte tricks in a filename. */
export function isAllowedFileName(name: string): boolean {
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  return (ALLOWED_FILE_EXTENSIONS as readonly string[]).includes(ext);
}

// ─────────────────────────────────────────────────────────────────────────────
// buildFieldSchema — the one function both sides call
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Field definitions → a Zod schema keyed by field id.
 *
 * **Call this from the client and from the server.** Nothing else in the repo may construct
 * validation for a registration answer. The client gets `FormFieldDef[]` from
 * `GET /api/events/[id]/fields` (or from the order's snapshot, for a past order) and passes the
 * identical array here; the server passes the rows it just read. Same input, same function, same
 * verdict — there is no third place for the two to drift apart.
 *
 * Unknown keys are stripped rather than rejected: a payload carrying an answer to a field that
 * has since been archived, or to a tier that is not in this cart, is not an error — that answer
 * simply does not exist for this order, and dropping it is how a stale open tab still checks out.
 *
 * Requiredness is applied at the *object* level, not per key, for two reasons: the error message
 * can name the field's label instead of Zod's internal type description, and `CHECKBOX` gets the
 * only sane consent semantics — required means **must be ticked**, not "must be present", since
 * `false` is present and is exactly the answer a consent gate must refuse.
 */
export function buildFieldSchema(
  fields: readonly FormFieldDef[],
  opts: BuildFieldSchemaOptions = {}
): FieldSchema {
  const applicable = applicableFields(fields, opts);

  const shape: Record<string, z.ZodType> = {};
  for (const field of applicable) {
    shape[field.id] = z.preprocess(blankToUndefined, FIELD_VALIDATORS[field.type](field).optional());
  }

  const schema = z.object(shape).superRefine((value, ctx) => {
    const answers = value as Record<string, unknown>;
    for (const field of applicable) {
      if (!field.required) continue;
      const answer = answers[field.id];

      if (field.type === "CHECKBOX") {
        if (answer !== true) {
          ctx.addIssue({
            code: "custom",
            path: [field.id],
            message: `${field.label} must be accepted to continue`,
          });
        }
        continue;
      }

      if (answer === undefined) {
        ctx.addIssue({
          code: "custom",
          path: [field.id],
          message: `${field.label} is required`,
        });
      }
    }
  });

  // The shape is genuinely dynamic, so Zod infers `{ [k: string]: unknown }` for it. The cast
  // narrows to what the validators above actually produce; it does not weaken any check.
  return schema as unknown as FieldSchema;
}

// ─────────────────────────────────────────────────────────────────────────────
// Issues
// ─────────────────────────────────────────────────────────────────────────────

export type AnswerIssue = {
  /** null when the issue is not attributable to a single field. */
  fieldId: string | null;
  /** The label as the buyer saw it, resolved from the same definitions that were validated. */
  label: string | null;
  message: string;
};

/** Zod issues → issues a UI can put next to the right input. */
export function toAnswerIssues(
  error: z.ZodError,
  fields: readonly FormFieldDef[]
): AnswerIssue[] {
  const labels = new Map(fields.map((f) => [f.id, f.label]));
  return error.issues.map((issue) => {
    const key = typeof issue.path[0] === "string" ? issue.path[0] : null;
    return {
      fieldId: key,
      label: key ? (labels.get(key) ?? null) : null,
      message: issue.message,
    };
  });
}

export type ParseAnswersResult =
  | { ok: true; value: AnswerMap }
  | { ok: false; issues: AnswerIssue[] };

/**
 * `buildFieldSchema` + `safeParse` + issue mapping, which is what both callers want in practice.
 * Kept as a thin wrapper so the schema itself stays available for form-library resolvers.
 */
export function parseAnswers(
  fields: readonly FormFieldDef[],
  input: unknown,
  opts: BuildFieldSchemaOptions = {}
): ParseAnswersResult {
  const applicable = applicableFields(fields, opts);
  const result = buildFieldSchema(fields, opts).safeParse(input ?? {});
  if (!result.success) {
    return { ok: false, issues: toAnswerIssues(result.error, applicable) };
  }
  return { ok: true, value: result.data };
}

// ─────────────────────────────────────────────────────────────────────────────
// Submissions — order-scoped and ticket-scoped in one pass
// ─────────────────────────────────────────────────────────────────────────────

/** One entry per ticket the order will mint, in the order they will be minted. */
export type TicketAnswersInput = {
  ticketTypeId: string;
  answers?: unknown;
};

export type FormSubmissionInput = {
  order?: unknown;
  tickets?: readonly TicketAnswersInput[];
};

export type SubmissionIssue = AnswerIssue & {
  scope: FieldScope;
  /** Index into `tickets` for a `PER_TICKET` issue; null for `PER_ORDER`. */
  ticketIndex: number | null;
};

export type ValidatedTicketAnswers = { ticketTypeId: string; answers: AnswerMap };

export type ValidatedSubmission = {
  order: AnswerMap;
  tickets: ValidatedTicketAnswers[];
};

export type ValidateSubmissionResult =
  | { ok: true; value: ValidatedSubmission }
  | { ok: false; issues: SubmissionIssue[] };

/**
 * The authoritative check phase 5 runs before it mints anything.
 *
 * `PER_ORDER` fields are validated once, against the union of tiers in the cart. `PER_TICKET`
 * fields are validated once **per ticket**, each against only that ticket's own tier — so a
 * field bound to the VIP tier is required on the VIP seat and absent from the GA seat in the
 * same order.
 *
 * Every issue is collected rather than short-circuiting on the first: a buyer fixing one field
 * at a time through four tickets is how a checkout gets abandoned.
 */
// ─────────────────────────────────────────────────────────────────────────────
// Eligibility and approximate option caps — PLAN-EVENT-PARITY.md Phase 3
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What `validateSubmission()` needs in order to check things that are not properties of a field.
 *
 * All of it is resolved by the caller, from rows this module never queries. In particular
 * `dateOfBirthFieldId` is supplied rather than discovered, because `FormFieldDef` deliberately
 * carries no `semantic` — that type describes how to render and validate one answer, and "which
 * field is the date of birth" is a question about the event, not about the field.
 */
export type EligibilityContext = {
  /**
   * Race day as a **calendar date in the event's own timezone**, `YYYY-MM-DD`.
   *
   * "Age on race day" is how every event with a floor states it. Measuring at checkout would
   * admit a 17-year-old who buys in August for a September event and turn them away at the gate.
   *
   * **A date string, not a `Date`, and that is the fix for a live bug.** This used to take the
   * `Event.startsAt` instant and reduce it to a calendar date in UTC, on the reasoning that
   * resolving the event's zone here would move a birthday for half the world. That reasoning was
   * wrong in the one direction that matters: a 05:00 IST flag-off is 23:30 UTC *the previous
   * day*, so every entrant came out a year young and anybody sitting exactly on the floor was
   * refused. Early-morning races are precisely the events that carry age limits.
   *
   * Passing the date already reduced removes the whole class of error — no zone logic survives
   * in here, and the caller resolves it once with `calendarDateIn()`.
   */
  asOfDate: string;
  /**
   * The live `DATE_OF_BIRTH` field for this event, or null if it asks for no date of birth.
   *
   * Null disables every age check. A tier carrying a floor on an event that never asks for a
   * birthday is a floor that *cannot* be evaluated, and refusing every buyer on a misconfigured
   * tier is far worse than admitting one who is too young — the editor warns instead.
   */
  dateOfBirthFieldId: string | null;
  /** `minAgeYears` by ticket type id. An absent entry means no floor. */
  minAgeByTicketType: Readonly<Record<string, number>>;
  /** Tier names, for a message that says which ticket was refused. */
  tierNames?: Readonly<Record<string, string>>;
};

/**
 * Per-option usage for the approximate caps.
 *
 * `limits` comes from `RegistrationField.optionLimits`; `used` is a count of existing answers,
 * taken by the caller in a plain query. **Both are a snapshot** — see `optionLimits` in the
 * schema for why that is deliberate and why nothing here tries to make it exact.
 */
export type OptionUsageContext = {
  /** fieldId → option value → cap. */
  limits: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** fieldId → option value → how many answers already reference it. */
  used: Readonly<Record<string, Readonly<Record<string, number>>>>;
};

/**
 * Whole years between two `YYYY-MM-DD` calendar dates.
 *
 * **Calendar arithmetic, never a division by 365.25.** A duration-based age is wrong for anyone
 * born on 29 February and drifts by a day either side of a birthday for everybody else — and the
 * people this refuses are, by construction, the ones sitting exactly on the boundary.
 *
 * **Two date strings, no `Date` and no timezone.** Both sides are already calendar dates by the
 * time they reach here — the birthday because `FIELD_VALIDATORS.DATE` stores a bare `YYYY-MM-DD`,
 * race day because the caller reduced it with `calendarDateIn()`. An earlier version took the
 * event *instant* and reduced it in UTC, which made a 05:00 IST flag-off land on the previous
 * day and refused everybody sitting exactly on the floor. Keeping zones out of this function
 * entirely is what stops that returning.
 *
 * Returns null for a date it cannot read, so an unparseable answer is never silently treated as
 * age zero.
 */
export function ageInYearsAt(birthDate: string, asOfDate: string): number | null {
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate.trim());
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOfDate.trim());
  if (!b || !a) return null;
  const [by, bm, bd] = [Number(b[1]), Number(b[2]), Number(b[3])];
  const [ay, am, ad] = [Number(a[1]), Number(a[2]), Number(a[3])];

  let age = ay - by;
  // Birthday has not come round yet in the `asOfDate` year.
  if (am < bm || (am === bm && ad < bd)) age -= 1;
  return age;
}

/**
 * An instant reduced to its calendar date in a given IANA zone, `YYYY-MM-DD`.
 *
 * `en-CA` because it is the locale whose short date format *is* ISO order; building the string
 * from `formatToParts` avoids depending on that being true.
 */
export function calendarDateIn(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Age floors, checked per ticket.
 *
 * Runs only over tickets whose answers already parsed — a ticket with a malformed date of birth
 * has an issue against that field already, and adding "you are too young" on top of "that is not
 * a date" is two messages for one mistake.
 */
function checkEligibility(
  validated: readonly ValidatedTicketAnswers[],
  ctx: EligibilityContext
): SubmissionIssue[] {
  const issues: SubmissionIssue[] = [];
  if (!ctx.dateOfBirthFieldId) return issues;

  for (const [index, ticket] of validated.entries()) {
    const floor = ctx.minAgeByTicketType[ticket.ticketTypeId];
    if (floor === undefined) continue;

    const answer = ticket.answers[ctx.dateOfBirthFieldId];
    // Unanswered. Whether that is allowed is `required`'s job, not this one — a floor must not
    // become a back-door way of making a field mandatory, because the message would be wrong.
    if (typeof answer !== "string" || answer === "") continue;

    const age = ageInYearsAt(answer, ctx.asOfDate);
    if (age === null || age >= floor) continue;

    const tier = ctx.tierNames?.[ticket.ticketTypeId] ?? "This ticket";
    issues.push({
      fieldId: ctx.dateOfBirthFieldId,
      label: null,
      /*
       * Names the tier, the floor, and the age we computed. A bare "not eligible" leaves a buyer
       * unable to tell whether they mistyped their birthday or picked the wrong distance — and on
       * an event with four categories at four different floors, the right move is usually to
       * change the ticket rather than to give up.
       */
      message:
        `${tier} is open to ages ${floor} and above. ` +
        `The date of birth given is ${age} on the day of the event.`,
      scope: "PER_TICKET",
      ticketIndex: index,
    });
  }

  return issues;
}

/** One answer's chosen options, whatever the field's arity. */
function chosenOptions(value: AnswerValue | undefined): string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

/**
 * Approximate per-option caps.
 *
 * Counts what this submission asks for on top of what is already used, and refuses an option that
 * would go past its limit. **This is a courtesy, not a guarantee** — two carts submitting at once
 * both read the same `used` snapshot and both may pass. See `optionLimits` in the schema for why
 * that trade is the right one, and why nothing here tries to close it with a lock.
 */
function checkOptionCaps(
  validated: readonly ValidatedTicketAnswers[],
  order: AnswerMap,
  ctx: OptionUsageContext
): SubmissionIssue[] {
  const issues: SubmissionIssue[] = [];

  // Demand from this submission alone, so a cart taking the last three larges is refused on the
  // third rather than being waved through because each ticket looked fine on its own.
  const wanted = new Map<string, number>();
  const key = (fieldId: string, option: string) => `${fieldId} ${option}`;

  const tally = (answers: AnswerMap) => {
    for (const [fieldId, value] of Object.entries(answers)) {
      if (!ctx.limits[fieldId]) continue;
      for (const option of chosenOptions(value)) {
        wanted.set(key(fieldId, option), (wanted.get(key(fieldId, option)) ?? 0) + 1);
      }
    }
  };
  tally(order);
  for (const t of validated) tally(t.answers);

  // Reported against the first ticket that asked for the exhausted option, so the message lands
  // next to an input the buyer can actually change.
  const reported = new Set<string>();
  const report = (fieldId: string, option: string, ticketIndex: number | null) => {
    const limit = ctx.limits[fieldId]?.[option];
    if (limit === undefined) return;
    const used = ctx.used[fieldId]?.[option] ?? 0;
    const asked = wanted.get(key(fieldId, option)) ?? 0;
    if (used + asked <= limit) return;
    if (reported.has(key(fieldId, option))) return;
    reported.add(key(fieldId, option));

    const left = Math.max(0, limit - used);
    issues.push({
      fieldId,
      label: null,
      message:
        left === 0
          ? `"${option}" is no longer available. Please choose another.`
          : `Only ${left} left of "${option}". Please choose another for the rest.`,
      scope: ticketIndex === null ? "PER_ORDER" : "PER_TICKET",
      ticketIndex,
    });
  };

  for (const [fieldId, value] of Object.entries(order)) {
    for (const option of chosenOptions(value)) report(fieldId, option, null);
  }
  for (const [index, t] of validated.entries()) {
    for (const [fieldId, value] of Object.entries(t.answers)) {
      for (const option of chosenOptions(value)) report(fieldId, option, index);
    }
  }

  return issues;
}

export function validateSubmission(
  fields: readonly FormFieldDef[],
  input: FormSubmissionInput,
  opts: {
    includeArchived?: boolean;
    /** Age floors. Omitted, no age is checked — see `EligibilityContext`. */
    eligibility?: EligibilityContext;
    /** Approximate per-option caps. Omitted, no option is capped. */
    optionUsage?: OptionUsageContext;
  } = {}
): ValidateSubmissionResult {
  const tickets = input.tickets ?? [];
  const cartTicketTypeIds = [...new Set(tickets.map((t) => t.ticketTypeId))];
  const issues: SubmissionIssue[] = [];

  const orderResult = parseAnswers(fields, input.order, {
    scope: "PER_ORDER",
    ticketTypeIds: cartTicketTypeIds,
    includeArchived: opts.includeArchived,
  });
  if (!orderResult.ok) {
    issues.push(...orderResult.issues.map((i) => ({ ...i, scope: "PER_ORDER" as const, ticketIndex: null })));
  }

  const validatedTickets: ValidatedTicketAnswers[] = [];
  for (const [index, ticket] of tickets.entries()) {
    const result = parseAnswers(fields, ticket.answers, {
      scope: "PER_TICKET",
      ticketTypeIds: [ticket.ticketTypeId],
      includeArchived: opts.includeArchived,
    });
    if (!result.ok) {
      issues.push(
        ...result.issues.map((i) => ({ ...i, scope: "PER_TICKET" as const, ticketIndex: index }))
      );
      continue;
    }
    validatedTickets.push({ ticketTypeId: ticket.ticketTypeId, answers: result.value });
  }

  /*
   * Shape first, then policy.
   *
   * Both checks below run only once every answer has parsed, and only over the tickets that
   * parsed — a ticket whose date of birth is not a date already carries an issue saying so, and
   * stacking "you are too young" on top of it is two messages for one mistake. It also means
   * neither check ever has to defend itself against a malformed value.
   */
  if (issues.length > 0) return { ok: false, issues };

  const orderAnswers = orderResult.ok ? orderResult.value : {};

  if (opts.eligibility) {
    issues.push(...checkEligibility(validatedTickets, opts.eligibility));
  }
  if (opts.optionUsage) {
    issues.push(...checkOptionCaps(validatedTickets, orderAnswers, opts.optionUsage));
  }

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    value: {
      order: orderAnswers,
      tickets: validatedTickets,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Snapshot and restore
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What lands in `Order.formSnapshot`. Self-sufficient by construction: it carries the full
 * definition of every field the buyer saw, so archiving, renaming, reordering, retyping or
 * re-optioning a field afterwards changes nothing about how this order renders.
 */
export type FormSnapshot = {
  version: typeof FORM_SNAPSHOT_VERSION;
  /** ISO 8601, UTC. When the buyer saw this form. */
  capturedAt: string;
  /** Tiers in the cart at capture time; `[]` when the snapshot was not tier-scoped. */
  ticketTypeIds: string[];
  fields: FormFieldDef[];
};

/**
 * Take the snapshot. Called once, at checkout, before any answer is written.
 *
 * Pass the cart's tiers so the snapshot records the form the buyer *actually* saw rather than
 * every field on the event — a GA buyer never saw the VIP dinner question and their export
 * should not carry an empty column for it.
 */
export function snapshotForm(
  fields: readonly FormFieldDef[],
  opts: { ticketTypeIds?: readonly string[]; capturedAt?: Date } = {}
): FormSnapshot {
  return {
    version: FORM_SNAPSHOT_VERSION,
    capturedAt: (opts.capturedAt ?? new Date()).toISOString(),
    ticketTypeIds: opts.ticketTypeIds ? [...new Set(opts.ticketTypeIds)] : [],
    fields: applicableFields(fields, { ticketTypeIds: opts.ticketTypeIds }),
  };
}

const fileAnswerSchema = z.object({
  url: z.string(),
  name: z.string(),
  sizeBytes: z.number(),
  contentType: z.string().nullable(),
});

/**
 * Parsed permissively on the way *in* and strictly on the way *out*: the snapshot was written by
 * an older deploy of this same module, so it is trusted as to shape but not as to completeness.
 * Missing optional keys are filled with the same defaults `toFormFieldDef` produces.
 */
const snapshotFieldSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  helpText: z.string().nullish().transform((v) => v ?? null),
  type: z.enum(FIELD_TYPES),
  scope: z.enum(FIELD_SCOPES),
  required: z.boolean().default(false),
  sortOrder: z.number().int().default(0),
  options: z.array(z.string()).default([]),
  maxLength: z.number().int().nullish().transform((v) => v ?? null),
  ticketTypeIds: z.array(z.string()).default([]),
  archivedAt: z.string().nullish().transform((v) => v ?? null),
});

const snapshotSchema = z.object({
  version: z.number().int(),
  capturedAt: z.string().default(() => new Date(0).toISOString()),
  ticketTypeIds: z.array(z.string()).default([]),
  fields: z.array(snapshotFieldSchema).default([]),
});

/**
 * `Order.formSnapshot` → the form the attendee actually saw.
 *
 * Feed the result to `buildFieldSchema()` to re-validate an old order, or to `renderAnswers()`
 * to export one. Either way the live `RegistrationField` rows are never consulted, which is what
 * makes an export faithful after a field is archived.
 *
 * Three behaviours worth knowing:
 *
 *   - `null`/`undefined` yields an empty snapshot. Orders predating this feature, and orders on
 *     events with no registration form, both legitimately have no snapshot.
 *   - A snapshot whose `version` this build does not understand **throws**. Guessing at an
 *     unknown shape produces a CSV that is subtly wrong, which is worse than one that is loudly
 *     missing — an operator can retry a failed export, but nobody re-checks a plausible one.
 *   - A structurally broken snapshot throws for the same reason.
 */
export function restoreForm(snapshot: unknown): FormSnapshot {
  if (snapshot === null || snapshot === undefined) {
    return {
      version: FORM_SNAPSHOT_VERSION,
      capturedAt: new Date(0).toISOString(),
      ticketTypeIds: [],
      fields: [],
    };
  }

  const parsed = snapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    throw new FormEngineError(
      `Order.formSnapshot is not a readable form snapshot: ${parsed.error.issues[0]?.message ?? "unknown shape"}`
    );
  }
  if (parsed.data.version !== FORM_SNAPSHOT_VERSION) {
    throw new FormEngineError(
      `Order.formSnapshot is version ${parsed.data.version}; this build understands version ${FORM_SNAPSHOT_VERSION}`
    );
  }

  return {
    version: FORM_SNAPSHOT_VERSION,
    capturedAt: parsed.data.capturedAt,
    ticketTypeIds: parsed.data.ticketTypeIds,
    fields: sortFields(parsed.data.fields),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Answer rows — encode, persist, render
// ─────────────────────────────────────────────────────────────────────────────

/** A `RegistrationAnswer` row, before it has an id. Exactly one of the two ids is set. */
export type AnswerRow = {
  fieldId: string;
  orderId: string | null;
  ticketId: string | null;
  value: string | null;
  valueJson: unknown | null;
};

/** The persisted shape, as read back for rendering. */
export type StoredAnswer = {
  fieldId: string;
  value: string | null;
  valueJson: unknown;
};

/**
 * `AnswerValue` → the two columns.
 *
 * `value` is the scalar and the Blob URL, `valueJson` is the structured payload — matching the
 * comments on the model. A `FILE` answer puts the URL in `value` so every existing query that
 * reads `value` keeps working, and the filename and size in `valueJson` so an export can show
 * what was uploaded without fetching it.
 */
export function encodeAnswer(
  type: FieldType,
  value: AnswerValue
): { value: string | null; valueJson: unknown | null } {
  switch (type) {
    case "MULTISELECT":
      return { value: null, valueJson: Array.isArray(value) ? value : [] };
    case "FILE": {
      const file = value as FileAnswer;
      return {
        value: file.url,
        valueJson: { name: file.name, sizeBytes: file.sizeBytes, contentType: file.contentType },
      };
    }
    case "CHECKBOX":
      return { value: value === true ? "true" : "false", valueJson: null };
    case "NUMBER":
      return { value: String(value), valueJson: null };
    default:
      return { value: typeof value === "string" ? value : String(value), valueJson: null };
  }
}

/** The inverse. Returns `undefined` for an answer that was never given. */
export function decodeAnswer(type: FieldType, stored: StoredAnswer): AnswerValue | undefined {
  switch (type) {
    case "MULTISELECT": {
      if (!Array.isArray(stored.valueJson)) return undefined;
      return stored.valueJson.filter((v): v is string => typeof v === "string");
    }
    case "FILE": {
      if (!stored.value) return undefined;
      const meta = fileAnswerSchema
        .partial()
        .safeParse(stored.valueJson ?? {});
      const parsed = meta.success ? meta.data : {};
      return {
        url: stored.value,
        name: parsed.name ?? "",
        sizeBytes: parsed.sizeBytes ?? 0,
        contentType: parsed.contentType ?? null,
      };
    }
    case "CHECKBOX":
      if (stored.value === null) return undefined;
      return stored.value === "true";
    case "NUMBER": {
      if (stored.value === null) return undefined;
      const n = Number(stored.value);
      return Number.isFinite(n) ? n : undefined;
    }
    default:
      return stored.value ?? undefined;
  }
}

export type BuildAnswerRowsInput = {
  orderId: string;
  /** The definitions the submission was validated against — live rows or a restored snapshot. */
  fields: readonly FormFieldDef[];
  submission: ValidatedSubmission;
  /** Minted ticket ids, positionally aligned with `submission.tickets`. */
  ticketIds: readonly string[];
};

/**
 * A validated submission plus the ids it attaches to → the exact `RegistrationAnswer` rows.
 *
 * Pure, so phase 5 can build the rows before opening its transaction and keep the lock window
 * short (BLUEPRINT.md §4.2). Two structural assertions, both programming errors rather than
 * buyer input, so both throw:
 *
 *   - `ticketIds` must line up 1:1 with `submission.tickets`. Off-by-one here would attach an
 *     attendee's emergency contact to somebody else's ticket, and nothing downstream would ever
 *     notice.
 *   - a field id in the submission must exist in `fields`, or its type is unknown and the
 *     encoding would be a guess.
 */
export function buildAnswerRows(input: BuildAnswerRowsInput): AnswerRow[] {
  const { orderId, fields, submission, ticketIds } = input;

  if (ticketIds.length !== submission.tickets.length) {
    throw new FormEngineError(
      `buildAnswerRows: ${ticketIds.length} ticket ids for ${submission.tickets.length} validated tickets`
    );
  }

  const byId = new Map(fields.map((f) => [f.id, f]));
  const rows: AnswerRow[] = [];

  const push = (fieldId: string, value: AnswerValue | undefined, ids: { orderId: string | null; ticketId: string | null }) => {
    if (value === undefined) return; // blank optional: absence of a row is the absence of an answer
    const field = byId.get(fieldId);
    if (!field) {
      throw new FormEngineError(`buildAnswerRows: no definition for field ${fieldId}`);
    }
    const encoded = encodeAnswer(field.type, value);
    rows.push({ fieldId, orderId: ids.orderId, ticketId: ids.ticketId, ...encoded });
  };

  for (const [fieldId, value] of Object.entries(submission.order)) {
    push(fieldId, value, { orderId, ticketId: null });
  }

  for (const [index, ticket] of submission.tickets.entries()) {
    const ticketId = ticketIds[index];
    for (const [fieldId, value] of Object.entries(ticket.answers)) {
      push(fieldId, value, { orderId: null, ticketId });
    }
  }

  return rows;
}

/**
 * A caller-supplied transaction client, exactly as `InventoryTx` in `src/lib/inventory.ts`.
 * Phase 5 writes answers in the same transaction that mints the tickets and flips the order to
 * PAID; passing the base `PrismaClient` works too, for admin tooling.
 */
export type RegistrationTx = Prisma.TransactionClient;

/**
 * Write the rows. **Idempotent** — this is the property phase 5 depends on.
 *
 * Razorpay's webhook races the client's success callback, so `markOrderPaid()` can run twice
 * for one order. Each row is upserted against the unique constraint that matches its scope
 * (`fieldId_ticketId` for per-ticket, `fieldId_orderId` for per-order), so the second run
 * converges on the same rows instead of raising P2002 or doubling the answers. Both constraints
 * exist in `prisma/schema.prisma` for precisely this.
 *
 * `valueJson` is omitted rather than set to null when there is none: clearing a nullable `Json`
 * column needs `Prisma.DbNull`, a *runtime* import that would drag the Prisma client into every
 * client bundle importing this module. Only `MULTISELECT` and `FILE` ever set it, and a field's
 * type cannot change once it has answers, so a row that has no `valueJson` can never need one.
 *
 * No transaction is opened here. The caller owns the boundary — the answers must land with the
 * tickets or not at all.
 */
export async function persistAnswers(
  tx: RegistrationTx,
  rows: readonly AnswerRow[]
): Promise<{ written: number }> {
  for (const row of rows) {
    const payload = {
      value: row.value,
      ...(row.valueJson === null || row.valueJson === undefined
        ? {}
        : { valueJson: row.valueJson as Prisma.InputJsonValue }),
    };

    if (row.ticketId) {
      await tx.registrationAnswer.upsert({
        where: { fieldId_ticketId: { fieldId: row.fieldId, ticketId: row.ticketId } },
        create: { fieldId: row.fieldId, ticketId: row.ticketId, ...payload },
        update: payload,
      });
      continue;
    }

    if (row.orderId) {
      await tx.registrationAnswer.upsert({
        where: { fieldId_orderId: { fieldId: row.fieldId, orderId: row.orderId } },
        create: { fieldId: row.fieldId, orderId: row.orderId, ...payload },
        update: payload,
      });
      continue;
    }

    throw new FormEngineError(
      `persistAnswers: answer for field ${row.fieldId} has neither an orderId nor a ticketId`
    );
  }

  return { written: rows.length };
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering — exports and the order detail view
// ─────────────────────────────────────────────────────────────────────────────

export type RenderedAnswer = {
  fieldId: string;
  label: string;
  type: FieldType;
  scope: FieldScope;
  sortOrder: number;
  value: AnswerValue | undefined;
  /** CSV/display ready. `""` when the field was left blank. */
  display: string;
  /** The field was already archived when the snapshot was taken. */
  archived: boolean;
  /**
   * An answer with no matching field in the snapshot. Should not happen; rendered anyway and
   * flagged, because an export that silently drops a column is the failure mode this module is
   * built to prevent.
   */
  orphan: boolean;
};

export function formatAnswer(value: AnswerValue | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.join("; ");
  if (typeof value === "string") return value;
  return value.url;
}

/**
 * Render an order's stored answers **through its snapshot**.
 *
 * One entry per field in the snapshot, in the order the buyer saw them, whether or not it was
 * answered — a stable column set is what makes a CSV diffable. Any stored answer whose field is
 * absent from the snapshot is appended and flagged `orphan` rather than dropped.
 *
 * This is the gate: archive a field mid-sale, run this against a prior order, and the answers
 * still resolve, with the label the attendee actually read.
 */
export function renderAnswers(
  snapshot: FormSnapshot,
  answers: readonly StoredAnswer[],
  opts: { scope?: FieldScope } = {}
): RenderedAnswer[] {
  const byField = new Map(answers.map((a) => [a.fieldId, a]));
  const fields = opts.scope
    ? snapshot.fields.filter((f) => f.scope === opts.scope)
    : snapshot.fields;

  const rendered: RenderedAnswer[] = sortFields(fields).map((field) => {
    const stored = byField.get(field.id);
    const value = stored ? decodeAnswer(field.type, stored) : undefined;
    return {
      fieldId: field.id,
      label: field.label,
      type: field.type,
      scope: field.scope,
      sortOrder: field.sortOrder,
      value,
      display: formatAnswer(value),
      archived: field.archivedAt !== null,
      orphan: false,
    };
  });

  const known = new Set(snapshot.fields.map((f) => f.id));
  for (const stored of answers) {
    if (known.has(stored.fieldId)) continue;
    const value = decodeAnswer("TEXT", stored);
    rendered.push({
      fieldId: stored.fieldId,
      label: `Unknown field (${stored.fieldId})`,
      type: "TEXT",
      scope: opts.scope ?? "PER_ORDER",
      sortOrder: Number.MAX_SAFE_INTEGER,
      value,
      display: formatAnswer(value),
      archived: false,
      orphan: true,
    });
  }

  return rendered;
}

/** Stable CSV header for a snapshot. Duplicate labels are disambiguated by field id. */
export function csvColumns(
  snapshot: FormSnapshot,
  opts: { scope?: FieldScope } = {}
): { fieldId: string; header: string }[] {
  const fields = opts.scope
    ? snapshot.fields.filter((f) => f.scope === opts.scope)
    : snapshot.fields;
  const counts = new Map<string, number>();
  for (const f of fields) counts.set(f.label, (counts.get(f.label) ?? 0) + 1);

  return sortFields(fields).map((f) => ({
    fieldId: f.id,
    header: (counts.get(f.label) ?? 0) > 1 ? `${f.label} (${f.id.slice(-6)})` : f.label,
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin request schemas — the builder UI and /api/events/[id]/fields share these
// ─────────────────────────────────────────────────────────────────────────────

export const fieldTypeSchema = z.enum(FIELD_TYPES);
export const fieldScopeSchema = z.enum(FIELD_SCOPES);

const optionsSchema = z
  .array(z.string().trim().min(1, "An option cannot be blank").max(MAX_OPTION_LENGTH))
  .max(MAX_OPTIONS_PER_FIELD, `At most ${MAX_OPTIONS_PER_FIELD} options`)
  .refine((o) => new Set(o).size === o.length, "Options must be unique");

export const FIELD_SEMANTICS = [
  "DATE_OF_BIRTH",
  "TSHIRT_SIZE",
  "GENDER",
  "BLOOD_GROUP",
  "EMERGENCY_CONTACT_NAME",
  "EMERGENCY_CONTACT_PHONE",
] as const satisfies readonly FieldSemantic[];

/**
 * What a field *means*, as distinct from what shape its answer takes.
 *
 * Absent on create means "no semantic". On update, `null` clears one — which matters, because
 * `RegistrationField_one_live_semantic_per_event` means an organizer who mislabels a field as
 * the date of birth has to be able to take it back before they can label the right one.
 *
 * **This never reaches `FormFieldDef`.** The definition the form engine and the checkout
 * renderer share describes how to render and validate an answer, and a semantic changes
 * neither. Adding it there would invite a validator to branch on it, which is how a second type
 * system starts.
 */
const fieldSemanticSchema = z.enum(FIELD_SEMANTICS);

/**
 * Per-option caps: `{"S": 100, "M": 250}`. An option absent from the map is uncapped.
 *
 * Keys are not checked against the field's own `options` here, because a partial update may send
 * one without the other. The route reconciles them — an entry for an option that no longer
 * exists is dropped rather than refused, since the alternative is a save that fails for a reason
 * about a row the organizer just deleted.
 */
const optionLimitsSchema = z
  .record(
    z.string().trim().min(1).max(MAX_OPTION_LENGTH),
    z.number().int("A limit must be a whole number").min(0).max(1_000_000)
  )
  .optional()
  .nullable();

const fieldBase = {
  label: z.string().trim().min(1, "Label is required").max(MAX_LABEL_LENGTH),
  semantic: fieldSemanticSchema.optional().nullable(),
  optionLimits: optionLimitsSchema,
  helpText: z.string().trim().max(MAX_HELP_TEXT_LENGTH).optional().nullable(),
  type: fieldTypeSchema,
  scope: fieldScopeSchema.optional(),
  required: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(999).optional(),
  options: optionsSchema.optional(),
  maxLength: z.number().int().min(1).max(20_000).optional().nullable(),
  /** Empty means every tier. Ids are checked against the event's own tiers by the handler. */
  ticketTypeIds: z.array(z.string().min(1)).max(50).optional(),
};

/**
 * `SELECT`/`MULTISELECT` need at least one option — a choice field with none can never be
 * satisfied, and a *required* one would deadlock checkout with an error nobody can act on.
 * Options on any other type are refused rather than ignored, so a mistake in the builder is
 * visible immediately rather than after the first sale.
 */
function optionsMatchType(
  v: { type?: FieldType; options?: string[] },
  ctx: z.RefinementCtx
): void {
  if (v.type === undefined) return;
  if (isChoiceField(v.type)) {
    if (v.options !== undefined && v.options.length === 0) {
      ctx.addIssue({ code: "custom", path: ["options"], message: "Add at least one option" });
    }
    return;
  }
  if (v.options !== undefined && v.options.length > 0) {
    ctx.addIssue({
      code: "custom",
      path: ["options"],
      message: `Options only apply to ${CHOICE_FIELD_TYPES.join(" and ")} fields`,
    });
  }
}

export const fieldCreateSchema = z
  .object(fieldBase)
  .superRefine((v, ctx) => {
    optionsMatchType(v, ctx);
    if (isChoiceField(v.type) && (v.options === undefined || v.options.length === 0)) {
      ctx.addIssue({ code: "custom", path: ["options"], message: "Add at least one option" });
    }
  });

export type FieldCreateInput = z.infer<typeof fieldCreateSchema>;

/** `archived` is how a field is removed. There is no delete — see `describeFieldEditConflict`. */
export const fieldUpdateSchema = z
  .object({
    ...fieldBase,
    id: z.string().min(1, "Field id is required"),
    label: fieldBase.label.optional(),
    type: fieldTypeSchema.optional(),
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 1, "Nothing to update")
  .superRefine(optionsMatchType);

export type FieldUpdateInput = z.infer<typeof fieldUpdateSchema>;

/** Field ids in their new display order. `sortOrder` becomes the array index. */
export const fieldReorderSchema = z.object({
  reorder: z.array(z.string().min(1)).min(1, "Nothing to reorder").max(200),
});

export type FieldReorderInput = z.infer<typeof fieldReorderSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Edit guards
// ─────────────────────────────────────────────────────────────────────────────

export type FieldEditConflict = {
  code: "TYPE_LOCKED" | "SCOPE_LOCKED" | "OPTION_IN_USE";
  message: string;
};

/**
 * The three edits that are refused once a field has answers, and why.
 *
 * 1. **`type`** — the answer columns are typed by the field. A `MULTISELECT`'s `valueJson`
 *    becomes unreadable under `SELECT`; a `TEXT` "3" starts claiming to be a `NUMBER`; a `FILE`
 *    URL starts rendering as prose. Nothing about the *stored* rows changes, so the corruption
 *    is silent and only shows up in an export. Archive the field and add a new one instead —
 *    which is exactly what the archive rule exists to make cheap.
 *
 * 2. **`scope`** — a `PER_ORDER` answer hangs off the `Order`, a `PER_TICKET` answer off a
 *    `Ticket`. Flipping the scope does not move the rows; it strands them on the wrong parent,
 *    where the render path for the new scope will never look.
 *
 * 3. **removing a `SELECT`/`MULTISELECT` option that answers reference** — exports are safe
 *    regardless, because they render from the snapshot. The live surfaces are not: the attendee
 *    table filters and the "how many mediums?" counts are built from the current option list,
 *    and an answer outside it silently drops out of every total. Adding options is always fine;
 *    so is removing one nobody picked.
 *
 * Pure, so the rule is testable without a database and lives next to the engine it protects
 * rather than inside a route handler.
 */
export function describeFieldEditConflict(args: {
  current: Pick<FormFieldDef, "type" | "scope" | "options">;
  next: { type?: FieldType; scope?: FieldScope; options?: string[] };
  answerCount: number;
  /** Distinct option values referenced by existing answers for this field. */
  usedOptionValues: readonly string[];
}): FieldEditConflict | null {
  const { current, next, answerCount, usedOptionValues } = args;

  if (answerCount === 0) return null;

  if (next.type !== undefined && next.type !== current.type) {
    return {
      code: "TYPE_LOCKED",
      message: `This field already has ${answerCount} ${answerCount === 1 ? "answer" : "answers"}, so its type cannot change. Archive it and add a new field instead.`,
    };
  }

  if (next.scope !== undefined && next.scope !== current.scope) {
    return {
      code: "SCOPE_LOCKED",
      message: `This field already has ${answerCount} ${answerCount === 1 ? "answer" : "answers"}, so it cannot move between per-order and per-ticket. Archive it and add a new field instead.`,
    };
  }

  if (next.options !== undefined && isChoiceField(current.type)) {
    const kept = new Set(next.options);
    const removed = [...new Set(usedOptionValues)].filter((v) => !kept.has(v));
    if (removed.length > 0) {
      return {
        code: "OPTION_IN_USE",
        message: `Cannot remove ${removed.map((r) => `"${r}"`).join(", ")} — attendees have already chosen ${removed.length === 1 ? "it" : "them"}. Rename the field or archive it instead.`,
      };
    }
  }

  return null;
}

/** Every option value existing answers reference, for `describeFieldEditConflict`. */
export function usedOptionValues(
  type: FieldType,
  answers: readonly StoredAnswer[]
): string[] {
  const seen = new Set<string>();
  for (const answer of answers) {
    const value = decodeAnswer(type, answer);
    if (typeof value === "string") seen.add(value);
    else if (Array.isArray(value)) for (const v of value) seen.add(v);
  }
  return [...seen];
}
