import "server-only";
import { z } from "zod";
import type { NotificationType } from "@prisma/client";

/**
 * Configuration for WhatsApp notifications sent through Omnly (panel.omnly.in).
 *
 * Follows the repo's external-client convention (CLAUDE.md, "Conventions"): nothing here throws,
 * at import or at call time. An unset integration reads as `null` / `false`, so the app boots and
 * CI's bare job passes with every variable blank. Zod does the validating; the result is a typed
 * value or a list of issues.
 *
 * **An issue names the variable and the rule, never the value.** These strings are meant for logs
 * and an admin script, and `OMNLY_AUTHKEY` is one of the inputs: echoing "got 'abc…'" back would
 * be the leak this module exists to prevent.
 *
 * `import "server-only"` makes a client-component import of this file a build error, which is the
 * structural half of "the authkey never reaches a client bundle". Nothing here is `NEXT_PUBLIC_`.
 *
 * Four independent readers rather than one schema, on purpose: a malformed template id must not
 * switch off the webhook token check, and a bad reminder offset must not disable sending. Each
 * concern fails closed on its own.
 */

type Env = Readonly<Record<string, string | undefined>>;

/** `""` is unset. `tests/setup-env.ts` and `playwright.config.ts` blank secrets rather than delete them. */
function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function issuesOf(error: z.ZodError, variable: string): string[] {
  return error.issues.map((i) => `${variable}: ${i.message}`);
}

// ── Sending: base URL, authkey, auth mode ────────────────────────────────────────────────────────

export const OMNLY_DEFAULT_BASE_URL = "https://panel.omnly.in";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * https only, so the authkey in the Authorization header never crosses the network in clear.
 * Plain http is allowed for loopback alone, which is where the Phase 6 mock server listens.
 */
const baseUrlSchema = z
  .string()
  .transform((raw, ctx) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      ctx.addIssue({ code: "custom", message: "is not a URL" });
      return z.NEVER;
    }
    const loopback = LOOPBACK_HOSTS.has(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
      ctx.addIssue({ code: "custom", message: "must be https (http is allowed only for localhost)" });
      return z.NEVER;
    }
    if (url.username || url.password || url.search || url.hash) {
      ctx.addIssue({ code: "custom", message: "must not carry credentials, a query or a fragment" });
      return z.NEVER;
    }
    return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  });

const authKeySchema = z
  .string()
  .min(8, "is too short to be an Omnly authkey")
  .max(512, "is too long")
  .regex(/^\S+$/, "must not contain whitespace");

const authModeSchema = z.enum(["raw", "base64"], { message: "must be raw or base64" });

export type OmnlyAuthMode = z.infer<typeof authModeSchema>;

export type OmnlyConfig = {
  readonly baseUrl: string;
  readonly authKey: string;
  /**
   * How `Authorization: Basic <AUTHKEY>` is formed. Omnly's documentation does not say whether
   * the key goes in raw or base64-encoded, so both are supported and `raw` is the default — an
   * open question until a real send answers it.
   */
  readonly authMode: OmnlyAuthMode;
};

export type OmnlyConfigResult =
  | { ok: true; config: OmnlyConfig }
  | { ok: false; reason: "NOT_CONFIGURED" | "INVALID"; issues: string[] };

export function readOmnlyConfig(env: Env = process.env): OmnlyConfigResult {
  const authKeyRaw = present(env.OMNLY_AUTHKEY);
  if (!authKeyRaw) {
    return { ok: false, reason: "NOT_CONFIGURED", issues: ["OMNLY_AUTHKEY: is not set"] };
  }

  const issues: string[] = [];
  const authKey = authKeySchema.safeParse(authKeyRaw);
  if (!authKey.success) issues.push(...issuesOf(authKey.error, "OMNLY_AUTHKEY"));

  const baseUrl = baseUrlSchema.safeParse(present(env.OMNLY_BASE_URL) ?? OMNLY_DEFAULT_BASE_URL);
  if (!baseUrl.success) issues.push(...issuesOf(baseUrl.error, "OMNLY_BASE_URL"));

  const authMode = authModeSchema.safeParse((present(env.OMNLY_AUTH_MODE) ?? "raw").toLowerCase());
  if (!authMode.success) issues.push(...issuesOf(authMode.error, "OMNLY_AUTH_MODE"));

  if (!authKey.success || !baseUrl.success || !authMode.success) {
    return { ok: false, reason: "INVALID", issues };
  }
  return {
    ok: true,
    config: { baseUrl: baseUrl.data, authKey: authKey.data, authMode: authMode.data },
  };
}

