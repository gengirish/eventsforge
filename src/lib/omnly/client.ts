import "server-only";
import { z } from "zod";
import { getOmnlyConfig, omnlyWidSchema, type OmnlyConfig } from "./config";
import { splitE164 } from "./phone";
import { redactText, redactValue, secretVariants } from "./redact";

/**
 * HTTP client for Omnly's WhatsApp send API. Pure: it sends what it is given and reports what
 * happened. It reads no database, writes no `NotificationLog` row and checks no consent — those are
 * the outbox's job (Phase 3), which is the only intended caller besides the admin scripts.
 *
 * **It does not check `WHATSAPP_NOTIFICATIONS_ENABLED`.** The switch gates *notifications* at
 * enqueue, where a skipped row is recorded as SKIPPED_DISABLED. `scripts/omnly-send-test.ts` checks
 * it separately before calling in here.
 *
 * Rules this file keeps, each with a test in `tests/unit/omnly-client.test.ts`:
 *
 *   - **POST JSON only.** Omnly's GET endpoint takes the authkey in the query string, where every
 *     proxy and log line on the way records it. The key goes in `Authorization` and nowhere else.
 *   - **Never throws.** Every outcome is a typed result, like `whatsapp-hub.ts`: the caller sits on a
 *     path where an exception is the expensive failure.
 *   - **Nothing leaves unredacted.** Response bodies and error strings go through `redact.ts`, by
 *     value and by field name, because the API's response schema is undocumented.
 *   - **Retry only what is safe to repeat:** a connection that failed, 429 and 5xx, at most
 *     `OMNLY_MAX_ATTEMPTS` attempts in all, with exponential backoff and full jitter. Never a 4xx.
 *     **A timeout is not retried**: the request may already have been accepted, and Omnly takes no
 *     idempotency key, so repeating it can send the same message twice. It is reported as
 *     `TIMEOUT`, not retryable, for the outbox to record as "outcome unknown".
 *   - **Redirects are not followed.** The Authorization header must not be replayed to another host.
 */

export const OMNLY_SEND_PATH = "/restapi/requestjson.php";
/** Omnly's documented maximum recipients per bulk call. */
export const OMNLY_BULK_LIMIT = 200;
export const OMNLY_TIMEOUT_MS = 10_000;
/** Attempts in total, the first included. */
export const OMNLY_MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 4_000;
/** A `Retry-After` longer than this is not waited out in-process; the outbox retries later. */
const RETRY_AFTER_CAP_MS = 10_000;
/** Bodies larger than this are truncated before parsing or storing. */
const MAX_BODY_CHARS = 16_384;

// ── Input validation ─────────────────────────────────────────────────────────────────────────────

/**
 * One template variable. Meta refuses a parameter that is empty, contains a newline or tab, or has
 * more than four consecutive spaces — and refuses it after the call, as an error that names
 * neither which variable nor why. Checking here turns that into a message somebody can act on.
 */
export const templateVariableSchema = z
  .string()
  .max(1024, "must be at most 1024 characters")
  .refine((v) => v.trim().length > 0, "must not be empty")
  .refine((v) => !/[\r\n\t]/.test(v), "must not contain a newline or tab")
  .refine((v) => !/ {5,}/.test(v), "must not contain more than 4 consecutive spaces");

/** `{ "1": …, "2": … }` — keys numbered from 1 with no gaps, as the template's `{{n}}` are. */
const bodyValuesSchema = z.record(z.string(), templateVariableSchema).superRefine((values, ctx) => {
  const keys = Object.keys(values);
  const numbers = keys.map((k) => (/^[1-9]\d*$/.test(k) ? Number(k) : NaN));
  if (numbers.some(Number.isNaN)) {
    ctx.addIssue({ code: "custom", message: "keys must be 1, 2, 3, … (template variable numbers)" });
    return;
  }
  const sorted = [...numbers].sort((a, b) => a - b);
  if (sorted.some((n, i) => n !== i + 1)) {
    ctx.addIssue({ code: "custom", message: "keys must run from 1 with no gaps" });
  }
});

