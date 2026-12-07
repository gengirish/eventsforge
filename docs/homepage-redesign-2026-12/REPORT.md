# Homepage redesign — hand-over report (05/12/2026)

Branch `claude/eventsforge-homepage-redesign-k4wxen`, 14 commits on `master` (`f7152bb`).
**Not merged, not deployed.** Screenshots: `before-after-{320,390,768,1280}.jpg` in this folder.

## 1. Verification

| Check | Result |
|---|---|
| `npm run lint` / `npm run typecheck` | pass / pass |
| Unit (`vitest`, local Postgres 16, DB-gated suites included) | **61 files, 1457 passed** |
| E2E (`playwright --workers=1`, local Postgres) | **255 passed, 3 skipped, 0 failed** (258) |
| `npm run build` | pass |
| Horizontal overflow at 320 / 390 / 768 / 1280 | 0 / 0 / 0 / 0 (master: **52px at 320**) |
| CLS in-browser at all four widths | 0 |
| Text contrast (every visible text element, 390 + 1280) | 0 below AA; lowest 6.27:1 |
| Primary buttons in first viewport, all widths | 1 → `/sign-up` (master: 2) |
| "Sign in" occurrences | 1, header text link (master: 2) |

**Lighthouse mobile**, same machine, interleaved, 3 runs each, local prod build:

| | master | branch |
|---|---|---|
| LCP | 3.2 / 3.2 / 3.8 s | **3.0 / 3.0 / 3.0 s** |
| FCP | 1.4 s | **1.2 s** |
| CLS | 0 | 0 |
| Performance | 0.91 / 0.92 / 0.88 | 0.94 / 0.94 / 0.92 |
| Accessibility | 1.00 | 1.00 |
| Page weight | 431 KiB | **420 KiB** |

LCP element on both is the hero sub-paragraph (text), so the hero visual adds no image request.

## 2. Step summary

| Step | Commit | Outcome |
|---|---|---|
| tools | `beb7d7a`, `5198679` | `scripts/homepage/*` (see its README) |
| 1 Dead-marketplace signals | `9995e6f` | Stats card gone; "On sale now" renders only when ≥1 event is on sale (verified with a seeded event → links to a 200 event page) |
| 2 Hero visual | `4a70116` | CSS/SVG phone ticket + scanner verdict, labelled "Sample ticket · illustrative data" |
| 3 Outcomes + steps | `4ac10cd` | Sell / Register / Scan + Create, publish, scan |
| 4 Trust | `b47cb95` | 3 real facts; unverified ones are dev-only TODOs (unit-tested) |
| 5 Price | `8d9b13a` | One strip, in ₹ |
| 6 CTA hierarchy | `822d4e6` | "Create your event, free" everywhere; one secondary link |
| 7 Cities | `80fa6c0` | Removed; no footer city list |
| 8 Attendee path | `cf19180` | "Got a ticket?" → `/help/attendees` |
| 9 Segments | `07e7b15` | Treks / Marathons / Conferences / Workshops |
| 10 Mobile | `141411a` | Visual in first screen, sticky CTA, 320px overflow fixed |
| 11 Polish | `f1b3741` | One raised band, compact closing card |
| 12 Brand | `194a367` | One-word wordmark, new OG card, `og:image` on `/` |

## 3. Placeholders you must fill (`HOME_PENDING` in `src/lib/constants.ts`)

Each is `null` today and renders **nothing in production** (a dashed TODO in `next dev` only).

| Key | What I need | Where it shows |
|---|---|---|
| `supportContact` | Support email or WhatsApp number (email becomes a `mailto:`) | Trust section |
| `paidPlanPrice` | Price of the plan above Free, in ₹ | Pricing strip, after "ask us to move you to a larger plan" |
| `gstInvoices` | How GST / invoices are handled for organizers | Trust section |
| `organizerQuote` | `{ quote, name, event }`, with the organizer's approval | Trust section |

## 4. Every claim and its source

