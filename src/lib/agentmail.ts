import { AgentMailClient } from "agentmail";

/**
 * The AgentMail client. BLUEPRINT.md §7, CLAUDE.md "Notifications".
 *
 * **Nothing outside `src/lib/notifications.ts` may import this.** Every outbound attendee
 * message goes through `notify()`, which is what makes opt-in, the `NotificationLog` row and
 * the WhatsApp fan-out unskippable. A route that reached for `sendEmail()` directly would send
 * a real email with no record that it happened.
 *
 * Follows the same shape as every other external client here (CLAUDE.md, "Conventions"):
 * `isAgentMailConfigured()` is the guard, the config is `null` rather than an exception when
 * the keys are absent, and nothing throws at import time — the app has to boot, build and
 * serve public pages with the integration entirely unset, which is exactly what CI does.
 */

export type AgentMailConfig = {
  apiKey: string;
  /** The inbox messages are sent *from*, e.g. `contact@intelliforge.tech`. */
  inboxId: string;
};

export function getAgentMailConfig(): AgentMailConfig | null {
  const apiKey = process.env.AGENTMAIL_API_KEY;
  const inboxId = process.env.AGENTMAIL_INBOX;
  if (!apiKey || !inboxId) return null;
  return { apiKey, inboxId };
}

export function isAgentMailConfigured(): boolean {
  return getAgentMailConfig() !== null;
}

/**
 * Cached per key so a warm lambda reuses one client across invocations, and re-created if the
 * key ever changes under it. `resetAgentMailClientCache()` exists for tests, mirroring
 * `resetRazorpayClientCache()`.
 */
let cached: { apiKey: string; client: AgentMailClient } | null = null;

function getClient(config: AgentMailConfig): AgentMailClient {
  if (cached?.apiKey !== config.apiKey) {
    cached = { apiKey: config.apiKey, client: new AgentMailClient({ apiKey: config.apiKey }) };
  }
  return cached.client;
}

export function resetAgentMailClientCache(): void {
  cached = null;
}

/**
 * An inline image, referenced from the HTML as `<img src="cid:{contentId}">`.
 *
 * **CID, not a data URI.** `<img src="data:image/png;base64,…">` is the obvious approach and it
 * does not work: Gmail strips data URIs out of `<img>` entirely, on web and on mobile, and
 * Outlook does the same. The image simply vanishes — no broken-image icon, no warning, just a
 * gap where the ticket was. A `cid:` reference against a `multipart/related` part is the one
 * mechanism every major client honours.
 *
 * Remote `https://` images are the other tempting option and are worse for this: blocked by
 * default in most clients until the reader clicks "display images", which is exactly the extra
 * tap this is meant to remove — and a remote image on a transactional email reads like a
 * tracking pixel to a spam filter.
 */
export type EmailAttachment = {
  filename: string;
  contentType: string;
  /** Base64, no `data:` prefix. */
  content: string;
  /**
   * Set for an inline image and referenced as `cid:{contentId}` in the HTML. Omit to send a
   * plain downloadable attachment.
   */
  contentId?: string;
  disposition: "inline" | "attachment";
};

export type SendEmailInput = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: EmailAttachment[];
  /**
   * Passed to AgentMail as an `Idempotency-Key` header.
   *
   * A send is irreversible, and `fulfillOrder()` is explicitly re-runnable — `POST
   * /api/admin/retry-delivery` calls it again on an order whose delivery failed. Without a key,
   * a retry after a *timeout* (where the first send may well have succeeded) mails the buyer
   * their tickets twice. With one, AgentMail returns the original message id and sends nothing.
   *
   * Keys expire 24h after the send completes, so a retry a day later will genuinely resend.
   * That is the right behaviour: a manual retry that long after the fact is deliberate.
   */
  idempotencyKey?: string;
};

export type SendEmailResult =
  | { ok: true; messageId: string | null }
  | { ok: false; reason: "NOT_CONFIGURED" | "SEND_FAILED"; error: string };

/**
 * Send one email. Never throws — every failure comes back as a value.
 *
 * That matters because the only caller is delivery, and delivery is best-effort by design:
 * BLUEPRINT §4 is explicit that an email failure must land in `Order.deliveryError` and never
 * roll back a paid order. A throw here would propagate into `fulfillOrder`'s try/catch anyway,
 * but returning a reason means the log row can say *what* went wrong.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const config = getAgentMailConfig();
  if (!config) {
    return { ok: false, reason: "NOT_CONFIGURED", error: "AgentMail is not configured" };
  }

  try {
    const message = await getClient(config).inboxes.messages.send(
      config.inboxId,
      {
        to: input.to,
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
        ...(input.attachments && input.attachments.length > 0
          ? {
              attachments: input.attachments.map((a) => ({
                filename: a.filename,
                contentType: a.contentType,
                contentDisposition: a.disposition,
                ...(a.contentId ? { contentId: a.contentId } : {}),
                content: a.content,
              })),
            }
          : {}),
      },
      input.idempotencyKey
        ? { headers: { "Idempotency-Key": input.idempotencyKey } }
        : undefined
    );

    // The SDK's response shape has moved across versions (`id` vs `message_id`), and the id is
    // only ever used for the audit trail — so read it defensively rather than pinning a type
    // that a minor bump can invalidate.
    const record = message as unknown as Record<string, unknown>;
    const messageId =
      typeof record.messageId === "string"
        ? record.messageId
        : typeof record.message_id === "string"
          ? record.message_id
          : typeof record.id === "string"
            ? record.id
            : null;

    return { ok: true, messageId };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: "SEND_FAILED", error };
  }
}