/** A media header must be a public https URL — Omnly fetches it, and WhatsApp will not take http. */
const headerDataSchema = z.string().refine((raw) => {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}, "must be an https URL");

const headerValuesSchema = z
  .object({
    headerFileName: templateVariableSchema.optional(),
    headerData: headerDataSchema.optional(),
  })
  .strict();

/** The dynamic suffix of a URL button. No whitespace: it is appended to a URL verbatim. */
const buttonParamSchema = z.string().min(1, "must not be empty").max(2000).regex(/^\S+$/, "must not contain whitespace");

const messageTypeSchema = z.enum(["text", "media"]);
export type OmnlyMessageType = z.infer<typeof messageTypeSchema>;

const messageFields = {
  bodyValues: bodyValuesSchema.optional(),
  headerValues: headerValuesSchema.optional(),
  buttonParamValue: buttonParamSchema.optional(),
};

const recipientSchema = z.object({ to: z.string(), ...messageFields }).strict();

const sendTemplateSchema = z
  .object({ wid: omnlyWidSchema, type: messageTypeSchema, ...recipientSchema.shape })
  .strict();

const sendBulkSchema = z
  .object({
    wid: omnlyWidSchema,
    type: messageTypeSchema,
    recipients: z.array(recipientSchema).min(1, "needs at least one recipient"),
  })
  .strict();

export type OmnlyRecipient = z.input<typeof recipientSchema>;
export type SendTemplateInput = z.input<typeof sendTemplateSchema>;
export type SendBulkInput = z.input<typeof sendBulkSchema>;

/** Media needs a header to send; text must not carry one. Checked per recipient. */
function headerRuleError(type: OmnlyMessageType, r: z.output<typeof recipientSchema>): string | null {
  if (type === "media" && !r.headerValues?.headerData) {
    return "a media template needs headerValues.headerData";
  }
  if (type === "text" && r.headerValues) return "a text template takes no headerValues";
  return null;
}

// ── Results ──────────────────────────────────────────────────────────────────────────────────────

export type OmnlyFailureReason =
  | "NOT_CONFIGURED"
  | "INVALID_INPUT"
  | "INVALID_PHONE"
  | "UNSUPPORTED_COUNTRY"
  | "TIMEOUT"
  | "NETWORK"
  | "RATE_LIMITED"
  | "SERVER_ERROR"
  | "REDIRECT"
  | "REJECTED"
  | "PROVIDER_ERROR";

/** What came back, redacted. `status` is null when no response arrived at all. */
export type OmnlyRaw = { status: number | null; body: unknown };

export type OmnlySendResult =
  | { ok: true; providerLogId?: string; raw: OmnlyRaw; attempts: number }
  | {
      ok: false;
      reason: OmnlyFailureReason;
      /** Whether a later attempt, from the outbox, could reasonably succeed without anyone acting. */
      retryable: boolean;
      error: string;
      raw: OmnlyRaw | null;
      attempts: number;
    };

export type OmnlyBulkChunk = {
  /** The E.164 numbers in this call, in the order they were sent. */
  recipients: string[];
  result: OmnlySendResult;
};

export type OmnlyBulkResult = {
  /** True only if every chunk was accepted and no recipient was refused before sending. */
  ok: boolean;
  chunks: OmnlyBulkChunk[];
  /** Recipients refused before any call — a bad number never holds up the rest of the batch. */
  rejected: { to: string; reason: OmnlyFailureReason; error: string }[];
};

// ── Dependencies ─────────────────────────────────────────────────────────────────────────────────

