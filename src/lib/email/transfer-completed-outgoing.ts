import { emailShell, escHtml, EMAIL_FONT } from "../email-shell";

/**
 * HTML for the transfer-completed email sent to the *outgoing* holder — the person who gave
 * their ticket away. This is, verbatim, the email a real user screenshotted and complained
 * about: plain-text rendering with an awkward mid-sentence line wrap and no visual hierarchy.
 *
 * Mirrors the plain-text body already shipping from `notifyTransferCompleted()` in
 * `src/lib/notifications.ts` (search "You transferred your ticket" — not edited here, and
 * remains the source of truth for `text`; this is the additive `html` alongside it, per
 * `email-shell.ts`'s header note).
 *
 * **Deliberately no `emailCta`.** The recipient no longer holds a ticket — there is nothing to
 * click, and a button that goes nowhere (or one styled as the primary action pointing at
 * nothing) is worse than no button. `email-shell.ts` reserves the pill-button style for a real
 * primary action; this email has none.
 *
 * The "if this was not you, reply immediately" sentence is a security-relevant instruction — it
 * is how someone notices and reports an unauthorized transfer of their own ticket — so it gets
 * its own paragraph rather than being folded into the sentence before it. It is not styled as an
 * error: DESIGN.md reserves red for actual failure states, and this is a routine confirmation.
 */
export type TransferCompletedOutgoingEmailInput = {
  fromName: string;
  toName: string;
  eventTitle: string;
  orgName: string;
  supportEmail: string | null;
};

export function renderTransferCompletedOutgoingHtml(
  input: TransferCompletedOutgoingEmailInput,
): string {
  const esc = escHtml;
  const FONT = EMAIL_FONT;

  const bodyHtml = `
      <p style="margin:0 0 16px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        Hi ${esc(input.fromName)}, ${esc(input.toName)} has claimed your ticket for
        ${esc(input.eventTitle)}.
      </p>
      <p style="margin:0 0 16px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        Your old ticket link no longer works, and ${esc(input.toName)} will be admitted in your
        place.
      </p>
      <p style="margin:0;font:600 15px/1.6 ${FONT};color:#e5e7eb;">
        If this was not you, reply to this email straight away.
      </p>`;

  return emailShell({
    eyebrow: "Ticket transfer",
    title: input.eventTitle,
    bodyHtml,
    orgName: input.orgName,
    supportEmail: input.supportEmail,
  });
}
