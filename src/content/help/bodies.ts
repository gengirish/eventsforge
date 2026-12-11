import type { ComponentType } from "react";
import type { MDXComponents } from "mdx/types";

import type { HelpArticleId } from "@/lib/help/registry";

// ── For organizers ────────────────────────────────────────────────────────────
import CreateYourOrganization from "./organizers/create-your-organization.mdx";
import CreateAndPublishAnEvent from "./organizers/create-and-publish-an-event.mdx";
import TicketTypesAndCapacity from "./organizers/ticket-types-and-capacity.mdx";
import SettingTheDoorPin from "./organizers/setting-the-door-pin.mdx";
import ChoosingHowBuyersPay from "./organizers/choosing-how-buyers-pay.mdx";
import GettingPaidThroughRazorpay from "./organizers/getting-paid-through-razorpay.mdx";
import ConnectRazorpay from "./organizers/connect-razorpay.mdx";
import GettingPaidToYourUpiId from "./organizers/getting-paid-to-your-upi-id.mdx";
import VerifyingAUpiPayment from "./organizers/verifying-a-upi-payment.mdx";
import WhenYouGetPaid from "./organizers/when-you-get-paid.mdx";
import ReadingTheOrdersList from "./organizers/reading-the-orders-list.mdx";
import SendingAndResendingTickets from "./organizers/sending-and-resending-tickets.mdx";
import TransferringATicket from "./organizers/transferring-a-ticket.mdx";
import Refunds from "./organizers/refunds.mdx";
import RefundingADirectUpiPayment from "./organizers/refunding-a-direct-upi-payment.mdx";
import BrandingAndOrganizationSettings from "./organizers/branding-and-organization-settings.mdx";
import AskingForAFileUpload from "./organizers/asking-for-a-file-upload.mdx";
import RegistrationQuestions from "./organizers/registration-questions.mdx";
import PromoCodes from "./organizers/promo-codes.mdx";
import TheAttendeeList from "./organizers/the-attendee-list.mdx";
import SeeWhichPostBroughtEachBooking from "./organizers/see-which-post-brought-each-booking.mdx";

// ── For attendees ─────────────────────────────────────────────────────────────
import BuyingATicket from "./attendees/buying-a-ticket.mdx";
import PayingByUpiAndWhatTheUtrIs from "./attendees/paying-by-upi-and-what-the-utr-is.mdx";
import WhereYourTicketIs from "./attendees/where-your-ticket-is.mdx";
import PassingYourTicketOn from "./attendees/passing-your-ticket-on.mdx";
import GettingARefund from "./attendees/getting-a-refund.mdx";

// ── At the door ───────────────────────────────────────────────────────────────
import InstallTheScannerAndSignIn from "./door/install-the-scanner-and-sign-in.mdx";
import DownloadTheListAndScanOffline from "./door/download-the-list-and-scan-offline.mdx";
import EntryVsFoodMode from "./door/entry-vs-food-mode.mdx";
import WhatEachVerdictMeans from "./door/what-each-verdict-means.mdx";

type MdxBody = ComponentType<{ components?: MDXComponents }>;

/**
 * Article id → compiled body.
 *
 * `Record<HelpArticleId, …>` is exhaustive in **both** directions: a registry entry with no
 * import here is a missing-key type error, and an import with no registry entry is an excess-
 * property one. `npm run typecheck` catches either before `next build` runs, so the two files
 * cannot drift apart.
 *
 * All 28 bodies land in one server module graph, which is fine at this size — MDX compiles at
 * build time, every help page is statically prerendered, and none of this reaches the client.
 * If it ever stops being fine, the escape hatch is 28 five-line `page.tsx` files under literal
 * route folders, trading the shared route implementation for per-route splitting. Written down
 * so nobody has to rediscover it.
 */
export const HELP_BODIES: Record<HelpArticleId, MdxBody> = {
  "organizers/create-your-organization": CreateYourOrganization,
  "organizers/create-and-publish-an-event": CreateAndPublishAnEvent,
  "organizers/ticket-types-and-capacity": TicketTypesAndCapacity,
  "organizers/setting-the-door-pin": SettingTheDoorPin,
  "organizers/choosing-how-buyers-pay": ChoosingHowBuyersPay,
  "organizers/getting-paid-through-razorpay": GettingPaidThroughRazorpay,
  "organizers/connect-razorpay": ConnectRazorpay,
  "organizers/getting-paid-to-your-upi-id": GettingPaidToYourUpiId,
  "organizers/verifying-a-upi-payment": VerifyingAUpiPayment,
  "organizers/when-you-get-paid": WhenYouGetPaid,
  "organizers/reading-the-orders-list": ReadingTheOrdersList,
  "organizers/sending-and-resending-tickets": SendingAndResendingTickets,
  "organizers/transferring-a-ticket": TransferringATicket,
  "organizers/refunds": Refunds,
  "organizers/refunding-a-direct-upi-payment": RefundingADirectUpiPayment,
  "organizers/branding-and-organization-settings": BrandingAndOrganizationSettings,
  "organizers/asking-for-a-file-upload": AskingForAFileUpload,
  "organizers/registration-questions": RegistrationQuestions,
  "organizers/promo-codes": PromoCodes,
  "organizers/the-attendee-list": TheAttendeeList,
  "organizers/see-which-post-brought-each-booking": SeeWhichPostBroughtEachBooking,

  "attendees/buying-a-ticket": BuyingATicket,
  "attendees/paying-by-upi-and-what-the-utr-is": PayingByUpiAndWhatTheUtrIs,
  "attendees/where-your-ticket-is": WhereYourTicketIs,
  "attendees/passing-your-ticket-on": PassingYourTicketOn,
  "attendees/getting-a-refund": GettingARefund,

  "door/install-the-scanner-and-sign-in": InstallTheScannerAndSignIn,
  "door/download-the-list-and-scan-offline": DownloadTheListAndScanOffline,
  "door/entry-vs-food-mode": EntryVsFoodMode,
  "door/what-each-verdict-means": WhatEachVerdictMeans,
};