export type OmnlyDeps = {
  /** `undefined` reads the environment; `null` means "not configured". */
  config?: OmnlyConfig | null;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  timeoutMs?: number;
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function omnlyAuthorizationHeader(config: OmnlyConfig): string {
  const credential =
    config.authMode === "base64" ? Buffer.from(config.authKey, "utf8").toString("base64") : config.authKey;
  return `Basic ${credential}`;
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
    .join("; ");
}

function invalid(error: string): OmnlySendResult {
  return { ok: false, reason: "INVALID_INPUT", retryable: false, error, raw: null, attempts: 0 };
}

const NOT_CONFIGURED: OmnlySendResult = {
  ok: false,
  reason: "NOT_CONFIGURED",
  retryable: false,
  error: "Omnly is not configured (OMNLY_AUTHKEY)",
  raw: null,
  attempts: 0,
};

// ── Response interpretation ──────────────────────────────────────────────────────────────────────

/**
 * `"Log ID"`, `log_id`, `LogId` and `logid` are one field. Omnly's own webhook uses "Log ID".
 * Exported because the webhook receiver (`./webhook.ts`) reads the same undocumented shapes; one
 * normaliser means a send response and a receipt can never disagree about what a key is called.
 */
export function normalizeOmnlyKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** A plain object with every key passed through `normalizeOmnlyKey()`, or `null`. */
export function normalizeOmnlyObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[normalizeOmnlyKey(k)] = v;
  return out;
}

const LOG_ID_KEYS = ["logid", "messageid", "msgid", "requestid", "id"];
const NESTED_KEYS = ["data", "response", "result"];
const ERROR_WORDS = new Set(["error", "failed", "failure", "fail", "false", "invalid", "rejected"]);

function scalarId(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim() && v.length <= 128) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return undefined;
}

function findLogId(obj: Record<string, unknown>, depth = 0): string | undefined {
  for (const k of LOG_ID_KEYS) {
    const id = scalarId(obj[k]);
    if (id) return id;
  }
  if (depth > 1) return undefined;
  for (const k of NESTED_KEYS) {
    const nested = obj[k];
    const candidate = Array.isArray(nested) ? nested[0] : nested;
    const inner = normalizeOmnlyObject(candidate);
    if (inner) {
      const id = findLogId(inner, depth + 1);
      if (id) return id;
    }
  }
  return undefined;
}

function messageOf(obj: Record<string, unknown>): string | undefined {
  for (const k of ["message", "msg", "error", "errors", "description", "reason", "detail"]) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (v && typeof v === "object") return JSON.stringify(v);
  }
  return undefined;
}

/**
 * Decide whether a 2xx body is really a success, and pull out a provider id if there is one.
 *
 * **Tolerant by design, because nothing here is documented.** A body is an error if it says so in
 * any of the ways such panels commonly do — `status`/`type` of "error"/"failed", `success: false`,
 * a non-empty `error` — or, as plain text, contains an unmistakable failure word. Anything else on
 * a 2xx is a success. What was actually observed belongs in the Phase 2 report and the runbook once
 * a real send has been made.
 */
export function interpretOmnlyBody(body: unknown): { error?: string; providerLogId?: string } {
  if (typeof body === "string") {
    const text = body.trim();
    const id = /\b(?:log\s*id|logid|msg\s*id|msgid|message\s*id|request\s*id)\s*[:=#]?\s*([A-Za-z0-9_-]{3,128})/i.exec(text)?.[1];
    if (/\b(error|invalid|fail(?:ed|ure)?|unauthori[sz]ed|insufficient|denied)\b/i.test(text)) {
      return { error: text || "error", providerLogId: id };
    }
    return { providerLogId: id };
  }

  const obj = normalizeOmnlyObject(Array.isArray(body) ? body[0] : body);
  if (!obj) return {};

  const word = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : v === false ? "false" : "");
  const errorField = obj.error ?? obj.errors;
  const isError =
    ERROR_WORDS.has(word(obj.status)) ||
    ERROR_WORDS.has(word(obj.type)) ||
    obj.success === false ||
    word(obj.success) === "false" ||
    errorField === true ||
    (typeof errorField === "string" && errorField.trim() !== "") ||
    (Array.isArray(errorField) && errorField.length > 0) ||
    (!!errorField && typeof errorField === "object" && !Array.isArray(errorField) && Object.keys(errorField).length > 0);

  const providerLogId = findLogId(obj);
  if (isError) return { error: messageOf(obj) ?? "the provider reported an error", providerLogId };
  return { providerLogId };
}

