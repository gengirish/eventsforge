import "server-only";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { normalizeOmnlyObject } from "./client";
import { splitE164 } from "./phone";

/**
 * What arrives from Omnly's two webhooks, parsed without touching the database.
 *
 *   status   — "Configure Webhook" (channel WhatsApp): `Mobile`, `Status`, `Log ID`, `Time`.
 *   inbound  — "WhatsApp Conversation": a buyer's reply. **No schema is documented at all.**
 *
 * Omnly does not sign its callbacks, so the only authentication is a long random token in the
 * query string (`OMNLY_WEBHOOK_TOKEN`), compared here in constant time.
 *
 * Tolerant on shape, strict on meaning. Key names are normalised (`"Log ID"`, `log_id` and `LogId`
 * are one field — the same `normalizeOmnlyKey()` the send client uses), but a status word is only
 * acted on when it is one this file recognises, and an inbound message only opts somebody out when
 * the whole message is the keyword. A shape nobody anticipated is stored and reported, never
 * guessed at.
 */

/** Bigger than any receipt or reply could plausibly be; refuses a body meant to fill the table. */
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

/** A batched body (a JSON array) is processed up to this many records; the rest are reported. */
export const MAX_WEBHOOK_RECORDS = 100;

/** The query parameter carrying the shared secret. Never stored, never logged. */
export const WEBHOOK_TOKEN_PARAM = "token";

// ── Authentication ───────────────────────────────────────────────────────────────────────────────

/**
 * Constant-time and length-safe: `timingSafeEqual` throws on a length mismatch, so lengths are
 * compared first. That leaks the token's length, which is not the secret. `expected === null` (no
 * token configured) matches nothing — the caller answers 503 before it gets here, but a missing
 * secret must not be one refactor away from "open".
 */
export function webhookTokenMatches(presented: string | null | undefined, expected: string | null): boolean {
  if (!expected || typeof presented !== "string" || presented.length === 0) return false;
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ── Reading the body ─────────────────────────────────────────────────────────────────────────────

export type WebhookBody =
  | { kind: "records"; records: Record<string, unknown>[]; dropped: number }
  /** `raw` is what arrived (truncated), for the audit row — the reason a sample can be shown later. */
  | { kind: "malformed"; error: string; raw: unknown };

/**
 * Turn a request into a list of records with normalised keys.
 *
 * - **GET** — the query string, minus the token. The panel can be set to GET.
 * - **POST, form-encoded** — the form fields.
 * - **POST, anything else** — JSON: one object, or an array of objects (a batch).
 *
 * The token is removed from GET fields here, before anything else can see them; `redact.ts`
 * would also catch a key called `token`, but the first line of defence is not keeping it.
 */
export function readWebhookBody(input: {
  method: string;
  contentType: string | null;
  text: string;
  query: URLSearchParams;
}): WebhookBody {
  if (input.method === "GET") {
    const fields: Record<string, string> = {};
    for (const [k, v] of input.query) if (k !== WEBHOOK_TOKEN_PARAM) fields[k] = v;
    if (Object.keys(fields).length === 0) return { kind: "malformed", error: "GET with no fields", raw: {} };
    return { kind: "records", records: [normalizeOmnlyObject(fields)!], dropped: 0 };
  }

  const text = input.text.slice(0, MAX_WEBHOOK_BODY_BYTES);
  if (!text.trim()) return { kind: "malformed", error: "empty body", raw: "" };

  if ((input.contentType ?? "").toLowerCase().includes("application/x-www-form-urlencoded")) {
    const fields: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(text)) if (k !== WEBHOOK_TOKEN_PARAM) fields[k] = v;
    if (Object.keys(fields).length === 0) return { kind: "malformed", error: "form body with no fields", raw: text };
    return { kind: "records", records: [normalizeOmnlyObject(fields)!], dropped: 0 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "malformed", error: "body is not JSON", raw: text.slice(0, 4000) };
  }

  const list = Array.isArray(parsed) ? parsed : [parsed];
  const records = list
    .slice(0, MAX_WEBHOOK_RECORDS)
    .map((item) => normalizeOmnlyObject(item))
    .filter((r): r is Record<string, unknown> => r !== null);
  if (records.length === 0) return { kind: "malformed", error: "JSON body holds no object", raw: parsed };
  return { kind: "records", records, dropped: Math.max(0, list.length - MAX_WEBHOOK_RECORDS) };
}

// ── Delivery receipts ────────────────────────────────────────────────────────────────────────────

export type ReceiptStatus = "SENT" | "DELIVERED" | "READ" | "FAILED";

/**
 * Every word maps to one of four statuses, or to `null` — recorded, never applied. The lists are
 * the words such panels commonly use; what Omnly really sends is an open question until the first
 * real receipt, and an unrecognised word shows up as `UNRECOGNISED_STATUS` rather than as a guess.
 */
const STATUS_WORDS: Record<ReceiptStatus, readonly string[]> = {
  SENT: ["sent", "submitted", "accepted"],
  DELIVERED: ["delivered", "delivrd"],
  READ: ["read", "seen", "viewed"],
  FAILED: ["failed", "failure", "undelivered", "undeliverable", "rejected", "error", "expired"],
};

const STATUS_BY_WORD = new Map<string, ReceiptStatus>(
  (Object.entries(STATUS_WORDS) as [ReceiptStatus, readonly string[]][]).flatMap(([status, words]) =>
    words.map((w) => [w, status] as const)
  )
);

