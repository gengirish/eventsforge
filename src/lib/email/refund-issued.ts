import { EMAIL_FONT, emailShell, escHtml } from "@/lib/email-shell";

/**
 * The HTML counterpart to the plain-text body `notifyRefundIssued()` sends in
 * `src/lib/notifications.ts` (search "We've refunded") — this module does not touch that
 * function or its text, and says nothing the text doesn't already say. `text` stays the source
 * of truth for the send; this is additive, exactly like `ticket-delivery.ts`'s `html`.
 *
 * This email is purely informational: the refund has already settled by the time it sends
 * (`notifyRefundIssued()`'s own doc comment — "only once the refund has actually settled"), and
 * there is nothing left to click. **No `emailCta()` here** — a button that goes nowhere would be
 * worse than no button, so this is one or two paragraphs inside the shell and nothing else.
 */
export type RefundIssuedEmailInput = {
  buyerName: string;
  /** Pre-formatted by `formatPaise()` at the call site, e.g. "₹1,499.00". Do not reformat or
   *  re-derive it here — this module never imports `formatPaise`. */
  amount: string;
  orderReference: string;
  orgName: string;
  supportEmail: string | null;
};

/**
 * There is no event title available here — `notifyRefundIssued()` never fetches one, only the
 * order and its org (see `src/lib/notifications.ts`). The card title is built from the order
 * reference instead, which is what a buyer with several orders actually recognises from their
 * receipt.
 */
export function renderRefundIssuedHtml(input: RefundIssuedEmailInput): string {
  const esc = escHtml;
  const FONT = EMAIL_FONT;

  const bodyHtml = `
      <p style="margin:0 0 16px;font:400 15px/1.6 ${FONT};color:#a8b0c0;">
        Hi ${esc(input.buyerName)}, we've refunded order ${esc(input.orderReference)}.
      </p>
      <p style="margin:0 0 16px;font:700 32px/1.2 ${FONT};color:#e5e7eb;">${esc(input.amount)}</p>
      <p style="margin:0;font:400 14px/1.6 ${FONT};color:#a8b0c0;">
        It should reach your original payment method within a few business days, depending on
        your bank.
      </p>`;

  return emailShell({
    eyebrow: "Refund issued",
    title: `Order ${input.orderReference}`,
    bodyHtml,
    orgName: input.orgName,
    supportEmail: input.supportEmail,
  });
}