function parseBody(text: string): unknown {
  const trimmed = text.slice(0, MAX_BODY_CHARS);
  if (!trimmed.trim()) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function truncate(s: string, n = 300): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// ── Transport ────────────────────────────────────────────────────────────────────────────────────

function backoffMs(attempt: number, random: () => number, retryAfter: string | null): number {
  const exp = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_CAP_MS);
  const jittered = Math.round(random() * exp); // full jitter
  const seconds = retryAfter !== null ? Number(retryAfter) : NaN;
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.max(jittered, Math.min(seconds * 1000, RETRY_AFTER_CAP_MS));
  }
  return jittered;
}

async function postJson(payload: unknown, deps: OmnlyDeps): Promise<OmnlySendResult> {
  const config = deps.config === undefined ? getOmnlyConfig() : deps.config;
  if (!config) return NOT_CONFIGURED;

  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const timeoutMs = deps.timeoutMs ?? OMNLY_TIMEOUT_MS;
  const secrets = secretVariants(config.authKey);
  const clean = (s: string) => truncate(redactText(s, secrets));
  const url = `${config.baseUrl}${OMNLY_SEND_PATH}`;
  const body = JSON.stringify(payload);

  let last: OmnlySendResult | null = null;

  for (let attempt = 1; attempt <= OMNLY_MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await doFetch(url, {
        method: "POST",
        headers: {
          Authorization: omnlyAuthorizationHeader(config),
          "Content-Type": "application/json",
          Accept: "application/json, text/plain;q=0.9",
        },
        body,
        signal: controller.signal,
        redirect: "manual",
        cache: "no-store",
      });
    } catch (err) {
      clearTimeout(timer);
      if (controller.signal.aborted) {
        return {
          ok: false,
          reason: "TIMEOUT",
          retryable: false,
          error: `no response within ${timeoutMs} ms — the message may or may not have been sent`,
          raw: null,
          attempts: attempt,
        };
      }
      last = {
        ok: false,
        reason: "NETWORK",
        retryable: true,
        error: clean(`network error: ${err instanceof Error ? err.message : String(err)}`),
        raw: null,
        attempts: attempt,
      };
      if (attempt < OMNLY_MAX_ATTEMPTS) await sleep(backoffMs(attempt, random, null));
      continue;
    }

    let text = "";
    try {
      text = await res.text();
    } catch {
      text = "";
    } finally {
      clearTimeout(timer);
    }
    const raw: OmnlyRaw = { status: res.status, body: redactValue(parseBody(text), secrets) };

    if (res.status >= 200 && res.status < 300) {
      const verdict = interpretOmnlyBody(raw.body);
      if (verdict.error) {
        return {
          ok: false,
          reason: "PROVIDER_ERROR",
          retryable: false,
          error: clean(verdict.error),
          raw,
          attempts: attempt,
        };
      }
      return { ok: true, providerLogId: verdict.providerLogId, raw, attempts: attempt };
    }

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        reason: "REDIRECT",
        retryable: false,
        error: `unexpected HTTP ${res.status} redirect — not followed, so the Authorization header stays with Omnly`,
        raw,
        attempts: attempt,
      };
    }

    const detail = interpretOmnlyBody(raw.body).error;
    const describe = (label: string) => clean(`${label} (HTTP ${res.status})${detail ? `: ${detail}` : ""}`);

    if (res.status === 429 || res.status >= 500) {
      last = {
        ok: false,
        reason: res.status === 429 ? "RATE_LIMITED" : "SERVER_ERROR",
        retryable: true,
        error: describe(res.status === 429 ? "rate limited" : "provider server error"),
        raw,
        attempts: attempt,
      };
      if (attempt < OMNLY_MAX_ATTEMPTS) {
        await sleep(backoffMs(attempt, random, res.headers.get("retry-after")));
      }
      continue;
    }

    return { ok: false, reason: "REJECTED", retryable: false, error: describe("rejected"), raw, attempts: attempt };
  }

  // Only the retryable branches `continue`, so `last` is always set here.
  return (
    last ?? { ok: false, reason: "NETWORK", retryable: true, error: "no attempt completed", raw: null, attempts: 0 }
  );
}