export function normalizeReceiptStatus(word: string | null | undefined): ReceiptStatus | null {
  if (typeof word !== "string") return null;
  return STATUS_BY_WORD.get(word.toLowerCase().replace(/[^a-z]/g, "")) ?? null;
}

/** A scalar the panel may send as a string or a number, as a trimmed string. */
const scalar = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim());

const statusRecordSchema = z.object({
  logid: scalar.pipe(z.string().min(1, "Log ID is empty").max(128, "Log ID is too long")),
  status: scalar.pipe(z.string().min(1, "Status is empty").max(64, "Status is too long")),
  mobile: scalar.pipe(z.string().max(32)).optional(),
  time: scalar.pipe(z.string().max(64)).optional(),
});

export type StatusReceipt = {
  logId: string;
  /** The word as sent, for the audit row. */
  providerStatus: string;
  /** `null` when the word is not one this file knows. */
  status: ReceiptStatus | null;
  /** E.164 when it reads as an Indian mobile, else `null` — the raw value stays in the payload. */
  phone: string | null;
  /** Omnly's `Time`, verbatim. Not used for our timestamps: its format and zone are undocumented. */
  providerTime: string | null;
};

/**
 * One receipt. The Log ID may also arrive as `messageid` / `msgid`, the two aliases the send
 * client already accepts on the way out — a receipt must be matchable by whatever id the send got.
 */
export function parseStatusReceipt(
  record: Record<string, unknown>
): { ok: true; receipt: StatusReceipt } | { ok: false; error: string } {
  const candidate = {
    ...record,
    logid: record.logid ?? record.messageid ?? record.msgid,
  };
  const parsed = statusRecordSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") };
  }
  const { logid, status, mobile, time } = parsed.data;
  return {
    ok: true,
    receipt: {
      logId: logid,
      providerStatus: status,
      status: normalizeReceiptStatus(status),
      phone: mobile ? normalizeInboundPhone(mobile) : null,
      providerTime: time || null,
    },
  };
}

// ── Inbound replies ──────────────────────────────────────────────────────────────────────────────

/**
 * A number as a provider might send it — `+919876543210`, `919876543210` or `9876543210` — as
 * E.164, or `null`. **India only**, matching `splitE164()`: Omnly sends with `country_code: "91"`,
 * so a bare 10-digit mobile can only be an Indian one here. Anything else is refused rather than
 * read as somebody — an opt-out applied to the wrong number silences a stranger.
 */
export function normalizeInboundPhone(raw: unknown): string | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const digits = String(raw).trim().replace(/[\s()-]/g, "");
  let candidate: string | null = null;
  if (/^\+91\d{10}$/.test(digits)) candidate = digits;
  else if (/^91\d{10}$/.test(digits)) candidate = `+${digits}`;
  else if (/^0?\d{10}$/.test(digits)) candidate = `+91${digits.slice(-10)}`;
  if (!candidate) return null;
  return splitE164(candidate).ok ? candidate : null;
}

/** Where a reply's sender and text might be, in order. The schema is undocumented (Phase 4b). */
const INBOUND_PHONE_KEYS = ["mobile", "from", "sender", "phone", "waid", "msisdn", "number"] as const;
const INBOUND_TEXT_KEYS = ["message", "text", "body", "msg", "content", "messagebody", "reply"] as const;

function firstScalar(record: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const v = record[key];
    if (typeof v === "string" && v.trim()) return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    // A nested `{ text: { body: "STOP" } }`, which is how Meta's own webhook shapes it.
    const inner = normalizeOmnlyObject(v);
    if (inner) {
      const nested = firstScalar(inner, ["body", "text", "message"]);
      if (nested) return nested;
    }
  }
  return null;
}

export type InboundMessage = {
  /** E.164, or `null` when the sender could not be read as an Indian mobile. */
  phone: string | null;
  /** The sender as received — kept for the audit row when it could not be read. */
  rawPhone: string | null;
  text: string | null;
};

export function parseInboundMessage(record: Record<string, unknown>): InboundMessage {
  const rawPhone = firstScalar(record, INBOUND_PHONE_KEYS);
  const text = firstScalar(record, INBOUND_TEXT_KEYS);
  return { phone: rawPhone ? normalizeInboundPhone(rawPhone) : null, rawPhone, text };
}

export const OPT_OUT_KEYWORDS = ["STOP", "UNSUBSCRIBE", "CANCEL MESSAGES"] as const;
export type OptOutKeyword = (typeof OPT_OUT_KEYWORDS)[number];

/** Whitespace, including the zero-width characters a phone keyboard can slip in. */
const SPACES = /[\s\u200B-\u200D\uFEFF]+/g;
/** Quotes and trailing punctuation around a one-word reply: `"Stop."`, `STOP!`. */
const EDGES = /^["'\u201C\u201D\u2018\u2019]+|[.!"'\u201C\u201D\u2018\u2019]+$/g;

/**
 * The keyword when the **whole message** is one — case, surrounding whitespace and trailing
 * punctuation ignored. Never a substring match: "don't stop sending me updates" and "can I cancel
 * my booking?" are not opt-outs, and reading them as one silently stops somebody's tickets.
 */
export function optOutKeyword(text: string | null | undefined): OptOutKeyword | null {
  if (typeof text !== "string") return null;
  const normalised = text.normalize("NFKC").toUpperCase().replace(SPACES, " ").trim().replace(EDGES, "").trim();
  return (OPT_OUT_KEYWORDS as readonly string[]).includes(normalised) ? (normalised as OptOutKeyword) : null;
}