| Claim on the page | Source |
|---|---|
| ₹0 platform fee per ticket — **superseded 2026-12-06**: IntelliForge Razorpay was re-opened and carries a fee, so the page now reads "platform fee on Direct UPI and your own Razorpay account" (`HOME_PRICING.platformFeeLabel`) | `help/organizers/choosing-how-buyers-pay.mdx:111` "No platform fee is charged on either rail"; CLAUDE.md "GATEWAY is retired" — both since rewritten |
| Free plan: 1 live event, up to 100 seats | `PLAN_LIMITS.FREE` (rendered from it, not retyped); `ticket-types-and-capacity.mdx` "On the Free plan" |
| No gateway charge on Direct UPI — buyers pay you directly | `choosing-how-buyers-pay.mdx` ("nobody takes a cut") |
| Bigger events: ask us to move you to a larger plan | `plan-limits.ts` `UPGRADE_HINT` |
| Ticket types with own price, capacity, sales window | `TicketType.pricePaise / quantityTotal / salesStartAt / salesEndAt` |
| Buyers pay by UPI to your own UPI ID; you confirm each payment | `getting-paid-to-your-upi-id.mdx`, `verifying-a-upi-payment.mdx` |
| Free tickets skip payment entirely | `markOrderPaid` reason `FREE`; `upi.spec.ts` "a free ticket … skips the rail entirely" |
| Promo codes with usage caps | `PromoCode.maxRedemptions`; `promo-codes.mdx` |
| Your money never passes through us / Paid straight to you | `when-you-get-paid.mdx` ("never passes through us at any point") |
| Custom questions: short answers, choices, dates, phone, checkboxes | Prisma `FieldType` |
| Once per order or for every ticket / answers per attendee | `FieldScope PER_ORDER / PER_TICKET` |
| Required or optional | `RegistrationField.required` |
| Export the attendee list as CSV | `the-attendee-list.mdx`, `api/events/[id]/attendees/export` |
| Scanner in phone's browser, door PIN, nothing to install, no staff accounts | `door/install-the-scanner-and-sign-in.mdx` |
| Works offline, then syncs | `door/download-the-list-and-scan-offline.mdx` |
| Second scan of a ticket is caught | Check-in conditional UPDATE (CLAUDE.md "Check-in"); `door/what-each-verdict-means.mdx` |
| Signed QR; scanner only recognises issued tickets | CLAUDE.md "Check-in" + "The PWA and the door scanner" |
| You set the refund policy and decide each request | `attendees/getting-a-refund.mdx` |
| A refunded ticket stops working at the door; refund recorded on the order | `getting-a-refund.mdx`; `Order.refundedPaise` |
| Event + first ticket type on one screen; own page and link | `create-and-publish-an-event.mdx` (event composer) |
| Set a door PIN, hand volunteers the scanner link | `setting-the-door-pin.mdx` |
| Age limits per category checked against date of birth on race day | `TicketType.minAgeYears`, measured at `Event.startsAt` (`eligibility.test.ts`) |
| T-shirt sizes with approximate caps | `RegistrationField.optionLimits` ("approximate") |
| Every segment-card field | Prisma `FieldType` / `FieldSemantic`, labels from `src/lib/field-type-labels.ts` (shared with the form builder) |
| Scanner mockup text ("Let them in", "N on the list · Offline") | `src/components/scan/scanner-screen.tsx`, `scan-mode.ts` |

**Deliberately not claimed:** Razorpay / cards (Connect rail has carried no real payment), GST,
invoices, payout timing beyond UPI, any count, customer or testimonial.

## 5. Old names and hard-coded URLs (listed, not changed)

`Events Forge` (two words): **0** hits in served HTML, even tag-stripped. Remaining source hits are
the explanatory comment in `wordmark.tsx` and the detector regex in `scripts/homepage/shoot.mjs`.

Still split as `Events<span>Forge</span>` (could read as two words to tag-stripping readers):
- `src/components/scan/scanner-login.tsx:210` — scanner; left untouched per your ground rules.
- `src/lib/email-shell.ts:83` — ticket email header. Email clients cannot do the gradient
  technique; options are a hosted PNG wordmark with `alt="EventsForge"` or a single colour. Your call.

`eventsforge.intelliforge.tech`:

| File | Reason it remains |
|---|---|
| `next.config.ts:37` | Comment explaining the host is still attached and redirected — accurate |
| `src/app/error.tsx:16`, `src/lib/safe-metadata.ts:12` | Comments quoting the 2026-08-20 incident's real error text — historical |
| `src/components/public/venue-map.tsx:24` | Comment example of the `strict-origin` referrer — update when convenient |
| `src/lib/agentmail.ts:19`, `.env.example:42` | `contact@intelliforge.tech` example sender address (not the old host) |
| `tests/unit/email-transfer-offer.test.ts:17` | Fixture URL; value irrelevant to the assertion |
| `BETA-TESTING.md:6` | "Live site:" link — **stale, should become www.eventsforge.app** |
| `docs/PRODUCT_FEATURES.md` (24 links) | Help links — **stale, should become www.eventsforge.app** |
| `PLAN-SETTLEMENT.md:499,576` | Historical runbook of calls made at the time |

`public/og-default.png` carried the old host in its pixels; it is regenerated (now
`eventsforge.app`) by `scripts/build-og-image.mjs`, which is now its source.

## 6. Pre-existing bugs found and fixed on the way

1. **No `og:image` on `/`.** `page.tsx` declared `openGraph` without `images`, and Next replaces
   the object per route — every link preview of the bare domain was imageless.
2. **52px horizontal scroll at 320px**, from the hero's unclipped decorative bloom.
3. **The stray "Events Forge"** was the wordmark's `<span>` boundary read as a space.

## 7. Judgement calls and things I was unsure about

- **Header CTA on `/` is an outline button** and hides on phones (the sticky bar takes over). You
  asked for both "keep the header primary" and "one primary per viewport at 1280"; this is the
  only way to satisfy the second. Other public pages keep it primary.
- **Scanner mockup** says "Let them in · 500 on the list", not "Valid, entry 142/500": the real
  scanner has no entry counter.
- **"First scroll" at 390px**: headline, CTA and the visual are in the first screen (visual's last
  31px below the fold); the first outcome block starts at 1222px, inside one scroll.
- **"Free" in the CTA** relies on the Free plan existing; its limits are stated in the strip.
- **Lighter section** is the raised navy `--surface` band, not a light theme (DESIGN.md is
  dark-only). Say if you want a true light band and I will amend DESIGN.md with it.
- **Footer "For attendees" is relabelled "Got a ticket?"** (same link).
- **The header on other pages wraps to two rows at 320px** rather than overflow (the new label is
  longer than "Get started").
- **Environment**: local Postgres 16 (no Docker daemon here; CI uses 17). The live site was not
  reachable from this sandbox, so "before" is `master` built locally, not production.
- **Google Fonts fetches flaked** in this sandbox during builds and once in `next dev`; reruns
  passed. Not related to these changes.
- `CLAUDE.md`'s table of `/` and the E2E-gaps note were not edited; `field-builder.spec.ts` and
  `attendees.spec.ts`, recorded there as failing on 31/08, **passed** in this run.
