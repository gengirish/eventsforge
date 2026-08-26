import { EMAIL_FONT, emailCta, emailShell, escHtml } from "@/lib/email-shell";

/**
 * The HTML counterpart to the plain-text body `notifyTransferRequested()` sends in
 * `src/lib/notifications.ts` (search "has passed you a ticket") — this module does not touch
 * that function or its text, and says nothing the text doesn't already say. `text` stays the
 * source of truth for the send; this is additive, exactly like `ticket-delivery.ts`'s `html`.
 *
 * The recipient has no account and nothing has moved yet — `fromName` still holds the ticket
 * until this link is opened, which is why the copy below states that explicitly rather than
 * implying the transfer is already done.
 */
export type TransferOfferEmailInput = {
  fromName: string;
  toName: string | null;
  eventTitle: string;
  eventWhen: string;
  eventWhere: string;
  link: string;
  /** Already formatted for display, e.g. "26 Aug 2026, 6:30 pm" — do not reformat it. */
  expiresAt: string;
  orgName: string;
  supportEmail: string | null;
};

export function renderTransferOfferHtml(input: TransferOfferEmailInput): string {
  const esc = escHtml;
  const FONT = EMAIL_FONT;

  const greeting = input.toName ? `Hi ${esc(input.toName)},` : "Hi,";

  const bodyHtml = `
      <p style="margin:0 0 20px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        ${greeting} ${esc(input.fromName)} cannot attend ${esc(input.eventTitle)} and has offered
        you their ticket.
      </p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;font:400 14px/1.6 ${FONT};color:#e5e7eb;">
        <tr><td style="padding:2px 0;color:#a8b0c0;width:80px;">When</td><td>${esc(input.eventWhen)}</td></tr>
        <tr><td style="padding:2px 0;color:#a8b0c0;">Where</td><td>${esc(input.eventWhere)}</td></tr>
      </table>
      <p style="margin:20px 0 0;font:400 14px/1.6 ${FONT};color:#a8b0c0;">
        Claim it below — you will be asked for your name and a few details.
      </p>
      ${emailCta("Claim your ticket", input.link)}
      <p style="margin:16px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">
        This link expires ${esc(input.expiresAt)}. Until you claim it, the ticket stays with
        ${esc(input.fromName)}.
      </p>
      <p style="margin:12px 0 0;font:400 13px/1.6 ${FONT};color:#a8b0c0;">
        Keep this link private; whoever opens it gets the ticket.
      </p>`;

  return emailShell({
    eyebrow: "Ticket transfer",
    title: input.eventTitle,
    bodyHtml,
    orgName: input.orgName,
    supportEmail: input.supportEmail,
  });
}
