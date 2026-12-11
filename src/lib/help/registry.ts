/**
 * The help centre's single source of truth.
 *
 * Everything that needs to know an article exists reads it from here: the sidebar,
 * `generateMetadata`, the section indexes, the breadcrumb, prev/next, `sitemap.ts`, the
 * `TechArticle` JSON-LD, and every in-product `HelpLink`. Nothing anywhere hand-writes a
 * `/help/…` URL — `helpHref()` is the only composer.
 *
 * **Why a registry rather than MDX frontmatter.** Frontmatter exists because Markdown has no
 * module system; MDX does, so the choice is real rather than forced. Three reasons this wins:
 *
 * 1. The sidebar would otherwise have to import all 23 article bodies just to read their
 *    titles — pulling the entire content graph into a nav component.
 * 2. `HELP_ARTICLES` is `as const`, so `HelpArticleId` is a string-literal union and
 *    `HelpLink`'s `to` prop is typed against it. Renaming or deleting an article becomes a
 *    **compile error at every one of the ~26 product call sites**, rather than a 404 that a
 *    user finds first.
 * 3. It keeps `.mdx` files pure prose. An article writer never touches syntax that can break
 *    a build, which is what makes writing them safe to parallelise.
 *
 * **Deliberately not in `src/lib/constants.ts`.** BLUEPRINT §7 says copy lives there, and
 * BUILD-PLAN §1 marks that file shared-ownership — a contention point every parallel dispatch
 * has to serialise around. A dedicated module keeps the convention's spirit (metadata as typed
 * constants) and removes the conflict. See the BLUEPRINT §7 amendment recording that.
 */

import { siteUrl } from "@/lib/site-url";
import { HELP_ROOT, helpHref, helpSectionHref } from "@/lib/help/links";

/**
 * URL construction lives in `./links.ts` and is re-exported here, so `@/lib/help/registry` stays
 * the one import path callers need. The split exists purely so `HelpLink` — which renders inside
 * fifteen client components, including the door scanner — can reach a href and a title without
 * pulling 23 articles' descriptions into those bundles. See the header of that file.
 */
export { HELP_ROOT, helpHref, helpSectionHref };

export type HelpSectionId = "organizers" | "attendees" | "door";

export type HelpSection = {
  readonly id: HelpSectionId;
  /** Shown on cards and breadcrumbs. */
  readonly label: string;
  /**
   * The `<nav aria-label>` for this section's sidebar. Unique per section because a page can
   * hold more than one navigation landmark, and "Navigation" three times is a screen-reader
   * landmark list that tells you nothing.
   */
  readonly navLabel: string;
  readonly description: string;
};

export type HelpArticleEntry = {
  readonly id: `${HelpSectionId}/${string}`;
  readonly section: HelpSectionId;
  readonly slug: string;
  /** ≤60 chars — this becomes `<title>` under the `"%s · EventsForge"` template. */
  readonly title: string;
  /** 40–160 chars — this becomes `<meta name="description">` and the sidebar/section blurb. */
  readonly description: string;
  /** Unique and contiguous from 1 within a section. Decides sidebar and prev/next order. */
  readonly order: number;
  /**
   * `YYYY-MM-DD`. Rendered visibly on the article, and used as `dateModified` in JSON-LD and
   * `lastModified` in the sitemap. There is deliberately no `datePublished`: a fabricated one
   * is worse than an absent one.
   */
  readonly updatedAt: string;
};

export const HELP_SECTIONS = [
  {
    id: "organizers",
    label: "For organizers",
    navLabel: "Help — for organizers",
    description:
      "Set up an event, choose how buyers pay you, and run the money side: orders, deliveries, transfers and refunds.",
  },
  {
    id: "attendees",
    label: "For attendees",
    navLabel: "Help — for attendees",
    description:
      "You bought a ticket, or you are about to. Where it lives, how to keep it, how to pass it on, and how refunds work.",
  },
  {
    id: "door",
    label: "At the door",
    navLabel: "Help — at the door",
    description:
      "Running the scanner on event day: signing in, working with no signal, and what to do when a scan is refused.",
  },
] as const satisfies readonly HelpSection[];

/**
 * The 23 articles, one per surface that is actually shipped.
 *
 * **Nothing here may describe something on CLAUDE.md's "Not built at all" list** — no
 * `/api/admin/*`, no PDF tickets, no `/[city]` discovery, no registration-field *builder* (the
 * engine and API exist; there is no screen), and no specific platform-fee rate, which is 0 bps
 * under a launch promo. `tests/unit/help-registry.test.ts` greps the bodies for each of those.
 */