export function getOmnlyConfig(env: Env = process.env): OmnlyConfig | null {
  const result = readOmnlyConfig(env);
  return result.ok ? result.config : null;
}

/** The guard every caller checks first — mirrors `isAgentMailConfigured()`. */
export function isOmnlyConfigured(env: Env = process.env): boolean {
  return getOmnlyConfig(env) !== null;
}

// ── Feature flag ─────────────────────────────────────────────────────────────────────────────────

const flagSchema = z.enum(["true", "false", "1", "0"], { message: "must be true or false" });

/**
 * `WHATSAPP_NOTIFICATIONS_ENABLED`. Off unless it says `true` or `1`.
 *
 * **A value that is neither on nor off reads as off**, and is reported. "yes" or "TRUE " typed into
 * a hosting dashboard must not be the thing that starts messaging every opted-in buyer — the
 * cautious reading of an ambiguous switch on a channel that costs money per message is "no".
 */
export function readWhatsAppFlag(env: Env = process.env): { enabled: boolean; issue: string | null } {
  const raw = present(env.WHATSAPP_NOTIFICATIONS_ENABLED);
  if (!raw) return { enabled: false, issue: null };
  const parsed = flagSchema.safeParse(raw.toLowerCase());
  if (!parsed.success) {
    return { enabled: false, issue: "WHATSAPP_NOTIFICATIONS_ENABLED: must be true or false; read as false" };
  }
  return { enabled: parsed.data === "true" || parsed.data === "1", issue: null };
}

export function isWhatsAppNotificationsEnabled(env: Env = process.env): boolean {
  return readWhatsAppFlag(env).enabled;
}

/**
 * `WHATSAPP_INBOUND_ENABLED` — whether `/api/webhooks/omnly/inbound` stores replies and honours
 * STOP. Separate from the sending switch, and read the same cautious way: off unless `true`/`1`.
 *
 * Off, the inbound route still authenticates and then acknowledges without storing anything —
 * an inbound message is somebody's words, and nothing should keep them until someone decided to.
 */
export function readWhatsAppInboundFlag(env: Env = process.env): { enabled: boolean; issue: string | null } {
  const raw = present(env.WHATSAPP_INBOUND_ENABLED);
  if (!raw) return { enabled: false, issue: null };
  const parsed = flagSchema.safeParse(raw.toLowerCase());
  if (!parsed.success) {
    return { enabled: false, issue: "WHATSAPP_INBOUND_ENABLED: must be true or false; read as false" };
  }
  return { enabled: parsed.data === "true" || parsed.data === "1", issue: null };
}

export function isWhatsAppInboundEnabled(env: Env = process.env): boolean {
  return readWhatsAppInboundFlag(env).enabled;
}

// ── Delivery webhook token ───────────────────────────────────────────────────────────────────────

/** URL-safe, because the token travels in the webhook URL Omnly calls. */
const webhookTokenSchema = z
  .string()
  .min(32, "must be at least 32 characters")
  .max(256, "is too long")
  .regex(/^[A-Za-z0-9._~-]+$/, "must be URL-safe (letters, digits, . _ ~ -)");

/**
 * `OMNLY_WEBHOOK_TOKEN`, or `null` when unset or too weak.
 *
 * **`null` means the receiver refuses every request**, not that it skips the check. Omnly does not
 * sign its callbacks, so this token is the receiver's only authentication; a missing key must never
 * widen access. That inverts the `isXConfigured()` convention deliberately, exactly as
 * `requireAdminSecret()` does.
 */
