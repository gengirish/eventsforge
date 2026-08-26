/**
 * HTML for the transfer-cancelled notice — sent to whoever a ticket offer was withdrawn from,
 * before they claimed it.
 *
 * This is the plainest email in the batch: there is nothing to click, because the claim link
 * this message is about is already dead by the time it sends. `notifyTransferCancelled()` in
 * `src/lib/notifications.ts` builds the matching `text`; this module must say the same thing,
 * not more. In particular: **no `emailCta()`.** A button that goes nowhere would be worse than
 * no button — see `email-shell.ts`'s own doc comment on why that pill is reserved for a real
 * primary action. This template never imports it.
 */

import { EMAIL_FONT, emailShell, escHtml } from "../email-shell";

export type TransferCancelledEmailInput = {
  toName: string | null;
  fromName: string;
  eventTitle: string;
  orgName: string;
  supportEmail: string | null;
};

export function renderTransferCancelledHtml(input: TransferCancelledEmailInput): string {
  const FONT = EMAIL_FONT;

  // Mirrors the text body's `Hi${toName ? \` ${toName}\` : ""},` exactly: a null name collapses
  // to a bare "Hi," with no stray space and no literal "null" — never render the name unless
  // it exists.
  const greeting = input.toName ? `Hi ${escHtml(input.toName)},` : "Hi,";

  const bodyHtml = `
      <p style="margin:0 0 14px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">${greeting}</p>
      <p style="margin:0 0 14px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        <strong style="color:#e5e7eb;">${escHtml(input.fromName)}</strong> has withdrawn the
        ticket they offered you for <strong style="color:#e5e7eb;">${escHtml(input.eventTitle)}</strong>.
        The claim link no longer works.
      </p>`;

  return emailShell({
    eyebrow: "Ticket transfer",
    title: input.eventTitle,
    bodyHtml,
    orgName: input.orgName,
    supportEmail: input.supportEmail,
  });
}