// ── Public API ───────────────────────────────────────────────────────────────────────────────────

function messagePart(r: z.output<typeof recipientSchema>) {
  return {
    ...(r.bodyValues ? { bodyValues: r.bodyValues } : {}),
    ...(r.headerValues ? { headerValues: r.headerValues } : {}),
    ...(r.buttonParamValue ? { button_param_value: r.buttonParamValue } : {}),
  };
}

/** Send one approved template to one number. */
export async function sendTemplate(input: SendTemplateInput, deps: OmnlyDeps = {}): Promise<OmnlySendResult> {
  const parsed = sendTemplateSchema.safeParse(input);
  if (!parsed.success) return invalid(zodMessage(parsed.error));
  const msg = parsed.data;

  const headerError = headerRuleError(msg.type, msg);
  if (headerError) return invalid(headerError);

  const phone = splitE164(msg.to);
  if (!phone.ok) {
    return { ok: false, reason: phone.reason, retryable: false, error: phone.error, raw: null, attempts: 0 };
  }

  return postJson(
    {
      country_code: phone.countryCode,
      mobile: phone.mobile,
      wid: msg.wid,
      type: msg.type,
      ...messagePart(msg),
    },
    deps
  );
}

/**
 * Send one template to many numbers through Omnly's bulk format (`version: "2.0"`).
 *
 * The bulk body carries a single top-level `country_code`, so recipients are grouped by country
 * before chunking at `OMNLY_BULK_LIMIT`. Chunks are sent one after another, not in parallel, so a
 * rate limit hit on the first is not multiplied across the rest.
 *
 * **Per-recipient outcomes are not known.** Omnly documents no per-recipient result for a bulk call,
 * so every number in a chunk shares that chunk's result, including any Log ID. Whether a delivery
 * receipt can be matched back to one recipient of a bulk send is an open question for Phase 3.
 */
export async function sendBulk(input: SendBulkInput, deps: OmnlyDeps = {}): Promise<OmnlyBulkResult> {
  const parsed = sendBulkSchema.safeParse(input);
  if (!parsed.success) {
    const error = zodMessage(parsed.error);
    return { ok: false, chunks: [], rejected: [{ to: "*", reason: "INVALID_INPUT", error }] };
  }
  const { wid, type, recipients } = parsed.data;

  const rejected: OmnlyBulkResult["rejected"] = [];
  const byCountry = new Map<string, { to: string; entry: Record<string, unknown> }[]>();

  for (const r of recipients) {
    const headerError = headerRuleError(type, r);
    if (headerError) {
      rejected.push({ to: r.to, reason: "INVALID_INPUT", error: headerError });
      continue;
    }
    const phone = splitE164(r.to);
    if (!phone.ok) {
      rejected.push({ to: r.to, reason: phone.reason, error: phone.error });
      continue;
    }
    const group = byCountry.get(phone.countryCode) ?? [];
    group.push({ to: r.to, entry: { mobile: phone.mobile, ...messagePart(r) } });
    byCountry.set(phone.countryCode, group);
  }

  const chunks: OmnlyBulkChunk[] = [];
  for (const [countryCode, group] of byCountry) {
    for (let i = 0; i < group.length; i += OMNLY_BULK_LIMIT) {
      const slice = group.slice(i, i + OMNLY_BULK_LIMIT);
      const result = await postJson(
        { version: "2.0", country_code: countryCode, wid, type, data: slice.map((s) => s.entry) },
        deps
      );
      chunks.push({ recipients: slice.map((s) => s.to), result });
    }
  }

  return { ok: rejected.length === 0 && chunks.every((c) => c.result.ok), chunks, rejected };
}