export const HELP_ARTICLES = [
  // ── For organizers ──────────────────────────────────────────────────────────
  {
    id: "organizers/create-your-organization",
    section: "organizers",
    slug: "create-your-organization",
    title: "Create your organization",
    description:
      "Your first screen after signing up. Events, tickets and payouts all belong to an organization, and you are its owner.",
    order: 1,
    updatedAt: "2026-08-19",
  },
  {
    id: "organizers/create-and-publish-an-event",
    section: "organizers",
    slug: "create-and-publish-an-event",
    title: "Create and publish an event",
    description:
      "Draft an event, add at least one ticket type, then publish. Nothing is visible to the public until that last step.",
    order: 2,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/ticket-types-and-capacity",
    section: "organizers",
    slug: "ticket-types-and-capacity",
    title: "Ticket types and capacity",
    description:
      "Price, capacity, per-order limits, sales windows and meal coupons — and why a ticket type is archived rather than deleted.",
    order: 3,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/setting-the-door-pin",
    section: "organizers",
    slug: "setting-the-door-pin",
    title: "Setting the door PIN",
    description:
      "The PIN your staff type to open the scanner. It is shown once when you set it, and we store only a hash of it.",
    order: 4,
    updatedAt: "2026-08-19",
  },
  {
    id: "organizers/choosing-how-buyers-pay",
    section: "organizers",
    slug: "choosing-how-buyers-pay",
    title: "Choosing how buyers pay",
    description:
      "Every event sells on one of three rails: the Razorpay gateway, your own Razorpay account, or direct UPI. What each one costs you.",
    order: 5,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/getting-paid-through-razorpay",
    section: "organizers",
    slug: "getting-paid-through-razorpay",
    title: "Getting paid through IntelliForge Razorpay",
    description:
      "How IntelliForge Razorpay works: automatic tickets, the platform fee, and how the money reaches you.",
    order: 6,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/connect-razorpay",
    section: "organizers",
    slug: "connect-razorpay",
    title: "Connect your Razorpay account",
    description:
      "Sell on your own Razorpay account: connect it once in Settings, choose it per event, and the money lands with you directly.",
    order: 7,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/getting-paid-to-your-upi-id",
    section: "organizers",
    slug: "getting-paid-to-your-upi-id",
    title: "Getting paid to your own UPI id",
    description:
      "The direct rail: buyers pay your UPI address, the money never passes through us, and you confirm each payment by hand.",
    order: 8,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/verifying-a-upi-payment",
    section: "organizers",
    slug: "verifying-a-upi-payment",
    title: "Verifying a UPI payment",
    description:
      "A buyer submits a UTR, you check your bank app, and you approve or reject. Only approving issues a ticket.",
    order: 9,
    updatedAt: "2026-08-19",
  },
  {
    id: "organizers/when-you-get-paid",
    section: "organizers",
    slug: "when-you-get-paid",
    title: "When you get paid",
    description:
      "How money reaches you on each rail: instantly on direct UPI, and as a recorded settlement on the Razorpay rail — plus what each figure on a settlement means.",
    order: 10,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/reading-the-orders-list",
    section: "organizers",
    slug: "reading-the-orders-list",
    title: "Reading the orders list",
    description:
      "Leads versus paid orders, what conversion means here, the filters, paging and rows per page, and the two CSV exports.",
    order: 11,
    updatedAt: "2026-08-20",
  },
  {
    id: "organizers/sending-and-resending-tickets",
    section: "organizers",
    slug: "sending-and-resending-tickets",
    title: "Sending and resending tickets",
    description:
      "How a ticket reaches its buyer, what to do when it does not arrive, and who a resend actually reaches.",
    order: 12,
    updatedAt: "2026-08-19",
  },
  {
    id: "organizers/transferring-a-ticket",
    section: "organizers",
    slug: "transferring-a-ticket",
    title: "Transferring a ticket to someone else",
    description:
      "Hand a seat on without voiding it. The QR keeps working, nothing is minted, and a ticket can change hands once.",
    order: 13,
    updatedAt: "2026-08-19",
  },
  {
    id: "organizers/refunds",
    section: "organizers",
    slug: "refunds",
    title: "Refunds",
    description:
      "Refund everything, pick individual attendees, or return money without voiding a seat — and what happens to the fee.",
    order: 14,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/refunding-a-direct-upi-payment",
    section: "organizers",
    slug: "refunding-a-direct-upi-payment",
    title: "Refunding a direct UPI payment",
    description:
      "Money we never held cannot be sent back automatically. Ask the buyer where it should go, pay it, then record the transfer.",
    order: 15,
    updatedAt: "2026-12-04",
  },
  {
    id: "organizers/branding-and-organization-settings",
    section: "organizers",
    slug: "branding-and-organization-settings",
    title: "Branding and organization settings",
    description:
      "Your logo, banner, brand colour and support contacts — plus what happens to an image after you upload it.",
    order: 16,
    updatedAt: "2026-08-19",
  },
  {
    id: "organizers/asking-for-a-file-upload",
    section: "organizers",
    slug: "asking-for-a-file-upload",
    title: "Asking attendees for a file",
    description:
      "Collect a PDF or photo — an ID, a medical form, a consent slip — as part of registration, and open it later from the order.",
    order: 17,
    updatedAt: "2026-08-20",
  },
  {
    id: "organizers/registration-questions",
    section: "organizers",
    slug: "registration-questions",
    title: "Registration questions",
    description:
      "Ask buyers for anything beyond a name and an email — a size, a date of birth, a waiver to tick — and control who is asked what.",
    order: 18,
    updatedAt: "2026-08-27",
  },
  {
    id: "organizers/promo-codes",
    section: "organizers",
    slug: "promo-codes",
    title: "Promo codes",
    description:
      "Create a discount buyers type at checkout, cap how many times it can be used, and switch it off without undoing orders already placed.",
    order: 19,
    updatedAt: "2026-08-27",
  },
  {
    id: "organizers/the-attendee-list",
    section: "organizers",
    slug: "the-attendee-list",
    title: "The attendee list",
    description:
      "Everyone coming to one event, one row per ticket, with every answer they gave — on screen and as a spreadsheet.",
    order: 20,
    updatedAt: "2026-08-27",
  },
  {
    id: "organizers/see-which-post-brought-each-booking",
    section: "organizers",
    slug: "see-which-post-brought-each-booking",
    title: "See which post brought each booking",
    description:
      "Tag the links in your posts and ads, then see bookings per post on each order, in your spreadsheets and in a per-event summary.",
    order: 21,
    updatedAt: "2026-12-11",
  },

  // ── For attendees ───────────────────────────────────────────────────────────
  {
    id: "attendees/buying-a-ticket",
    section: "attendees",
    slug: "buying-a-ticket",
    title: "Buying a ticket",
    description:
      "Pick a ticket type, enter your details, and pay. Your seats are held while you do it, and the total is worked out for you.",
    order: 1,
    updatedAt: "2026-08-19",
  },
  {
    id: "attendees/paying-by-upi-and-what-the-utr-is",
    section: "attendees",
    slug: "paying-by-upi-and-what-the-utr-is",
    title: "Paying by UPI, and what a UTR is",
    description:
      "Some organizers collect payment straight into their own UPI account. You pay, then send them the reference number.",
    order: 2,
    updatedAt: "2026-12-04",
  },
  {
    id: "attendees/where-your-ticket-is",
    section: "attendees",
    slug: "where-your-ticket-is",
    title: "Where your ticket is, and how to keep it",
    description:
      "Your ticket is a link, and the link is the ticket. Screenshot the QR, save the link, and keep it to yourself.",
    order: 3,
    updatedAt: "2026-08-19",
  },
  {
    id: "attendees/passing-your-ticket-on",
    section: "attendees",
    slug: "passing-your-ticket-on",
    title: "Passing your ticket on",
    description:
      "Cannot make it? Offer your ticket to someone else. It stays yours and keeps working until they claim it.",
    order: 4,
    updatedAt: "2026-08-19",
  },
  {
    id: "attendees/getting-a-refund",
    section: "attendees",
    slug: "getting-a-refund",
    title: "Getting a refund",
    description:
      "Refunds are issued by the organizer, not by us. What to expect, and why you may be asked for your UPI id.",
    order: 5,
    updatedAt: "2026-12-04",
  },

  // ── At the door ─────────────────────────────────────────────────────────────
  {
    id: "door/install-the-scanner-and-sign-in",
    section: "door",
    slug: "install-the-scanner-and-sign-in",
    title: "Install the scanner and sign in",
    description:
      "Add the scanner to a phone's home screen and sign in with the event id and PIN. You need signal once, for this step only.",
    order: 1,
    updatedAt: "2026-08-19",
  },
  {
    id: "door/download-the-list-and-scan-offline",
    section: "door",
    slug: "download-the-list-and-scan-offline",
    title: "Download the list and scan offline",
    description:
      "Pull the attendee list while you have signal. After that the scanner works with no connection and syncs when it returns.",
    order: 2,
    updatedAt: "2026-12-09",
  },
  {
    id: "door/entry-vs-food-mode",
    section: "door",
    slug: "entry-vs-food-mode",
    title: "Entry and Food coupon modes",
    description:
      "One scanner, two jobs: checking people in at a door, and collecting meal coupons at a counter. Never both at once.",
    order: 3,
    updatedAt: "2026-12-09",
  },
  {
    id: "door/what-each-verdict-means",
    section: "door",
    slug: "what-each-verdict-means",
    title: "What each scan verdict means",
    description:
      "Green, amber and red on the scanner, what each refusal is actually telling you, and how to check someone in by hand.",
    order: 4,
    updatedAt: "2026-12-09",
  },
] as const satisfies readonly HelpArticleEntry[];

