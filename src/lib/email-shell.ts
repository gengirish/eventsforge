/**
 * The outer chrome every branded HTML email shares — wordmark, dark card, footer.
 *
 * Extracted from `ticket-delivery.ts`'s `renderHtml()`, which was the only HTML email in the
 * product until the transfer and refund notices below it. That function's outer structure —
 * `<html>` head with the two `color-scheme` meta tags, the centred 560px card on `#0a0b1e`, the
 * "Events**Forge**" wordmark with the amber "Forge", and the closing support/sign-off lines —
 * was identical in spirit to what every other notification needed, and copying it five more
 * times is exactly the kind of second copy CLAUDE.md's "exactly one definition" list exists to
 * stop. `ticket-delivery.ts` now calls this module too, so there is one definition rather than
 * six that can drift.
 *
 * **`text` remains the source of truth for every send.** `html` here is additive — passed
 * alongside `text` in `RenderedMessage`, never instead of it — because some mail clients render
 * text-only, and a client that ignores `html` must still get the whole message.
 *
 * **The `Idempotency-Key` hash stays keyed on `text` alone**, exactly as `ticket-delivery.ts`
 * already does it (`createHash("sha256").update(`${email}\n${text}`)`). `html` is not part of
 * that hash anywhere in this product, and a caller adding one of these templates must not start.
 */

/** `-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif` — the one font stack every email
 *  in the product uses. An email cannot load a webfont reliably, so this is the system stack
 *  DESIGN.md's faces degrade to. */
export const EMAIL_FONT = "-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif";

/**
 * Escape user-controlled text before it reaches an HTML string.
 *
 * Every field composed into one of these emails — an attendee's name, an event title, an
 * organizer's support address — is data, not markup, and none of it goes through a templating
 * engine that escapes by default. This is the one place that happens. A caller building an
 * email body must run every interpolated value through this, the same discipline
 * `ticket-delivery.ts`'s local `esc()` already holds.
 */
export function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The one call-to-action button style in the product. Solid `#6d28d9`, not the brand's
 * gradient — Outlook renders through Word and drops CSS gradients entirely, which would leave
 * white text on a transparent background on the one element in the email meant to be pressed.
 * `#6d28d9` measures 7.10:1 against white.
 */
export function emailCta(label: string, url: string): string {
  return `<div style="margin-top:20px;"><a href="${escHtml(url)}" style="display:inline-block;padding:13px 24px;background:#6d28d9;color:#ffffff;font:700 15px/1 ${EMAIL_FONT};text-decoration:none;border-radius:999px;">${escHtml(label)}</a></div>`;
}

export type EmailShellInput = {
  /** The small uppercase label above the title — "Ticket transfer", "Refund issued". */
  eyebrow: string;
  /** The H1. Usually the event title, so the email reads as being about a specific event
   *  before the recipient reads a word of the body. */
  title: string;
  /**
   * The email-specific content: paragraphs, a details table, an `emailCta()`, whatever the
   * template needs. Pre-composed HTML — this function does not escape it, because most callers
   * need child elements the escaper would mangle. Escape every interpolated *value* with
   * `escHtml()` before assembling this string; never pass raw user input straight through.
   */
  bodyHtml: string;
  orgName: string;
  supportEmail: string | null;
};

/**
 * Wrap `bodyHtml` in the shared card. Every one of these emails is dark-only, matching
 * DESIGN.md — the two `color-scheme` meta tags tell clients this design already accounts for
 * dark mode, so they do not "helpfully" invert it into something unreadable.
 */
export function emailShell(v: EmailShellInput): string {
  const FONT = EMAIL_FONT;
  return `<!doctype html>
<html><head><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:24px;background:#0a0b1e;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#111827;border:1px solid #23263a;border-radius:16px;">
    <tr><td style="padding:28px;">
      <p style="margin:0 0 14px;font:800 18px/1.2 ${FONT};color:#e5e7eb;">Events<span style="color:#f59e0b;">Forge</span></p>
      <p style="margin:0 0 4px;font:700 11px/1.2 ${FONT};letter-spacing:.1em;text-transform:uppercase;color:#a8b0c0;">${escHtml(v.eyebrow)}</p>
      <h1 style="margin:0 0 16px;font:700 24px/1.25 ${FONT};color:#e5e7eb;">${escHtml(v.title)}</h1>
      ${v.bodyHtml}
      ${v.supportEmail ? `<p style="margin:20px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">Questions? <a href="mailto:${escHtml(v.supportEmail)}" style="color:#a685ff;">${escHtml(v.supportEmail)}</a></p>` : ""}
      <p style="margin:${v.supportEmail ? "12px" : "20px"} 0 0;font:600 13px/1.6 ${FONT};color:#e5e7eb;">— ${escHtml(v.orgName)}</p>
    </td></tr>
  </table>
</body></html>`;
}
