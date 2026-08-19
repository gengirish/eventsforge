/**
 * Thin HTTP client for the central IntelliForge WhatsApp hub (Fly: `intelliforge-whatsapp-hub`).
 *
 * EventsForge holds **no Meta secrets**. It is tenant `events` of the hub, reached server-side
 * with a bearer key — see `.claude/skills/otp-whatsapp-tenant-integration/SKILL.md`, which is
 * the authority on the protocol this file implements. Ported from
 * `intelliforge-bootcamp/src/lib/whatsapp-hub.ts`, changed in two ways:
 *
 *   1. tenant default is `"events"`, not `"bootcamp"`;
 *   2. every request returns a discriminated result instead of throwing. The bootcamp version
 *      throws `WhatsAppHubError`, which is fine for a route to catch — but the only caller here
 *      is `deliverWhatsApp()` in `src/lib/notifications.ts`, on a payment path where CLAUDE.md
 *      is explicit that `notify()` must never throw. A non-throwing client makes that true one
 *      level down instead of relying on a wrapping try/catch to remember it.
 *
 * Follows the same shape as every other external client here (CLAUDE.md, "Conventions"):
 * `isWhatsAppConfigured()` is the guard, config is `null` rather than an exception when the env
 * is unset, and nothing throws at import time — the app boots with the integration entirely
 * unset, which is exactly what CI's "bare" job proves.
 *
 * **Nothing outside `src/lib/notifications.ts` may import this.** Same rule as `agentmail.ts` —
 * `notify()` is the only path that writes a `NotificationLog` row and checks opt-in first.
 *
 * **Templates only, never free text.** Outside Meta's 24h customer-initiated window the hub can
 * only send an approved template; `sendWhatsAppTemplate()` is deliberately the only send
 * primitive exposed. There is no `sendWhatsAppText()` here on purpose — adding one is how a
 * route ships a message that silently fails against everyone outside that window.
 */

export type WhatsAppHubConfig = {
  baseUrl: string;
  apiKey: string;
  tenantId: string;
};

export function getWhatsAppHubConfig(): WhatsAppHubConfig | null {
  const baseUrl = process.env.WHATSAPP_HUB_URL?.replace(/\/$/, "");
  const apiKey = process.env.WHATSAPP_HUB_API_KEY;
  const tenantId = process.env.WHATSAPP_TENANT_ID ?? "events";
  if (!baseUrl || !apiKey) return null;
  return { baseUrl, apiKey, tenantId };
}

/** The guard every caller checks first — mirrors `isAgentMailConfigured()`. */
export function isWhatsAppConfigured(): boolean {
  return getWhatsAppHubConfig() !== null;
}

/** Kept as an alias — the skill document names it this way. */
export const isWhatsAppHubConfigured = isWhatsAppConfigured;

type HubRequestResult<T> =
  | { ok: true; body: T }
  | { ok: false; reason: "NOT_CONFIGURED" | "HTTP_ERROR" | "NETWORK_ERROR"; status?: number; error: string };

async function hubRequest<T extends Record<string, unknown> = Record<string, unknown>>(
  path: string,
  init: RequestInit
): Promise<HubRequestResult<T>> {
  const cfg = getWhatsAppHubConfig();
  if (!cfg) {
    return {
      ok: false,
      reason: "NOT_CONFIGURED",
      error: "WhatsApp hub is not configured (WHATSAPP_HUB_URL / WHATSAPP_HUB_API_KEY)",
    };
  }

  let res: Response;
  try {
    res = await fetch(`${cfg.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        "X-Tenant-Id": cfg.tenantId,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (err) {
    return {
      ok: false,
      reason: "NETWORK_ERROR",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const body = (await res.json().catch(() => ({}))) as T & Record<string, unknown>;
  if (!res.ok) {
    return {
      ok: false,
      reason: "HTTP_ERROR",
      status: res.status,
      error:
        (typeof body.error === "string" ? body.error : undefined) ??
        `WhatsApp hub error (${res.status})`,
    };
  }
  return { ok: true, body: body as T };
}

/** Normalize Indian 10-digit or +91 numbers to E.164. Returns null rather than throwing. */
export function normalizePhoneE164(phone: string | null | undefined): string | null {
  if (!phone?.trim()) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (phone.startsWith("+") && /^\+[1-9]\d{7,14}$/.test(phone)) return phone;
  return null;
}

export type OptInResult =
  | { ok: true }
  | { ok: false; reason: "NOT_CONFIGURED" | "HTTP_ERROR" | "NETWORK_ERROR"; error: string };

/**
 * Opt a phone number in with the hub, keyed on `(tenant_id, phone_e164)`. Nothing auto-creates
 * this — not an inbound message, not a first send — so a send attempted before this call fails
 * at the hub with a rejection, not a validation error here.
 */
export async function optInWhatsApp(phoneE164: string): Promise<OptInResult> {
  const result = await hubRequest("/v1/contacts/opt-in", {
    method: "POST",
    body: JSON.stringify({ phone: phoneE164 }),
  });
  if (!result.ok) return result;
  return { ok: true };
}

export type SendTemplateResult =
  | { ok: true; waMessageId: string | null }
  | {
      ok: false;
      reason: "NOT_CONFIGURED" | "HTTP_ERROR" | "NETWORK_ERROR";
      error: string;
    };

/**
 * Send one approved template. `bodyParams` fill the template's numbered variables in order —
 * e.g. a ticket link is passed as a variable, never interpolated into free text, because outside
 * the 24h window only a template the hub's WABA has had approved will actually deliver.
 */
export async function sendWhatsAppTemplate(input: {
  to: string;
  templateName: string;
  languageCode?: string;
  bodyParams?: string[];
}): Promise<SendTemplateResult> {
  const result = await hubRequest<{ waMessageId?: string; id?: string }>("/v1/messages/template", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!result.ok) return result;
  return { ok: true, waMessageId: result.body.waMessageId ?? result.body.id ?? null };
}

/** Best-effort liveness check. Never throws; false on any failure including misconfiguration. */
export async function pingWhatsAppHub(): Promise<{ ok: boolean }> {
  const cfg = getWhatsAppHubConfig();
  if (!cfg) return { ok: false };
  try {
    const res = await fetch(`${cfg.baseUrl}/health`);
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
    return { ok: res.ok && body.ok === true };
  } catch {
    return { ok: false };
  }
}