/**
 * The union every `HelpLink` is typed against. This is the whole point of the `as const` above:
 * a deleted or renamed article stops the build at each call site instead of shipping a 404.
 */
export type HelpArticleId = (typeof HELP_ARTICLES)[number]["id"];

/**
 * An article as it is actually inferred, with `id` still a literal.
 *
 * Distinct from `HelpArticleEntry`, which is the *authoring* constraint the `satisfies` above
 * checks against — its `id` is the loose `${HelpSectionId}/${string}` template, so annotating a
 * lookup as returning `HelpArticleEntry` would widen `id` straight back and defeat the union.
 * Everything that hands an article to a caller returns this one.
 */
export type HelpArticle = (typeof HELP_ARTICLES)[number];

export function getHelpSection(id: string): HelpSection | undefined {
  return HELP_SECTIONS.find((s) => s.id === id);
}

export function getHelpArticle(id: string): HelpArticle | undefined {
  return HELP_ARTICLES.find((a) => a.id === id);
}

/** Sorted by `order`, which is what the sidebar and prev/next both read. */
export function articlesInSection(
  section: HelpSectionId
): readonly HelpArticle[] {
  return HELP_ARTICLES.filter((a) => a.section === section).sort(
    (a, b) => a.order - b.order
  );
}

/**
 * Prev/next **within a section**, never across one. Walking off the end of "For organizers"
 * into "For attendees" would silently change who the reader is, which is the one thing the
 * three-track split exists to avoid.
 */
