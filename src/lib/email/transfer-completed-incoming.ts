/**
 * HTML for the transfer-completed email sent to the *incoming* holder — the person who just
 * claimed a ticket someone else offered them. This is the email that actually delivers a
 * working ticket: unlike a first purchase confirmation, the recipient has no other record of
 * this admission, so the link here is their only copy.
 *
 * Mirrors the plain-text body already shipping from `notifyTransferCompleted()` in
 * `src/lib/notifications.ts` (not edited here — that function remains the source of truth for
 * `text`; this is the additive `html` alongside it, per `email-shell.ts`'s header note).
 *
 * There is no QR image in this email. The signed QR lives behind the wallet link, not baked
 * into this message the way `ticket-delivery.ts` bakes one into a first-purchase confirmation —
 * so this template must not promise an inline image it does not carry. The CTA opens the
 * wallet page; the closing line tells the recipient to screenshot *that page* for offline use,
 * matching the text version's "Screenshot it — it works without a connection."
 */

import { emailCta, emailShell, escHtml, EMAIL_FONT } from "../email-shell";

export type TransferCompletedIncomingEmailInput = {
  toName: string;
  fromName: string;
  eventTitle: string;
  eventWhen: string;
  eventWhere: string;
  ticketCode: string;
  link: string;
  orgName: string;
  supportEmail: string | null;
};

export function renderTransferCompletedIncomingHtml(
  input: TransferCompletedIncomingEmailInput,
): string {
  const FONT = EMAIL_FONT;

  const bodyHtml = `
      <p style="margin:0 0 20px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        Hi ${escHtml(input.toName)}, the ticket ${escHtml(input.fromName)} offered you for ${escHtml(input.eventTitle)} is now yours.
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font:400 14px/1.6 ${FONT};color:#e5e7eb;">
        <tr><td style="padding:2px 0;color:#a8b0c0;width:80px;">When</td><td>${escHtml(input.eventWhen)}</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Where</td><td>${escHtml(input.eventWhere)}</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Ticket</td><td>${escHtml(input.ticketCode)}</td></tr>
      </table>
      ${emailCta("Open your ticket", input.link)}
      <p style="margin:20px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">
        Open this on your phone and show the QR code at the door. Screenshot it — it works
        without a connection. Keep it private; it is your ticket.
      </p>`;

  return emailShell({
    eyebrow: "Ticket transfer",
    title: input.eventTitle,
    bodyHtml,
    orgName: input.orgName,
    supportEmail: input.supportEmail,
  });
}
