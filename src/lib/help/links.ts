import type { HelpArticleId, HelpSectionId } from "@/lib/help/registry";

/**
 * The client-safe half of the help registry: URL construction, and titles.
 *
 * **Why this file exists at all.** `HelpLink` renders inside fifteen `"use client"` components —
 * the door scanner, the UPI checkout panel, every dashboard form. Importing `getHelpArticle()`
 * there pulls the whole of `registry.ts` into those client bundles: 23 articles with their
 * 160-character descriptions, `order`, `section` and `updatedAt`, none of which a link needs.
 * Measured, that is ~2.1 KB gzipped on the scanner — the one surface in this product designed
 * around a bad connection. This map is ~350 bytes and carries only what a link renders.
 *
 * The type import above is **type-only**, so it is erased at build time and does not drag
 * `registry.ts` back in. Keep it that way: a value import here silently undoes the whole point.
 *
 * The duplication is deliberate and guarded. `tests/unit/help-registry.test.ts` asserts this map
 * matches the registry's titles exactly, in both directions — so a renamed article that forgets
 * this file fails the suite rather than shipping a wrong accessible name. Same posture as the
 * generated font module in `src/lib/qr-label/`: duplicate the bytes, verify the copy.
 */

export const HELP_ROOT = "/help";

export function helpSectionHref(section: HelpSectionId): string {
  return `${HELP_ROOT}/${section}`;
}

export function helpHref(id: HelpArticleId): string {
  return `${HELP_ROOT}/${id}`;
}

/** Article titles, and nothing else. Kept in step with `HELP_ARTICLES` by the unit test. */
export const HELP_ARTICLE_TITLES: Record<HelpArticleId, string> = {
  "organizers/create-your-organization": "Create your organization",
  "organizers/create-and-publish-an-event": "Create and publish an event",
  "organizers/ticket-types-and-capacity": "Ticket types and capacity",
  "organizers/setting-the-door-pin": "Setting the door PIN",
  "organizers/choosing-how-buyers-pay": "Choosing how buyers pay",
  "organizers/getting-paid-through-razorpay": "Getting paid through IntelliForge Razorpay",
  "organizers/connect-razorpay": "Connect your Razorpay account",
  "organizers/getting-paid-to-your-upi-id": "Getting paid to your own UPI id",
  "organizers/verifying-a-upi-payment": "Verifying a UPI payment",
  "organizers/when-you-get-paid": "When you get paid",
  "organizers/reading-the-orders-list": "Reading the orders list",
  "organizers/sending-and-resending-tickets": "Sending and resending tickets",
  "organizers/transferring-a-ticket": "Transferring a ticket to someone else",
  "organizers/refunds": "Refunds",
  "organizers/refunding-a-direct-upi-payment": "Refunding a direct UPI payment",
  "organizers/branding-and-organization-settings": "Branding and organization settings",
  "organizers/asking-for-a-file-upload": "Asking attendees for a file",
  "organizers/registration-questions": "Registration questions",
  "organizers/promo-codes": "Promo codes",
  "organizers/the-attendee-list": "The attendee list",
  "organizers/see-which-post-brought-each-booking": "See which post brought each booking",

  "attendees/buying-a-ticket": "Buying a ticket",
  "attendees/paying-by-upi-and-what-the-utr-is": "Paying by UPI, and what a UTR is",
  "attendees/where-your-ticket-is": "Where your ticket is, and how to keep it",
  "attendees/passing-your-ticket-on": "Passing your ticket on",
  "attendees/getting-a-refund": "Getting a refund",

  "door/install-the-scanner-and-sign-in": "Install the scanner and sign in",
  "door/download-the-list-and-scan-offline": "Download the list and scan offline",
  "door/entry-vs-food-mode": "Entry and Food coupon modes",
  "door/what-each-verdict-means": "What each scan verdict means",
};