export function helpNeighbours(id: HelpArticleId): {
  prev?: HelpArticle;
  next?: HelpArticle;
} {
  const article = getHelpArticle(id);
  if (!article) return {};
  const siblings = articlesInSection(article.section);
  const i = siblings.findIndex((a) => a.id === id);
  return { prev: siblings[i - 1], next: siblings[i + 1] };
}

/**
 * Hub + three section indexes + every article, as absolute URLs for `sitemap.ts`.
 *
 * Absolute because `MetadataRoute.Sitemap` requires it, and built from `siteUrl()` so the host
 * cannot disagree with the canonical tags and the `/t/{token}` links in ticket emails.
 */
export function helpSitemapEntries(): {
  url: string;
  lastModified: string;
}[] {
  const base = siteUrl();
  // The section indexes are only as fresh as their freshest article; claiming otherwise in a
  // sitemap is a small lie that costs crawl budget.
  const sectionFreshness = (section: HelpSectionId) =>
    articlesInSection(section)
      .map((a) => a.updatedAt)
      .sort()
      .at(-1)!;

  const newest = HELP_ARTICLES.map((a) => a.updatedAt).sort().at(-1)!;

  return [
    { url: `${base}${HELP_ROOT}`, lastModified: newest },
    ...HELP_SECTIONS.map((s) => ({
      url: `${base}${helpSectionHref(s.id)}`,
      lastModified: sectionFreshness(s.id),
    })),
    ...HELP_ARTICLES.map((a) => ({
      url: `${base}${helpHref(a.id)}`,
      lastModified: a.updatedAt,
    })),
  ];
}