export function getOmnlyWebhookToken(env: Env = process.env): string | null {
  const raw = present(env.OMNLY_WEBHOOK_TOKEN);
  if (!raw) return null;
  const parsed = webhookTokenSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readOmnlyWebhookTokenIssue(env: Env = process.env): string | null {
  const raw = present(env.OMNLY_WEBHOOK_TOKEN);
  if (!raw) return "OMNLY_WEBHOOK_TOKEN: is not set";
  const parsed = webhookTokenSchema.safeParse(raw);
  return parsed.success ? null : issuesOf(parsed.error, "OMNLY_WEBHOOK_TOKEN").join("; ");
}

// ── Template ids ─────────────────────────────────────────────────────────────────────────────────

/** The notification types this rail sends, and the env var holding each one's Omnly `wid`. */
export const OMNLY_WID_ENV = {
  TICKET_ISSUED: "OMNLY_WID_BOOKING_CONFIRMED",
  EVENT_REMINDER_24H: "OMNLY_WID_EVENT_REMINDER",
  EVENT_REMINDER_2H: "OMNLY_WID_EVENT_REMINDER",
  EVENT_UPDATED: "OMNLY_WID_EVENT_UPDATED",
  EVENT_CANCELLED: "OMNLY_WID_EVENT_CANCELLED",
  ORGANIZER_NEW_ORDER: "OMNLY_WID_ORGANISER_NEW_BOOKING",
} as const satisfies Partial<Record<NotificationType, string>>;

export type OmnlyNotificationType = keyof typeof OMNLY_WID_ENV;

export const omnlyWidSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "must be a template id (letters, digits, _ -)");

/**
 * The approved template id for a type, or `null`. A type with no wid is **not sent** — the enqueue
 * records why rather than calling Omnly with an empty `wid` and learning about it from a 4xx.
 */
export function getOmnlyTemplateWid(type: OmnlyNotificationType, env: Env = process.env): string | null {
  const raw = present(env[OMNLY_WID_ENV[type]]);
  if (!raw) return null;
  const parsed = omnlyWidSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// ── Reminder offsets ─────────────────────────────────────────────────────────────────────────────

/**
 * Each offset maps to its own `NotificationType`, because the type is part of the idempotency key
 * — two offsets sharing a type would collide on the unique index and the second would never send.
 * That is why the set is closed rather than any integer.
 */
export const REMINDER_TYPE_BY_OFFSET = {
  24: "EVENT_REMINDER_24H",
  2: "EVENT_REMINDER_2H",
} as const satisfies Record<number, OmnlyNotificationType>;

export type ReminderOffsetHours = keyof typeof REMINDER_TYPE_BY_OFFSET;

/**
 * 24 only, not the brief's "24,2". The dispatcher runs on the daily `0 0 * * *` tick that the
 * Hobby plan allows (CLAUDE.md, "Crons"), so a "starts in 2 hours" message would arrive up to a day
 * late. Put 2 back here once a sub-daily schedule exists.
 */
export const DEFAULT_REMINDER_OFFSETS: readonly ReminderOffsetHours[] = [24];

const offsetsSchema = z
  .string()
  .transform((raw) => raw.split(",").map((s) => s.trim()).filter(Boolean))
  .pipe(
    z
      .array(z.enum(["24", "2"], { message: "each offset must be 24 or 2" }))
      .min(1, "must list at least one offset")
  )
  .transform((list) =>
    [...new Set(list.map((s) => Number(s) as ReminderOffsetHours))].sort((a, b) => b - a)
  );

/** A malformed value falls back to the default and is reported, rather than silencing reminders. */
export function readReminderOffsets(env: Env = process.env): {
  offsets: readonly ReminderOffsetHours[];
  issue: string | null;
} {
  const raw = present(env.WHATSAPP_REMINDER_OFFSETS_HOURS);
  if (!raw) return { offsets: DEFAULT_REMINDER_OFFSETS, issue: null };
  const parsed = offsetsSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      offsets: DEFAULT_REMINDER_OFFSETS,
      issue: `${issuesOf(parsed.error, "WHATSAPP_REMINDER_OFFSETS_HOURS").join("; ")}; using the default`,
    };
  }
  return { offsets: parsed.data, issue: null };
}
