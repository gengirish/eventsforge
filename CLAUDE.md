# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> - **What to build and why** → [BLUEPRINT.md](BLUEPRINT.md)
> - **Who builds it, in what order, and what runs in parallel** → [BUILD-PLAN.md](BUILD-PLAN.md)
> - **The visual contract** → [DESIGN.md](DESIGN.md)
> - **Subagent roles and their hard constraints** → [.claude/agents/](.claude/agents/)
>
> Before dispatching parallel subagents, read BUILD-PLAN.md §0 and §1 — agents are
> partitioned by file ownership, and `prisma/` has exactly one writer.

## What exists

The money path is built end to end on **two rails**: discovery → event page → hold →
(Razorpay **or** the organizer's own UPI VPA) → mint → signed QR → wallet page → email. Landed
under `src/`:

| Area | Files |
|---|---|
| Inventory, checkout, promo, fees | `src/lib/{inventory,checkout,promo}.ts` |
| Payment surface | `api/checkout/{hold,confirm}`, `api/webhooks/razorpay` |
| Checkout review + consent | `order-summary.tsx`, the `review` step in `checkout-form.tsx`, `api/checkout/release` → `releaseCheckoutHold()` — itemised server-side charges and an unticked consent box before Razorpay opens; a quantity change releases the old order (binding: `orderId` **and** `razorpayOrderId`) and re-holds, never re-prices in the browser |
| Direct UPI rail | `src/lib/upi.ts`, `api/checkout/claim`, `api/orders/[id]/{verify,reject}-payment`, `upi-checkout-panel.tsx`, `upi-verify-panel.tsx` |
| Org / event / tier / field CRUD | `api/org/*`, `api/events/*` |
| Tickets & delivery | `src/lib/{tickets,ticket-delivery,notifications,agentmail}.ts`, `/t/[token]` |
| Labelled QR image | `src/lib/qr-label/`, `scripts/build-label-fonts.mjs`, `assets/fonts/` |
| Check-in API | `api/scan/[eventId]/auth`, `api/tickets/[id]/checkin`, `api/events/[id]/scanner-pin` |
| Door scanner PWA | `manifest.ts`, `public/sw.js`, `/scan`, `/scan/[eventId]`, `src/lib/{scanner-store,scan-resolve}.ts`, `src/components/scan/*` — see `docs/scanner/HANDOVER.md` |
| Refund engine | `src/lib/refunds.ts`, `api/refunds/*`, `api/cron/drain-refunds`, `refund.*` webhook events |
| Offline refund destination | `api/refunds/[id]/{request-vpa,payout}`, `api/refund-claim`, `/refund/[token]`, `refund-vpa-form.tsx` |
| Refund + order UI | `/dashboard/orders`, `/dashboard/orders/[id]`, `refund-panel.tsx` |
| Ticket transfer | `src/lib/transfers.ts`, `api/transfers/*`, `api/tickets/[id]/transfer`, `/transfer/[claimToken]`, `transfer-panel.tsx`, `ticket-transfer.tsx` |
| Payment receipt | `src/lib/receipts.ts`, `/receipt/[token]`, `Order.receiptToken`, `print-button.tsx` — see "Payment receipt" |
| Delivery resend | `api/orders/[id]/resend`, `delivery-panel.tsx`, `resend-button.tsx` |
| Manual WhatsApp forward | `src/lib/{whatsapp-share,whatsapp-forward}.ts`, `api/orders/[id]/whatsapp-forward`, `whatsapp-share-link.tsx`, `whatsapp-forward-button.tsx` |
| Order search | `/dashboard/orders?q=&status=&delivery=&eventId=`, `order-filters.tsx` |
| Attendee manifest | `src/lib/attendees.ts`, `api/events/[id]/attendees/export`, `/dashboard/events/[id]/attendees`, `attendee-table.tsx`, `attendee-filters.tsx` |
| Registration form builder | `field-editor.tsx` (the screen for the long-existing `api/events/[id]/fields`) |
| Promo code CRUD | `api/events/[id]/promos`, `promo-editor.tsx` |
| Markdown descriptions | `src/components/public/markdown.tsx` |
| Tier groups | `TicketType.groupName` / `groupSortOrder`, grouped `tier-picker.tsx` |
| Field semantics | `RegistrationField.semantic` (`FieldSemantic`), advisory only |
| Transfer switch | `Event.transfersEnabled`, guarded in `initiateTransfer()` |
| Attendee group link | `Event.attendeeGroupUrl` — ticket holders only: `/t/[token]`, ticket email, WhatsApp forward; never `/e/[slug]` |
| Registration deadline | `Event.registrationClosesAt`, guarded in `takeHold()` |
| Age floors | `TicketType.minAgeYears`, checked in `validateSubmission()` |
| Approximate option caps | `RegistrationField.optionLimits`, counted at validation |
| Settlement ledger | `src/lib/settlements.ts`, `api/admin/settlements[/settle]`, `api/org/settlements`, `settlement-list.tsx`, `/dashboard/billing` |
| Platform-operator guard | `requireAdminSecret()` in `src/lib/auth.ts` — the first `/api/admin/*` guard |
| Razorpay Connect rail (**built, not yet proven with money**) | `src/lib/{secret-box,razorpay-oauth,razorpay-connect,razorpay-webhook-events}.ts`, `api/org/razorpay/{connect,callback}`, `DELETE api/org/razorpay`, `api/webhooks/razorpay-partner`, `razorpay-connect-card.tsx` — see below |
| Manifest | `api/events/[id]/manifest`, `.../manifest/delta` — signed, `ISSUED` only; delta carries revocations **and renames** |
| External imports | `scripts/import-registrations.ts`, the `/invite` skill |
| Comp invites | `src/lib/invites.ts`, `api/events/[id]/invites`, `invite-panel.tsx`, `TicketType.inviteOnly` |
| Branding image upload | `src/lib/blob.ts`, `api/org/{logo,event-banner}`, `image-upload-field.tsx` |
| Registration file answers | `src/lib/{blob,registration-uploads,upload-origin}.ts`, `api/checkout/upload`, `api/orders/[id]/files/[fieldId]` |
| Public + dashboard UI | `/`, `/e/[slug]`, `/o/[orgSlug]`, `/dashboard/*` |
| Event composer | `/dashboard/events/new`, `event-composer.tsx`, `composer-parts.tsx`, `use-map-pin.ts` |
| Help centre | `/help/*`, `src/content/help/**`, `src/lib/help/{registry,links,verdicts}.ts`, `src/components/help/**` |
| Discovery metadata | `src/app/sitemap.ts` + `src/lib/sitemap-entries.ts` (listed `/e/*` and `/o/*` from the DB, hourly, falls back to static on an outage), `src/app/robots.ts`, `/llms.txt` (`src/lib/llms-txt.ts`, generated from the help registry — help-content rules apply), JSON-LD in `src/components/public/jsonld.ts` (`Event`, `TechArticle`, `BreadcrumbList`, site `Organization`/`WebSite` on `/`, organizer `Organization` on `/o/[orgSlug]` — never invent `sameAs` or a `SearchAction`) |
| Organization plans | `Organization.plan` (`OrgPlan`), `Organization.planOverrides`, `src/lib/{plan-limits,plans}.ts`, `api/admin/orgs/{plan,limits}`, `src/app/api/_plan.ts`, plan card on `/dashboard/billing` — see below |
| Unlisted events | `Event.hiddenFromPublic` — off `/` and `/o/[orgSlug]`, `noindex` on `/e/[slug]`, **still sells by link**; `listing-toggle.tsx` |
| Org slug rename | `OrgSlugHistory`, `src/lib/org-slug.ts`, `PUT /api/org/slug` (OWNER), `org-slug-card.tsx`; `/o/<old>` 308s to the current slug, a retired slug is **never reused, by anyone** (a cached 308 back to it would loop); bootstrap checks it too |
| Platform fee config | `PlatformSetting`, nullable `Organization.platformFee*` overrides, `src/lib/platform-fees.ts`, `api/admin/fees`, `gateway-fee-text.ts` — see below |
| Operator console | `/admin`, `src/components/admin/*`, `src/lib/{operators,operator-log,admin-console}.ts`, `OperatorAction`, `api/admin/{orgs,orgs/[id],actions}` — see below |
| GST | `PlatformSetting.{ticketGstBps,feeGstBps}`, nullable `Organization.{ticketGstBps,feeGstBps}`, `Order.{ticketGst,feeGst}{Paise,BpsSnapshot}`, `src/lib/{platform-gst,gst-rules}.ts`, `api/admin/gst`, `price-breakdown.tsx`, the GST rows in `order-summary.tsx` / `QuoteSummary`, `gst-panel.tsx` — see below |
| WhatsApp switches | `PlatformSetting.whatsappEnabled`, `Organization.{whatsappEnabled,whatsappBlocked}`, `src/lib/whatsapp-switch{,-rules}.ts`, `api/admin/whatsapp`, `whatsapp-switch-panel.tsx`, the WhatsApp card in `org-form.tsx` — see below |
| Order attribution | `Order.{utmSource,utmMedium,utmCampaign,utmContent,utmTerm,referrerHost}`, `src/lib/{attribution,attribution-report}.ts`, `attribution-capture.tsx` (on `/e/[slug]` and `/o/[orgSlug]` only), `source-breakdown-card.tsx`, `/dashboard/orders?source=&content=&paid=1` — captured **in the browser** (never `searchParams`: `/e/[slug]` is ISR), advisory (a malformed value is dropped, never a 400), NULL on invites/imports. **Migrate `20261213120000_order_attribution` before the deploy.** [PLAN-ORDER-ATTRIBUTION.md](PLAN-ORDER-ATTRIBUTION.md) |

Both halves are proven in production, not merely built:

- A real payment has been through the whole chain: hold → Razorpay → HMAC webhook → mint →
  signed QR → emailed ticket link.
- **A real gateway order has been settled to an organizer** (2026-08-29): batch `ST-4C2UH8` cut
  against `pay_TVcCHAc7BCUC7J` for a net of ₹24.05, then marked paid against a UTR. A replayed
  cut answered `NOTHING_TO_SETTLE` and a replayed settle answered `alreadySettled`, so the
  step-3 claim guard and the settle replay path are both observed, not merely tested. **The
  carry-forward is not** — one batch with no refunds cannot exercise D3, which first misbehaves
  on the second batch. PLAN-SETTLEMENT.md "Track V" is that test.
- **A real ₹3 has gone to an organizer's own VPA and come back as a ticket** (2026-08-18):
  QR scanned in a real UPI app → UTR typed in → organizer verified from the dashboard → ticket
  minted and the email delivered nine seconds later. IntelliForge's merchant account was never
  involved. That run is also the only proof that a real UPI app parses `buildUpiIntentUri()`
  output and pre-fills the right amount against the right handle — no test in this repo can
  establish it, for the same reason the scanner needed a camera.
- **A real phone has scanned a real printed ticket at `/scan/[eventId]`** (2026-08-05). That
  closed the last link nothing else could substitute for — every earlier check ran in headless
  Chromium, which has no camera. The bug it would have missed is worth remembering: the
  manifest ships a *truncated* 24-char HMAC and a QR carries the full 43-char digest, and the
  scanner compared them with `!==`, so it refused **every genuine ticket**. Its unit test
  passed throughout, because the fixture used the same string on both sides.

### `GATEWAY` — retired 2026-12-04, re-opened 2026-12-06, live in production 2026-12-07

Three rails are live choices for a new event: `UPI_VPA`, `GATEWAY` (IntelliForge's own Razorpay
merchant account, labelled **IntelliForge Razorpay** — `GATEWAY_LABELS` in `src/lib/constants.ts`)
and `RAZORPAY_CONNECT`. Every plan may choose `GATEWAY`.

For two days it was not. The owner retired it on 2026-12-04 (migration
`20261204120000_retire_gateway_rail` moved every `GATEWAY` event and org default to `UPI_VPA`, except
published "stragglers" whose org had no collection VPA), and every write path answered 409
`GATEWAY_RETIRED`. On 2026-12-06 the owner re-opened it; the refusals, the code and the
edit-form "retired" alert are gone, and a duplicated `GATEWAY` event now stays on `GATEWAY`. **The
data migration was not reversed**: events and org defaults it moved stay on `UPI_VPA` until an
organizer switches them back. `scripts/retire-gateway.mjs` is history; do not run `--execute`.

**Production rollout, 2026-12-07.** The re-open first merged into `fix/qa-2026-12-05` (PR #14),
which never reached `master`, so it was not live until it was ported as PR #21 (`53d9549`). The order
was **deploy first, migrate second**: the deploy went Ready at 11:38 UTC and
`20261207120000_platform_fee_settings` was applied right after it, at 11:38:25. The reverse order
breaks every paid checkout, because the old code throws on a NULL `platformFeeBps`. State after it:

- `PlatformSetting` = 300 bps + 300 paise. 14 of 17 orgs inherit it. Three kept self-set overrides
  from the OWNER-editable days: `aquila` 0/0 (its gateway events pay **no** platform fee),
  `federal-bank-gunners` 0 bps + ₹1, `outskill-hyderabad` 200 bps + ₹3. Clear one with
  `POST /api/admin/fees {scope:"ORG",orgSlug,inherit:true}` if it should not stand.
- The events the retirement migration moved stay on `UPI_VPA` (not reversed); new events have
  chosen `GATEWAY` since.
- **The Razorpay dashboard webhook must name `https://www.eventsforge.app/api/webhooks/razorpay`.**
  `eventsforge.intelliforge.tech` now 308s to `www`, and Razorpay does not follow redirects. A
  webhook pointing at the old host fails every delivery, leaving only `/confirm` and the **daily**
  `recoverPayments()` sweep. That is up to 24 hours paid-with-no-ticket.
- **Re-proven with money, 2026-12-07 → 12-09.** First real purchase after the re-open:
  `EF-7QFYQQ` / `pay_U9EUdruYGEOjyA`, 2026-12-07 17:05 UTC. By 2026-12-09, six paid gateway orders
  across two orgs, every one delivered. Every `payment.captured` / `payment.failed` webhook landed
  on the `www` host and processed in ≤ 11 s. The new fee resolver charged the inherited 300 bps +
  ₹3 (e.g. `EF-8MR28Z`: ₹10 net → ₹13.30 total). The webhook host and the fee path are proven, not
  merely built.
- **An `ACKNOWLEDGED: ORDER_NOT_FOUND` row on this account is usually bootcamp, not us.**
  The merchant account is shared with intelliforge-bootcamp, so its payments reach this webhook too.
  On 2026-12-07 04:01 UTC, a ₹4,999 capture (`pay_U918jNgTKNTM5f`, = `SPRINT_PRICE_IN_PAISE`) was
  acknowledged with no order. That is the designed outcome ("A payment we can never match is
  acknowledged") and needs no refund from here.

**A stale local Prisma client fakes a migration failure.** Run against production from the main
checkout, `verify-constraints.mjs` reported "a new org inherits the platform rate — 300/300". The
database had no default; the checkout's `node_modules/.prisma/client` was still generated from the
old `@default(300)` schema, and Prisma writes client-side defaults into the INSERT. Run
`npx prisma generate` after switching to a branch with schema changes, *before* reading a check
like that as a production fault. Vercel builds generate their own client, so this never reaches
production.

What carried through the retirement unchanged, and still must: `/hold` never refused the rail, and
every gateway path — platform webhook, confirm, refunds, settlement, reconcile — kept running.
Moving an **already-published** event onto UPI requires a collection VPA, like publishing one
(`enteringUpiRail`); that check was added during the retirement and stays.

### The platform fee — operator-set, platform rate plus org override (2026-12-06)

**Only `GATEWAY` charges a platform fee** (`computeOrderMoney()`'s allowlist of one, below). Its rate
is configured at two levels, by the platform operator only:

```
PlatformSetting.gatewayFeeBps / gatewayFeeFlatPaise    the platform rate — ONE row, id = 'default'
Organization.platformFeeBps / platformFeeFlatPaise     nullable OVERRIDE; NULL = use the platform rate
```

`src/lib/platform-fees.ts` is **the one definition of the effective rate**: `feeRateForOrder()` prices
checkout (and reads the platform row only for a `GATEWAY` order on an inheriting org, so UPI and
Connect checkouts cost no extra query), `resolveGatewayFee()` / `loadGatewayFee()` feed the OWNER-only
`OrgFinanceDto.gatewayFee` that Settings and Billing render read-only through
`gateway-fee-text.ts`. Do not read the raw columns anywhere else — they are nullable now, and a
second resolver is how Billing ends up quoting a rate checkout does not charge.

- **Written through `POST /api/admin/fees` only** (`requireOperator()` — the secret or an allowlisted
  operator, from curl or `/admin`), bodies
  `{scope:"PLATFORM",bps,flatPaise}`, `{scope:"ORG",orgSlug|orgId,bps,flatPaise}` and
  `{scope:"ORG",…,inherit:true}`; `GET /api/admin/fees[?orgSlug=]` reads. `PUT /api/org` refuses any
  body naming either fee field with 403 `FEE_OPERATOR_ONLY` and writes nothing — refused out loud,
  not stripped, because a 200 would read as "saved". `feeBearer` stays the OWNER's choice.
- **An override is a pair.** `Organization_fee_override_complete` CHECKs both-NULL-or-both-set, and
  `resolveGatewayFee()` treats a half-set row as inheriting rather than inventing a mixed rate.
- **Bounds are in SQL and Zod alike**: 0..2500 bps, 0..10000 paise (`PlatformSetting_fee_bounds`,
  `Organization_fee_override_bounds`, `feeSetSchema`). `MAX_FEE_*` live in `validations.ts` so that
  client-safe module never imports the Prisma-backed one.
- **The migration moved no effective rate.** It seeded the platform row at 300/300 and cleared only
  orgs sitting on exactly 300/300 to NULL; any other pair (0/0 included) became an override.
- **A missing singleton row falls back to `SEEDED_PLATFORM_FEE` and logs**, rather than refusing a
  sale. The admin POST upserts, so it also repairs the row.
- `verify-constraints.mjs` asserts all four CHECKs, the singleton, and a new org inheriting.
- Help articles never quote a rate (the existing rule) — they point at the Billing page.

### The operator console — `/admin` (2026-12-10)

The platform operator's screen for what used to be curl-only: org plans and limit overrides, the
platform rate and org fee overrides, the settlement queue (cut + mark paid), and a read-only view of
WhatsApp notifications across every org. Every `/api/admin/*` write route is shared by the console
and curl; nothing the console does has a second implementation.

- **Two ways in, one guard — `requireOperator(req)`** (`src/lib/operators.ts`). A request carrying an
  `Authorization` header is judged by `requireAdminSecret()` alone and **never falls through to the
  cookie**, so a wrong secret is a 401 even from a signed-in operator's browser. Otherwise the Clerk
  user must be on `OPERATOR_CLERK_USER_IDS` — empty or unset refuses everyone (fails closed, like
  `ADMIN_SECRET`). This is a **platform** allowlist, not an `AdminRole`: an OWNER of any org is
  refused (403 `NOT_OPERATOR`), for the reason `requireAdminSecret()` exists at all. Cookie writes
  also pass `originAllowed()`, because a cookie is what a cross-site form would ride on.
- **`/admin` decides on the server.** Signed out → `/sign-in`; signed in but not listed → a dead
  end showing the Clerk id to add; listed → the client console. The page is `noindex`, disallowed in
  `robots.ts`, and protected in middleware — but authorization is still the guard on every route.
- **Every write asks why and is logged.** A Clerk caller must give a `reason` (≥ 5 chars); the
  secret may omit it (curl users predate the field). `OperatorAction` records kind, actor
  (`CLERK` + user id + email, or `ADMIN_SECRET` with no person — `OperatorAction_actor_complete`
  CHECKs it), org, reason and the before/after values. **No row for a no-op** (restating a rate,
  an empty patch). `orgId` is `ON DELETE SET NULL` with `orgSlug` snapshotted, so deleting an org
  keeps its history readable.
- **The log row is in the write's transaction — except settlements.** Plan, limits and fee writes
  commit their log row atomically. A settlement cut logs **after** its commit, because the cut
  transaction is the D3 claim sequence ("Settlement" above) and widening it is not worth an audit
  row; a crash between the two loses a log line, never a batch.
- **State is the URL** (`?tab=&q=&plan=&custom=&page=&org=`), so a view can be pasted to another
  operator. The org panel is a sheet below `xl`.

Rollout order matters: **migrate `20261210120000_operator_actions` before the deploy** (the
routes insert into `OperatorAction`; the old code never reads it), then set
`OPERATOR_CLERK_USER_IDS` in Vercel and redeploy. Tests: `tests/unit/operator-console.test.ts`,
`admin-format.test.ts`, `tests/e2e/admin-console.spec.ts`; the e2e server's allowlist is
`E2E_OPERATOR_CLERK_ID` in `playwright.config.ts`.

### GST — two taxes, platform rates plus org overrides (2026-12-09)

Owner's decision: GST is **added on top** of the price, as **two separate taxes with two owners**,
and the buyer sees the itemised total before any seat is held.

```
ticketGst = roundHalfUp((subtotal − discount) × ticketGstBps / 10000)   the ORGANIZER's tax
feeGst    = roundHalfUp(platformFee × feeGstBps / 10000)                 IntelliForge's tax
total     = net + ticketGst + (feeBearer === BUYER ? platformFee + feeGst : 0)
```

- **Ticket GST is charged on every rail** and always paid by the buyer. On `GATEWAY` it is paid out
  to the organizer inside settlement gross (`organizerNetPaise()` does not subtract it); on
  `UPI_VPA` / `RAZORPAY_CONNECT` the buyer pays it straight to the organizer.
- **Fee GST travels with the fee.** No fee (any non-`GATEWAY` rail) means no fee GST. Under
  `ORGANIZER` bearing it is deducted from the organizer's net beside the fee
  (`Settlement.feeGstPaise`). A refund returns it with the fee — `Refund.feePortionPaise` and
  `fee.chargedPaise` mean "fee **plus its GST**"; ticket GST is allocated across tickets pro rata.
- **`FeeSettings.ticketGstBps` / `feeGstBps` are required, with no default** — the `paymentMode`
  lesson. A mocked org row that omits them makes `computeOrderMoney()` throw rather than price
  without tax, which is how `upi-hold-ttl.test.ts` surfaced it. Fixtures state both.
- **`src/lib/platform-gst.ts` + `gst-rules.ts` are the one definition of the effective rates.**
  The two override columns are **independent** (not a pair like the fee override): the realistic
  override is "not GST-registered: tickets 0" while fee GST keeps following the platform.
- **Written by the operator only** — `POST /api/admin/gst` (`requireOperator()`), shapes
  `{scope:"PLATFORM",ticketGstBps,feeGstBps}` and `{scope:"ORG",orgSlug|orgId,ticketGstBps?,feeGstBps?}`
  (a number overrides, `null` inherits, absent leaves alone). Logged as `PLATFORM_GST_SET` /
  `ORG_GST_SET`. `PUT /api/org` refuses both fields with 403 `GST_OPERATOR_ONLY`. In `/admin`: the
  Fees tab (platform rates) and the org panel (overrides).
- **Snapshotted per order** (`ticketGstPaise`, `ticketGstBpsSnapshot`, `feeGstPaise`,
  `feeGstBpsSnapshot`); a bps snapshot is 0 where nothing was charged. Change rates between sales.
- **The live quote and the hold run one function.** `priceCart()` in `checkout.ts` resolves the
  fee rate and the GST rates together and prices both `createPendingOrder()` and `quoteOrder()`
  (`POST /api/checkout/quote`, which writes nothing and holds nothing). GST is shown on every
  buyer-facing summary, each from a server answer and none adding anything up: `PriceBreakdown`
  under the tier picker, `QuoteSummary` on the checkout form, and `OrderSummary` on the Razorpay
  review step (the hold's own money). `PRICING_ORG_SELECT` is the org select both callers spread,
  so a GST column cannot be missing from one of them.
- Bounds 0..4000 bps (the 40% slab) in SQL (`PlatformSetting_gst_bounds`,
  `Organization_gst_override_bounds`) and Zod (`MAX_GST_BPS`); `Order_gst_nonnegative`.
  `verify-constraints.mjs` asserts all three. A missing `PlatformSetting` row reads as **0 / 0**.

Rollout: **migrate `20261212120000_platform_gst` before the deploy** (additive; the new code reads the
`PlatformSetting` GST columns on every checkout). Both rates are seeded at **0**, so the deploy moves
no price — GST starts when the operator sets it in `/admin`. Tests: `tests/unit/gst.test.ts`, the
GST cases in `checkout.test.ts` (DB-gated: quote ≡ hold, snapshot, full refund) and
`settlements.test.ts`.

### WhatsApp switches — platform, operator block, organizer (2026-12-09)

Whether an Omnly WhatsApp message is sent is four gates, **all** of which must be open.
`resolveWhatsAppSwitch()` (`src/lib/whatsapp-switch-rules.ts`, pure, client-safe) is the rule and
`loadWhatsAppSwitch()` (`src/lib/whatsapp-switch.ts`) the only reader — do not read the columns
anywhere else:

```
DEPLOYMENT  WHATSAPP_NOTIFICATIONS_ENABLED env     the ceiling; on in production since 2026-12-07
PLATFORM    PlatformSetting.whatsappEnabled        operator, /admin WhatsApp tab; default true
BLOCKED     Organization.whatsappBlocked           operator, /admin org panel; default false
ORGANIZER   Organization.whatsappEnabled           OWNER, Settings → WhatsApp; default FALSE
```

- **Opt-in per organization** (owner's decision): the migration left every existing org at
  `whatsappEnabled = false`, so **after the deploy no org sends WhatsApp until its owner ticks the
  box**. Organizer new-booking alerts obey the same switch. Email is unaffected.
- **The operator cannot turn an org on** — only block it. `whatsappBlocked` is a separate column so
  the owner's next save cannot undo it, and lifting the block returns the org to the owner's choice.
  `PUT /api/org` refuses a body naming `whatsappBlocked` with 403 `WHATSAPP_OPERATOR_ONLY`, out loud
  like `FEE_OPERATOR_ONLY`.
- **Checked at enqueue and again per row at dispatch** (the outbox's rule 3, widened from the env
  flag), so switching any gate off stops what is already queued; a due row found while off is
  `SKIPPED_DISABLED` with `WHATSAPP_OFF_REASON[gate]` — organizer-readable, never an env var name.
  The dispatcher memoises the switches per run (`WhatsAppSwitchCache`). `notify()`'s hub path obeys
  them too, after its `NOT_CONFIGURED` guard.
- **A missing `PlatformSetting` row reads as off** (and logs) — the opposite of the fee fallback,
  because a missed WhatsApp costs less than a wrong one. `POST /api/admin/whatsapp` upserts.
- Operator writes are `POST /api/admin/whatsapp` `{scope:"PLATFORM",enabled}` /
  `{scope:"ORG",orgSlug|orgId,blocked}`, logged as `WHATSAPP_PLATFORM_SET` / `WHATSAPP_ORG_BLOCK_SET`.
- Fixtures state it: `seedOrg` defaults `whatsappEnabled: true` (like `plan: "PRO"`), and
  `whatsapp-outbox.test.ts` creates its org switched on. Tests drive the platform gate through the
  per-run cache, never by writing the shared `PlatformSetting` row.

Rollout: **migrate `20261211120000_whatsapp_switches` before the deploy** (additive; the new code
reads the columns on every enqueue). Tests: `whatsapp-switch.test.ts`, the switch cases in
`whatsapp-outbox.test.ts` / `operator-console.test.ts` / `gateway-rail.test.ts`, and
`tests/e2e/whatsapp-switches.spec.ts`.

### The third rail — `RAZORPAY_CONNECT` (built 2026-12-04, unproven)

[PLAN-RAZORPAY-CONNECT.md](PLAN-RAZORPAY-CONNECT.md) is the design and the record of every decision.
An organizer connects their **own** Razorpay account through IntelliForge's Technology Partner OAuth
app; orders are created in, paid into and refunded from that account with the host's token. Built,
reviewed adversarially, unit- and e2e-tested with every integration blank — and **no real payment has
crossed it**, because the partner app (plan step T0) does not exist yet. Treat it as the UPI rail was
before 2026-08-18: correct on paper. Rollout steps 1–5 in the plan are what changes that.

The rules a later edit must not break (each has a test that fails without it):

- **Only `GATEWAY` collects a platform fee** — `computeOrderMoney()` tests `=== "GATEWAY"`, never
  `!== "UPI_VPA"`, so any future rail is fee-free until somebody decides otherwise.
- **The rail is decided from `paymentModeSnapshot`, never from the `pay_` prefix.** A connected
  `pay_` id refunded with platform keys fails; `refundExecutorFor()` is the one definition.
- **`razorpayOrderId` and `razorpayAccountId` are written in one UPDATE** (`Order_connect_account`).
  The partner webhook and every refund match on the snapshotted account, so a host who reconnects a
  different account gets those older orders' refunds as offline liabilities, not as misdirected calls.
- **An acknowledged offline refund on a connected order is born `FAILED`**, so a later reconnect
  cannot auto-send money the organizer already returned by hand.
- **Every caller that knows money was captured passes `paymentCaptured: true` to `markOrderPaid()`**:
  a capture on a FAILED/CANCELLED order (a retry after `payment.failed`) is then recorded and refunded
  instead of dropped. This applies to `GATEWAY` too.
- **`WebhookEvent.error` starting `ACKNOWLEDGED: ` is never re-run**; any other unprocessed failure is
  re-claimed on Razorpay's retry (both webhooks share `ingestEvent()`).
- **Settlement is untouched** — its `= 'GATEWAY'` claim already excludes the rail, and a test proves it.
- **Token refresh is serialised by `SELECT … FOR UPDATE` on the connection row**; refresh tokens rotate,
  so two concurrent refreshes would lock the host out. A refresh response that carries both tokens is
  always stored, whatever else it omits.
- A test-mode connection is refused for sale and publish in production unless
  `ALLOW_TEST_RAZORPAY_IN_PROD=1`.

**The confirm route binds a payment to its order strictly** (fix `f74d2c6`, also shipped alone on
`fix/confirm-payment-binding`): only a Razorpay-rail order is confirmable, `razorpayOrderId` must match
exactly, a fetched payment must name the order, and the gateway's amount reaches `markOrderPaid()`.
Before it, any genuinely signed ₹1 platform payment confirmed any organizer's direct-UPI order.

**Not built at all — do not assume these exist when a doc comment names them:**
the `retry-delivery` and `mark-paid` endpoints `src/lib/checkout.ts` refers to by name; PDF
rendering; `/[city]` and `/[city]/[category]` discovery pages.

This used to read "every `/api/admin/*` route". That stopped being true on 2026-08-28, when the
settlement ledger shipped `POST /api/admin/settlements` and `.../settle` — the first two admin
routes in the product, and the first users of `requireAdminSecret()`. The two endpoints named
above are still absent; `/api/admin/*` as a whole is not.

`src/lib/whatsapp-hub.ts` was on that list until 2026-08-18 and is not any more — the client
exists and `deliverWhatsApp()` sends through it. **Built is not the same as reaching anyone:**
no `WHATSAPP_HUB_*` variable is set, so every hub send still answers `NOT_CONFIGURED`. The
manual rail below is the WhatsApp path that works today.

`retry-delivery` deserves a footnote: the *organizer-facing* half of it now exists as
`POST /api/orders/[id]/resend` (see "Delivery resend" below), so a failed send is recoverable
from the dashboard. The `ADMIN_SECRET`-gated route the comments name still does not.

### Function region — `sin1`, beside the database (2026-12-08)

`vercel.json` pins every function to **`sin1`** because Neon lives in **`ap-southeast-1`
(Singapore)**. Until 2026-12-08 there was no `regions` key, so functions ran in Vercel's default
`iad1` (Washington DC) and **every Prisma round trip crossed ~230 ms of ocean**. Measured from
India before the fix: a route making no query answered in ~0.35 s, one query ~0.58 s, two ~0.9–1.0 s,
and a dashboard page issuing a dozen sequential queries took several seconds. `x-vercel-id:
bom1::iad1::…` on any response is the tell: edge in Mumbai, compute in Virginia.

- **The function region must follow the database.** Move Neon and you move this line in the same
  change, or every query pays the distance again. `bom1` would sit nearer the buyers but ~60 ms
  from Singapore *per query*; the database is the chatty hop, so it wins.
- **Hobby allows exactly one region**, and that is all this needs. Do not add a second without
  Pro: like the cron schedule, a plan-incompatible `vercel.json` is refused at deploy time.

### Crons — two handlers, both daily on the same tick

**Restored 2026-08-27**, after being off entirely since 2026-08-21, and **cut from hourly to daily
on 2026-09-15.** `vercel.json` now holds exactly two entries, both `0 0 * * *` (05:30 IST):

```
/api/cron/reconcile-orders   0 0 * * *
/api/cron/drain-refunds      0 0 * * *
```

**Daily is forced by the plan, not chosen for the compute.** The Vercel team fell back to
**Hobby**, and Hobby refuses any schedule more frequent than once a day — not at run time, but at
deploy time: every push was rejected before it built ("Deployment failed", linking to cron
usage and pricing), so production silently stopped taking new commits. Going back to hourly
needs Pro restored first; changing `vercel.json` alone reintroduces the rejected deploy.

**`release-holds` is deliberately still unscheduled.** Its own route comment says why: the cron
is a *backstop*. `reapInline()` returns seats at the start of every `takeHold()` and every
`getAvailability()`, so what a schedule adds is bounded staleness on the dashboard numbers of
events nobody is currently browsing. It is the one handler whose absence costs nothing, so it
is the one that stays off.

**The same tick is not a coincidence — it is the rule.** Aligned wake windows leave a genuine
idle gap for the Neon compute to suspend in; staggered ones interleave into continuous uptime
and reproduce the outage below at a slower burn. INFRA-COST.md §2 puts numbers on it: ~67
compute-hours a month as scheduled, ~150 staggered across three periods, ~730 under the
per-minute cron that caused the outage (those figures were computed for the hourly schedule;
daily is lower still). Any cron added later goes on `0 0 * * *` too, or the reasoning here
stops holding.

**Daily is an expensive trade against recovery latency.** `recoverPayments()` has a 10-minute
grace and `retryDeliveries()` a 2-minute one, so those are floors on *eligibility*, not on how
long a buyer waits — at this cadence a lost webhook can leave somebody paid-with-no-ticket for
**up to 24 hours**, and a queued refund can wait as long to move. On a sale day, drive the sweep
by hand in between (below); if sales are regular, restoring Pro and hourly is the real fix.

The handlers all still check `Authorization: Bearer ${CRON_SECRET}`, and every one of them —
including the two unscheduled ones — can still be driven by hand.

#### Why it was ever switched off

The reason is the outage recorded under "When Postgres is gone". `release-holds` ran
`* * * * *`. Neon suspends a compute after ~5 minutes idle, so a cron every minute means it
never idles: the endpoint billed 24×7 against an allowance sized for a database that sleeps,
and on 2026-08-20 that allowance ran out mid-afternoon and took production down with it.
Three crons on three periods (1, 10, 15) is the same failure more slowly, because their wake
windows interleave into continuous uptime.

**The three handlers are not equally safe to leave unscheduled, and the difference is the
thing to know before shipping to a paying audience:**

- `release-holds` — **costs nothing.** Its own route comment says why: the cron is a
  *backstop*. `reapInline()` returns seats at the start of every `takeHold()` and every
  `getAvailability()`, so what the schedule added was bounded staleness on the dashboard
  numbers of events nobody is currently browsing. If it never fires again, no seat is lost.
- `drain-refunds` — **queued refunds stop moving.** A refund is still recorded, `Order.
  refundedPaise` is still bumped and the tickets are still voided, all in the transaction
  that queued it. What stops is the leg that actually sends money back to a buyer.
- `reconcile-orders` — **the dangerous one.** CLAUDE.md's own section below says it is "the
  only thing in the system that performs any of them", and unlike `release-holds` it has no
  inline primary path to fall back on. With no schedule, a lost Razorpay webhook stays lost
  and a failed ticket email stays unsent — a buyer who paid and cannot be admitted, with
  nothing watching. Both of its sweeps exist because that already happened once (2026-08-18
  and 2026-08-19).

That was a deliberate trade, not a cleanup: **the database staying up is worth more than
automatic recovery, right up until the moment somebody is selling tickets.** 2026-08-27 is that
moment — hence the two hourly entries above. `release-holds`, the only one of the three that
costs nothing to leave off, stayed off.

#### Running a sweep by hand

The handlers export `POST` for exactly this. Nothing about them changed:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" \
  https://www.eventsforge.app/api/cron/reconcile-orders
```

#### Adding a schedule

Two rules, both learned the expensive way:

- **Never `* * * * *` again.** That single line is what cost an afternoon of production.
- **Put every cron on the same tick** — today that tick is `0 0 * * *`. Aligned wake windows
  leave a genuine idle gap for the compute to suspend in; staggered ones overlap into
  continuous uptime and reproduce the bug at a slower burn rate.

`event-reminder` and `post-event` were scheduled against routes that **404 on every tick** and
have never had handlers. They were removed with the rest; do not restore them until the routes
exist.

### The reconcile sweep — `src/lib/reconcile.ts`

Four sweeps behind one handler, scheduled hourly since 2026-08-27 (see "Crons" above), and
**the only thing in the system that performs any of them**. Unlike `release-holds`, this one has
no inline primary path to fall back on: if it stops running, a lost webhook stays lost and a
failed ticket email stays unsent.

```
recoverPayments()  PENDING + razorpayOrderId, past a 10-min grace → ask Razorpay → markOrderPaid()
retryDeliveries()  PAID + deliveredAt IS NULL, past a 2-min grace → fulfillOrder()
auditUpiClaims()   PENDING + paymentClaimedAt older than 6h       → REPORTS ONLY, mints nothing
releaseAbandonedPromos()  PENDING + promoCodeId, hold expired >30m  → cancelPendingOrder()
```

Each of the three exists because of a specific production failure:

- **2026-08-18.** A UPI order took a real payment, its hold expired before anyone verified it, and
  the reaper returned the seats — money received against an order that could no longer mint. Found
  by hand, diagnosed by hand, rejected by hand. `auditUpiClaims()` raises that exact shape as
  `UPI_CLAIM_ORPHANED`, distinguished from a merely slow claim, because the two need different
  actions: one needs a refund, the other needs somebody to look at a bank app. The
  `@@index([orgId, status, paymentClaimedAt])` is what makes it cheap.
- **2026-08-27.** `redeemPromoCode()` claims a redemption when the PENDING order is written, and
  nothing gave it back when a buyer closed the tab: `reapExpiredHolds()` returns seats without
  touching the order, and the only caller of `releasePromoRedemption()` was the Razorpay
  `payment.failed` webhook, which fires only when somebody *starts* paying and fails. Seats came
  back, redemptions did not, so on a capped code every abandoned cart permanently shrank the
  supply — and `src/lib/promo.ts` claimed the opposite ("on the same paths that release the
  inventory hold"). `releaseAbandonedPromos()` is the compensation.

  **Its three refusals are the whole design**, and each is a way this sweep could become an
  incident rather than a fix:

  - **Only orders holding a redemption** (`promoCodeId: { not: null }`). Cancelling abandoned
    orders generally is a different decision — it changes what an organizer's order list shows —
    and must not ride in under this one.
  - **Only `PROMO_RELEASE_GRACE_MS` past the hold's own `expiresAt`**, never a fixed age. Gateway
    holds run 10 minutes and UPI holds up to 180, and `consumeHold()` accepts an
    expired-but-unreaped hold on purpose — so a just-lapsed hold may still be mid-payment. Cancel
    too early and `markOrderPaid()`'s `WHERE status = 'PENDING'` refuses the payment landing a
    second later: money taken, no ticket.
  - **Never a UPI order with `paymentClaimedAt` set.** That buyer has paid and is waiting on a
    human — the 2026-08-18 shape above. Cancelling drops them out of the very queue
    `auditUpiClaims()` exists to surface.

  The write is `cancelPendingOrder()`, already the one definition of "give this order's resources
  back": its conditional UPDATE means a payment in the same instant wins and the sweep no-ops,
  which is also what makes a second tick release nothing more.

- **2026-08-19.** An AgentMail platform outage (13:45 UTC, 3h06m) left three paid orders with
  minted tickets and no email. They sat undelivered for two and a half hours and were found only
  because somebody went looking for something else. `retryDeliveries()` is the answer.

Five rules the sweep may not break, each with a test in `tests/unit/reconcile.test.ts`:

- **It never releases a redemption a paid order really consumed.** See the promo refusals above;
  the counter is clamped at zero and the cancel is conditional, so neither a replay nor a race
  can hand out more discounts than a code's cap allows.

- **It never turns a claim into a ticket.** A cron that verified UPI claims would make that rail
  *type twelve digits, get in free*. Step 3 counts and reports and writes nothing — the mirror of
  `recordOfflinePayout()`, where recording a destination is explicitly not a refund. The test
  asserts the *absence* of work (still PENDING, no tickets, counter unmoved), not just the count.
- **Only `captured` counts.** An `authorized` payment is money held, not taken; minting on it
  gives a seat away against money that may never arrive.
- **It never mints.** Every recovery goes through `markOrderPaid()`, whose conditional claim
  UPDATE is the real guard. A tick racing the webhook it backs up resolves the way two webhook
  deliveries already do — one wins, the loser reports `alreadyPaid` and re-issues nothing.
- **It calls `fulfillOrder()`, never `resendOrderDelivery()`.** The human Resend button stamps
  `resendAt` to *change* the body and defeat the AgentMail idempotency key. The automatic retry
  must not: a failed send never consumed its key, so an identical body goes through — while on a
  *partial* failure the holders who already received their tickets are protected by that same key
  from getting a fresh copy every fifteen minutes.

`MAX_DELIVERY_ATTEMPTS` counts FAILED `NotificationLog` rows **filtered to `channel: EMAIL`**.
`notify()` records an unconfigured channel as FAILED rather than skipped, and no `WHATSAPP_HUB_*`
variable is set — so counting every channel would abandon email retries on the strength of an
integration that has never been switched on, for every buyer who left a phone number, on their
first attempt.

### When Postgres is gone — how the public surface is supposed to fail

On 2026-08-20 the Neon compute quota was exhausted and every query in production began failing.
Two things about that outage are worth keeping, because neither is obvious from the logs.

**Prisma's message is a lie, and it will cost you an hour.** Every entry read
`P1001 · Can't reach database server at …neon.tech:5432`, which describes a network partition.
TCP to that host connected fine the whole time. The server's actual answer was
`ERROR: Your account or project has exceeded the compute time quota` — Prisma reports anything
that fails during connection startup as unreachable. **Before debugging DNS, egress or the
pooler, run one query by hand and read the raw error**; `node --env-file=.env.local` plus a
`$queryRaw` is the whole diagnostic.

**`generateMetadata` throws outside every error boundary.** It runs before the React tree, so a
throw there aborts the response and no `error.tsx` is consulted — it is not a boundary the page
sits inside, it is a step the page never reaches. `/e/[slug]`, `/o/[orgSlug]` and `/t/[token]`
all resolve metadata from the same `cache()`d loader the body uses, so a dead database killed
the response before the page rendered, and adding a root boundary did nothing until the
metadata builds were wrapped. `src/lib/safe-metadata.ts` is the one definition:
`metadataOrUnavailable()` degrades a failed build to a **noindex** placeholder and lets the page
body be the thing that decides the response.

Two rules inside it, each with a test that fails without it:

- **`unstable_rethrow` is load-bearing.** `notFound()` and `redirect()` are implemented by
  throwing. A bare `catch` swallows them and answers 200 with placeholder metadata for a page
  that was supposed to 404 or bounce the visitor to `/sign-in`.
- **The placeholder is never "not found".** An outage and a 404 are different answers, and the
  loaders already return `null` for the second. Conflating them retires an indexed event URL
  over a bad afternoon — the same reason `/e/[slug]` serves COMPLETED events instead of 404ing
  them.

**`error.tsx` covers dynamic routes; it cannot cover a cold ISR route.** `src/app/error.tsx` and
`global-error.tsx` replace Next's built-in "Application error: a server-side exception has
occurred … Digest: N" — which names no product and offers no next step — for `/t/[token]`,
`/transfer/*`, `/refund/*`, `/dashboard/*` and for **any client-side navigation**, which is the
path a buyer clicking through from `/` actually takes. It does not help a *hard* request for
`● /e/[slug]` or `● /o/[orgSlug]`, because a failed static generation never reaches a client
boundary; Next serves its own 500 (and logs `Failed to load static file for page: /500`).

That gap is narrower than it looks, and the timeline is the proof: the database died at 14:29
UTC and the event pages kept serving **stale ISR** for an hour. They only broke at 15:55, after
a 15:36 deploy wiped the cache and forced a cold regeneration against a dead database. **A cold
cache during an outage is the only time this bites** — which also means a deploy is the worst
possible thing to do while Postgres is down.

The boundary renders no `error.message`, matching `dashboard/error.tsx`: a server message can
carry a connection string or a query, and Prisma's carried the database host. The digest is
shown, because it is a hash rather than a secret and it is the only thing connecting what a
buyer saw to a line in the runtime logs.

Before shipping to a paying audience, read **[PRODUCTION-HARDENING.md](PRODUCTION-HARDENING.md)**
— it is the standing list of what is configured, what is not, and which gaps cost money.

What the running of it costs, per day, month and year, is
**[INFRA-COST.md](INFRA-COST.md)**. Its §2 is the one worth reading before touching
`vercel.json`: the compute budget this section keeps referring to has an arithmetic, and every
cron added on a different period roughly doubles the floor.

## Commands

```bash
npm run dev              # Next.js dev server (Turbopack) on :3000
npm run build            # prisma generate && next build
npm run lint             # eslint (flat config)
npm run typecheck        # tsc --noEmit

npm test                 # vitest run
npx vitest run tests/unit/inventory.test.ts     # single unit test file
npx vitest run -t "test name"                   # single test by name

npm run test:e2e         # Playwright — boots its own dev server on :3100
npx playwright test tests/e2e/checkout.spec.ts  # single spec
npx playwright test -g "rejects duplicate scan" # single test by name

npm run db:migrate       # prisma migrate dev   (all db:* load .env.local via dotenv-cli)
npm run db:deploy        # prisma migrate deploy
npm run db:seed          # prisma/seed.ts
npm run db:studio
```

CI (`.github/workflows/ci.yml`) runs **two** jobs, and green on one is not green on both:

- **bare** — every integration unset, `lint → typecheck → unit → build → e2e`. Proves the
  `isXConfigured()` guards hold and the app boots on a fresh clone with no secrets.
- **integration** — a throwaway Postgres 17 service container:
  `migrate deploy → verify-constraints → unit → e2e`. Without it the DB-gated tests skip
  themselves and CI reports green over the entire inventory concurrency suite.

> **CI runs again, and a red check means something again.** From 2026-08-06 every push failed in
> 3–5 seconds on a GitHub billing block (*"recent account payments have failed or your spending
> limit needs to be increased"*), before checkout. The block lifted when the repository was made
> public (2026-12-10; public repos get Actions minutes free). The first real runs were not green:
> `dashboard.spec.ts` was still filling a field #34 had renamed, and six order-page specs failed
> once and passed on retry — see "A streamed page briefly renders twice" under Testing.
>
> `retries: 1` on CI means a test that fails and then passes is reported as **flaky**, and the job
> still goes green. Read the flaky list in the log; it is where the next real failure starts.

### Running the DB-backed suites locally

The unit gate is a plain `describe.skipIf(!process.env.DATABASE_URL)`, so a throwaway Postgres is
the whole requirement. `playwright.config.ts` additionally refuses a **non-loopback**
`DATABASE_URL`, so e2e needs a local container specifically, not a remote branch.

```bash
docker run -d --name ef-e2e -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=eventsforge \
  -p 55987:5432 postgres:17 -c max_connections=300
export DATABASE_URL='postgresql://postgres:postgres@localhost:55987/eventsforge'
export DIRECT_URL="$DATABASE_URL"
npx prisma migrate deploy && node scripts/verify-constraints.mjs
npx vitest run --hookTimeout=120000 --testTimeout=30000
npx playwright test --workers=1
```

Three details, each of which costs a confusing failure if skipped:

- **`-c max_connections=300`.** The DB-gated files each hold their own pool and burst to ~135
  connections on purpose, to prove Postgres rather than application code serializes concurrent
  buyers. Stock `postgres:17` allows 100, and the surplus arrives as `FATAL: sorry, too many
  clients already` **in whichever file asked last** — a connection-exhaustion bug wearing another
  test's name. CI raises it as a step because a GitHub Actions service container takes no command
  override; `docker run` can pass it directly.
- **Port 55987, not 55432.** 55432 is another project's Postgres on this machine. A port collision
  sends the run at an unrelated database, which fails only if the credentials happen not to match.
- **The raised vitest timeouts are not cosmetic.** At the default 5s/10s, `orders-pagination`'s
  `beforeAll` and the `upi` VPA-parity pin both time out under full-suite parallelism and pass in
  isolation. The pagination one is the dangerous shape: a failed `beforeAll` reports its 12 tests
  as **skipped**, so the run that hides the whole-walk ordering test still looks green-ish.

Env vars live in `.env.local` (not `.env`) — every `db:*` script and `playwright.config.ts`
read that file explicitly. See BLUEPRINT.md §7 for the full list.

**`DIRECT_URL` must be set by hand.** Neon writes the non-pooled string as
`DATABASE_URL_UNPOOLED`; `schema.prisma` reads `DIRECT_URL`. Same value, different name, so a
freshly pulled `.env.local` fails every `db:*` command with `P1012` while the app itself runs
fine — nothing at runtime uses `directUrl`, only `prisma migrate` does. BLUEPRINT.md §7 has the
detail, including why it must not be pointed at the pooled `DATABASE_URL`.

`scripts/*.mjs` are dry-run by default and require `--execute` to write; run with
`node --env-file=.env.local scripts/<name>.mjs`. Three exist: `purge-e2e-records.mjs`,
`verify-constraints.mjs` (asserts the DB-level CHECK/FK invariants, also run in CI),
`verify-phase1.mjs`.

## Architecture

Single **Next.js 16 App Router monolith** — no separate backend service. All API logic lives
in Route Handlers under `src/app/api/`; business logic lives in `src/lib/` and must be
callable from a route, a cron job, or a script without change. DB is Neon Postgres via
Prisma. Deployed on Vercel.

A route handler does four things and nothing else: parse → authorize → delegate to
`src/lib/` → shape the response. If a handler contains a `prisma.$transaction`, the logic is
in the wrong file.

Every handler is wrapped in `withApiErrors()` (`src/lib/auth.ts`), which is what makes
"you cannot forget the session check" true: `requireRole()` *throws*, and the wrapper is the
only thing that turns a throw into a response. It maps `AuthError` → 401/403, Prisma `P2002`
→ 409, `P2025` → 404, and anything else → a generic 500 with the detail logged server-side.
Handlers return via `apiOk(data)` / `apiError(message, status)` from the same module; the
`ApiResponse<T>` discriminated union itself lives in `src/lib/api-response.ts`.

### Inventory — read this before touching TicketType

`TicketType.quantityTotal / quantityHeld / quantitySold` are mutated **only** through
`src/lib/inventory.ts`. There are exactly three primitives and all three are one SQL
statement, because Postgres serializes concurrent writers on the row and re-evaluates the
`WHERE` clause against the committed row version (READ COMMITTED / EvalPlanQual):

```sql
UPDATE "TicketType" SET "quantityHeld" = "quantityHeld" + $qty
WHERE id = $id AND "quantityTotal" - "quantitySold" - "quantityHeld" >= $qty
```

Zero rows affected means sold out. Every seat *return* is likewise gated on a one-shot
`Hold` state transition (`WHERE status = 'ACTIVE'`) **inside the same statement as the
decrement** — that is what stops two reapers, or a reaper racing a release, from
decrementing twice and silently overselling. There is no lock, no `SERIALIZABLE` retry loop,
and no application-level mutex. Do not add one. `TicketType_quantity_check` (migration 0001)
backs all of it at the DB level.

`takeHold()`'s conditional UPDATE also carries `Event.registrationClosesAt` (migration
`20260827140000_tier_groups_and_semantics`), alongside the `status` and `endsAt` conjuncts it
already had. It is an event-wide sales cutoff independent of the event's own end, and it is
enforced *in the statement* rather than only in the read above it, for the same reason
everything else there is: a deadline that passed between the pre-check and the write must still
refuse. Its refusal is `REGISTRATION_CLOSED`, deliberately distinct from both `EVENT_ENDED` and
`SALES_ENDED` — the event has not happened and the tier's own window may still be open, so
either of those would be a false statement to a buyer looking at a live event page.

**"Seats left" has one definition, and the public page is revalidated on demand.** `seatsAvailable()`
(`src/lib/seats.ts`, pure and client-safe) is `max(0, total − held − sold)` and is what `toTierDto()` and
`getAvailability()` both call, so a live hold, a sale and a lapsed hold are counted identically wherever a
number is printed. It is the *display* half only: the guard stays the SQL predicate in `takeHold()`, and
`tests/unit/seats.test.ts` holds the two together (a hold for exactly `seatsAvailable()` seats succeeds, one
more is `SOLD_OUT`). `/e/[slug]` is ISR (`revalidate = 60`), so a page generated before a hold kept saying
"100 available" for up to a minute — and `next dev` does not cache, so only `next build && next start`
reproduces it (`scripts/verify-availability-isr.mjs`). Two fixes: `loadPublicEvent()` reaps the event's
expired holds (`reapInline`, never throws) before reading counters, and every seat change calls
`revalidateEventPage*()` (`src/lib/revalidate-event.ts`) — after `takeHold()` succeeds in
`createPendingOrder()`, after a mint commits in `markOrderPaid()`, and after seats return through
`cancelPendingOrder()`, `releaseHoldQuietly()` and `voidAndQueueRefund()`. Always *after* the transaction
(the payment transaction is still exactly four statements), never throws (`revalidatePath` throws outside a
request, and a cache hint must not fail a mint), and **never from a render**: Next forbids
`revalidatePath` during one, so the loader's own reap does not call it — the render is the regeneration.
`/` and `/o/[orgSlug]` print only "is anything on sale", so they are revalidated just when a public tier is
at zero or seats were returned. Not covered: the daily `release-holds` cron and organizer capacity edits;
the 60 s timer is the backstop for both.

**Release-on-read is the primary path, not the cron.** Sub-daily Vercel crons need a Pro
plan, so `reapExpiredHolds()` runs inline at the start of every `takeHold()` and every
`getAvailability()`. `cron/release-holds` is a backstop. The inline call goes through
`reapInline()`, which never throws — a failed backstop degrades to *staleness* (which can
only under-report availability) rather than 500-ing a buyer over somebody else's corrupt
tier.

Reaps are scoped (`ReapScope.ticketTypeIds`) because the candidate set is
`ORDER BY expiresAt ASC LIMIT 500`: unscoped, a sibling tier's backlog spends the whole
batch and a completely free tier reports `SOLD_OUT`. The decrement is clamped
`GREATEST(0, …)` and the clamp is *counted* (`ReapResult.tiersClamped`) — the clamp bounds
the blast radius, the counter is what stops it from hiding corruption.

`consumeHold(holdId, tx)` deliberately does **not** check `expiresAt`. An expired-but-
unreaped hold still owns its seats, so converting them cannot oversell; reaping first would
hand a paying buyer's seats to someone else.

### Payment — dual-path idempotency

Payment is confirmed by two independent paths that must both stay idempotent:

- `POST /api/webhooks/razorpay` — HMAC-verified against `RAZORPAY_WEBHOOK_SECRET`, authoritative;
- `POST /api/checkout/confirm` — client fallback, verifies the `order|payment` signature or
  re-fetches the payment from Razorpay.

Both funnel into `markOrderPaid()` in `src/lib/checkout.ts`.

Those two are the **gateway** rail. An event on `PaymentMode.UPI_VPA` has neither of them —
there is no webhook to verify and no signature to check — and is confirmed by a human instead.
See "Direct UPI collection" below; everything in this section still applies to it, because
`verifyUpiPayment()` reaches the same `markOrderPaid()` spine.

**The guard is the conditional UPDATE, not the status read.** The `findUnique` at the top of
`markOrderPaid()` that returns early on `status === "PAID"` is an *optimisation* for the tenth
webhook retry — deleting it costs latency, not correctness. The actual guard is the first
statement inside the transaction:

```sql
UPDATE "Order" SET status = 'PAID', … WHERE id = $1 AND status = 'PENDING' RETURNING id
```

Two callers racing both read `PENDING` from their own snapshot; only one gets `rowCount = 1`,
and every mint is downstream of that claim. If you replace the claim with a read-then-write,
you have reintroduced double-issuance. Third line of defence: `Ticket.code` is
`${order.reference}-NN`, deterministic and unique-indexed, so a second batch is rejected by
Postgres. Every Razorpay event id is also insert-first-process-second into `WebhookEvent`.

**The payment transaction is a lock window.** `consumeHold()` holds the `TicketType` row lock
until the caller commits, so everything inside blocks every concurrent buyer on that tier —
measured, not theorised: a 6s body stalled all of them for 6s. The body is exactly four
statements, in this order, and nothing else:

```
1. claim    — one conditional UPDATE on "Order"
2. mint     — ONE bulk createMany of "Ticket"
3. answers  — persistAnswers (a loop of upserts, deliberately before the tier lock)
4. consumeHold(holdId, tx)   ← LAST
```

Every row those statements write — ticket ids, tokens, codes, the whole `RegistrationAnswer`
set — is computed *before* `$transaction(` opens. No QR, PDF, HTTP, email or blob upload may
appear between the braces.

**Minting is transactional with the status flip; delivery is best-effort.** `fulfillOrder()`
runs after the commit, cannot throw, and writes failures to `Order.deliveryError` while
leaving the tickets valid at `/t/[token]`. It resolves the handler through a lazy
`await import()` of `ticket-delivery`, reading the `deliverOrder` export directly — **not**
through self-registration, which does not survive per-route bundling. See "Ticket delivery"
under Notifications; that failure shipped a paid order with no email.

**When the seats are gone, escalate — never mint.** `consumeHold()` returning `HOLD_EXPIRED`
/ `HOLD_EMPTY`, or an order with no hold at all, rolls the whole transaction back (order
stays PENDING, no ticket exists, no counter moved) and then calls
`escalateUnfulfillablePayment()`: the payment is recorded, `deliveryError` names the
condition, and a PENDING full-value `Refund` row is queued.

**A payment we can never match is acknowledged, not retried.** `payment.captured` with no
matching order retries three times over about a second — covering the narrow window where
`attachRazorpayOrder()` has not committed — then logs it as an unmatched payment and returns
**200**. The order row is written at `/hold`, before the buyer reaches the gateway, so a miss
is far more likely a payment this system did not sell (a dashboard payment link, another
integration on the same merchant account) than a race. Razorpay retries a 5xx for 24 hours,
which would bury the one delivery a human needs to look at. Acknowledging is not discarding:
the `WebhookEvent` row keeps the full payload with `processedAt` null and the reason recorded.
`WRITE_FAILED` still returns 500, because that one really is transient.

A ₹0 total skips Razorpay entirely and enters `markOrderPaid()` with `reason: 'FREE'`.
`MarkPaidReason` is recorded for diagnostics only — **nothing downstream may branch on it**;
free, webhook-confirmed, client-confirmed and manual orders must be indistinguishable to
every later query, export and check-in.

### Direct UPI collection — the rail with no callback

An event may sell through Razorpay (`PaymentMode.GATEWAY`) or straight to the organizer's own
UPI address (`PaymentMode.UPI_VPA`). On the direct rail the money never passes through
IntelliForge, and **nothing calls back**: a VPA has no webhook and no verification API. The
buyer types the 12-digit UTR their payment app gives them, and a human reads their bank app and
approves it. `Event.paymentMode` decides the rail; `Order.paymentModeSnapshot` records the one
actually used and is the **only** legitimate discriminator downstream.

**A claim is not a payment.** `claimUpiPayment()` is the buyer asserting they paid: it mints
nothing, moves no counter and does not touch the hold. `verifyUpiPayment()` is the only path
from a claim to a ticket, and it delegates to the `markOrderPaidManually()` that already
existed — so a UPI order is minted, answered, converted and delivered by exactly the code a
Razorpay webhook runs. Never add a route, cron or UI action that turns "a UTR exists" into
tickets; that makes the rail *type twelve digits, get in free*.

**The claim guard is in the UPDATE, not in a read — and that cost a double-spend.**
`verifyUpiPayment()` reads `paymentClaimedAt` to produce a good message, but the read is not
the guard. `rejectUpiClaim()` leaves the order `PENDING` on purpose (so the buyer can submit a
corrected reference), so it does not exclude a concurrent verify. Reject and verify racing once
applied *both*: the order ended `PAID` with a ticket, no payment reference, and a note saying
the claim was rejected. Worse, `Order_org_utr_unique` is **partial**, so nulling the UTR frees
it and a second order can be paid on the same bank credit. The fix is `requirePaymentClaim`,
which adds one conjunct to the existing claim:

```sql
UPDATE "Order" SET status = 'PAID', … WHERE id = $1 AND status = 'PENDING'
                                        AND "paymentClaimedAt" IS NOT NULL
```

It is **off by default** and set only by `verifyUpiPayment()` — cash at the door is also
`MANUAL` with a NULL claim and must still mint, and Razorpay reports `"upi"` as a *method* for
gateway-routed UPI, so neither the reason nor the method may be used to infer it. The conjunct
is composed outside `$transaction(` as `Prisma.sql` / `Prisma.empty`, so every other rail issues
a byte-identical statement and the body is still four statements.

**Rejecting must NULL `upiUtr`, not just the timestamp.** The partial unique index covers every
non-NULL row whatever its status, so a mistyped reference left in place burns it for the whole
organization for ever — the buyer who really made that payment can never claim it, on any order,
and is told it is already in use. The reference is preserved in `verificationNote` instead.

**The hold is bounded by `endsAt`, never `startsAt`.** `upiHoldTtlMinutes()` clamps
`VPA_HOLD_TTL_MINUTES` (180) down to the time left, floored at `HOLD_TTL_MINUTES`. It used to
clamp to event *start*, and on 2026-08-18 a buyer bought eight minutes into a five-day event,
got the gateway rail's ten minutes, paid real money, and the reaper returned the seats three
seconds after expiry — `consumeHold()` then refused for ever and the organizer was left holding
money against an order that could not mint. `takeHold()` sells until the event *ends*, so the
start time answers a question nobody asked. Two lessons worth keeping:

- The floor deliberately wins when an event ends within ten minutes. Once `endsAt` passes
  `takeHold()` refuses every new cart anyway, so a stale hold denies nobody a seat, and the
  alternative writes a hold the next reap collects while the buyer is still paying.
- **A pure test of `upiHoldTtlMinutes()` cannot catch this class of bug.** The arithmetic was
  always correct; the defect was which field the call site passed, and the parameter is
  positionally identical either way. `tests/unit/upi-hold-ttl.test.ts` therefore drives
  `createPendingOrder()` with `takeHold` mocked and asserts the TTL actually requested. Deleting
  that block as "not a unit test" removes the only guard.

**`collectionVpa` is not `payoutVpa`.** Payout is where *we* pay the organizer and is masked
below OWNER; collection is where *buyers* pay them and is printed on a public checkout page.
Same string shape, opposite exposure class, separate columns, separate sections in the settings
form, and no shared variable in `PUT /api/org` that a later edit could reuse on both sides. A
`UPI_VPA` event whose org has no `collectionVpa` cannot be published — a cross-table invariant
Postgres cannot express, enforced in the route.

**This rail cannot collect a platform fee, and `computeOrderMoney()` now enforces that.** The
money goes buyer → organizer directly, so there is no point at which a take rate can be deducted.
`FeeSettings.paymentMode` is **required, with no default**, and a `UPI_VPA` order gets
`platformFeePaise: 0` and `platformFeeBpsSnapshot: 0` whatever the organization is configured to.

This used to read "harmless while `platformFeeBps` is 0, silently ineffective if it is ever
restored". It was worse than ineffective. Restoring 300 bps / ₹300 on 2026-08-27 took a live ₹699
ticket to ₹722.97 and a ₹1 early-bird to ₹4.03 — and under `feeBearer: BUYER` every rupee of that
surplus went to the *organizer*, because on this rail the buyer pays their VPA. An overcharge
routed to somebody who never asked for it, earning the platform nothing.

Three properties, each with a test in `tests/unit/checkout.test.ts`:

- **The rail decides, not the fee bearer.** `ORGANIZER` bearing is equally zeroed.
- **The snapshot is zeroed with the charge.** `platformFeeBpsSnapshot` means "what this order was
  actually charged"; recording 300 while charging nothing makes `order-money-card.tsx` lie.
- **A corrupt fee configuration still throws.** Validation runs before the zeroing, so a bad org
  config cannot hide behind the rail that ignores it.

The zeroing lives in the pure function rather than at the call site, so a third caller cannot
forget — and `paymentMode` has no default for the same reason `SeedEvent.paymentMode` has none. And a verified UPI
order carries a synthesized `manual_…` reference, so `isGatewayRefundable()` correctly refuses
it: the refund engine can record a refund it can never execute. Paying it back is the
organizer's own transfer.

**`formatUpiAmount()` is integer arithmetic and must stay that way.** Everything here stores
paise as `Int`; UPI wants decimal rupees. It is the one function in the feature that *throws*
rather than returning null, and `buildUpiIntentUri()` guards it. Every component of the intent
URI is percent-encoded — the payee name is organizer-controlled and `am` is what the buyer's app
pre-fills, so an unencoded `&` in a name is a live attack on the amount.

### Refunding money that never went through the gateway

An order settled outside Razorpay carries a synthesized `manual_…` reference, so
`isGatewayRefundable()` refuses it and `processRefund()` records the refund as an **offline
liability**: terminal, not retryable, telling a human to "pay the buyer back through the channel
that collected it, then mark this refund settled". Neither half of that instruction was possible —
there was nowhere to record *where* the money should go, and `settleRefund()` matches on
`razorpayRefundId`, which such a refund never has.

Three functions in `src/lib/refunds.ts` close it, and **none of them moves money**:

```
requestBuyerVpa()      organizer asks    → mints a tokenised link
submitBuyerVpa()       the BUYER answers → records a destination
recordOfflinePayout()  organizer records the transfer they made by hand
```

**Recording a destination is not a refund.** Nothing here touches `status`, `processedAt`,
`Order.refundedPaise` or any ticket — that total was bumped when the refund was queued, in the same
transaction as the void, and stays true whether or not anyone ever types a VPA. This is the mirror
of the rule the collection side of the same rail already enforces: `claimUpiPayment()` is the buyer
asserting they paid and mints nothing. Never add a route or cron that turns "a VPA exists" into a
settled refund.

**The destination comes from the buyer, never the organizer.** An organizer typing a VPA on a
buyer's behalf records an address the payer never confirmed — precisely the dispute the paper trail
exists to settle. `submitBuyerVpa()` is the only writer of `buyerVpa`.

**`Refund.buyerVpa` is a third exposure class**, distinct from both org VPA columns:
`payoutVpa` is ours-to-them and OWNER-only; `collectionVpa` is theirs and printed publicly; this
one is the *buyer's* PII, shown to the organizer who must pay it and to nobody else.

**The claim link is a higher-value bearer credential than its siblings.** `Ticket.token` and
`TicketTransfer.claimToken` grant admission; this one decides where a payment lands. Hence a 14-day
expiry and **submit-once** — a conditional UPDATE on `buyerVpa IS NULL`, so a leaked link cannot
replace a destination the buyer already gave. A genuine typo is corrected by the organizer calling
`requestBuyerVpa({ replace: true })`, which mints a fresh token and kills the old one, and which is
refused outright once `payoutMarkedAt` is set — re-pointing a destination after the money has gone
records a fiction.

**The buyer route is `POST /api/refund-claim`, deliberately not under `/api/refunds/*`.**
`src/middleware.ts` protects `/api/refunds(.*)`, and attendees have no accounts. The fix is a path
outside the prefix, **not** a negative lookahead in the matcher — that file's header records why the
patterns stay coarse, and the dangerous direction of a drifting exception here is making an
organizer's refund endpoint public.

`payoutReference` is deliberately **not** validated as a UTR. `normalizeUtr()` enforces the 12
digits a UPI app returns, and an offline refund is often paid by IMPS or NEFT, whose references are
neither. A stricter rule pushes organizers into inventing a number to get past the form.

Two DB-level CHECKs back it: `Refund_buyer_vpa_complete` and `Refund_payout_complete` each assert
that a value and its timestamp are written together, so a later edit cannot destroy the answer to
"when did the buyer tell us this?".

**Still missing: nothing emails the claim link to the buyer.** `refund-panel.tsx` drives both
`request-vpa` and `payout` and renders all four states, so the rail is reachable end to end from
the dashboard — but `requestBuyerVpa()` only *mints* the link, and handing it over is currently
the organizer's job through some other channel.

That makes the mint a one-shot moment in the UI, and the panel says so at its `justSent` state:
the token is never read back from the row, so the link can be shown exactly once. An organizer
who navigates away before copying it recovers only via `requestBuyerVpa({ replace: true })` —
which mints a fresh token and **clears a destination the buyer may already have given**. Sending
the link from `src/lib/` through `notify()` is what closes this; until then, treat the copy step
as load-bearing.

### Organization plans — limits at the write boundary, never at checkout (2026-12-04)

Owner's decision, for go-to-market: `FREE` / `PARTNER` / `PRO`. **Every org starts on FREE,
including every org that existed when it shipped** (migration `20261204150000_org_plan`). FREE
allows **1 live event** (PUBLISHED and `endsAt > now`), **100 seats per event** summed across tiers
and **no `FILE` questions**. It also excluded Razorpay Connect until the owner opened Connect to
**every plan** later the same day ("for now"): `PLAN_LIMITS.FREE.razorpayConnect` is `true`, and
the whole gate (`paymentModeRefusal()`, `?razorpay=plan_limit`, the composer's greyed option) is
still wired — flipping that one boolean back restores it. PARTNER (a design partner, free by agreement)
and PRO are unlimited and kept apart only for reporting. `src/lib/plan-limits.ts` is the pure,
client-safe half (the numbers and the rules); `src/lib/plans.ts` is the DB half.

The rules a later edit must not break, each with a test in `tests/unit/plan-limits.test.ts`:

- **No check in `takeHold()`, `createPendingOrder()` or any checkout route.** Capacity is capped
  when a tier is sized, so a FREE event sells out at its ceiling; the live-event cap is checked at
  publish. A buyer is never refused for the organizer's plan — the same posture the `GATEWAY`
  retirement took while it lasted (2026-12-04 to 2026-12-06).
- **A change that does not move an event further past a limit is always accepted.** `seatRefusal()`
  refuses only when the new total is over the cap *and* above the old one, so an over-cap event
  (every legacy org's, on day one) can still shrink, rename and edit. Echoing an unchanged
  `RAZORPAY_CONNECT` on an event or org default is accepted; only a switch onto it is checked.
- **Publish checks every limit at once** (`checkPublish()`), because a draft — or a duplicate of a
  larger event — can carry an over-cap tier or a FILE question into a FREE org.
- **Archived tiers count what they sold** (`committedSeats()`), or archive-and-recreate walks past
  the cap.
- **The plan is set by the operator only** — `POST /api/admin/orgs/plan` behind
  `requireOperator()` (the secret, or `/admin`), `{ orgSlug | orgId, plan }`. Never OWNER: that is a
  self-granted upgrade.
- **So are per-org overrides** (2026-12-09) — `POST /api/admin/orgs/limits`,
  `{ orgSlug | orgId, limits: { maxSeatsPerEvent: 500, fileQuestions: true, … } }` or
  `{ …, inherit: true }`; `GET` the same path reads one org (`?orgSlug=`) or lists every override.
  `Organization.planOverrides` is a sparse JSONB `Partial<PlanLimits>`: **an absent key inherits the
  plan, a present key wins, and `null` on a numeric limit means unlimited** — three states, which is
  why it is JSON and not nullable columns. In a patch, `"inherit"` removes one key and a key left out
  is left alone. An override may tighten as well as widen, and survives a plan change.
- **`resolveOrgLimits(plan, planOverrides)` is the one definition of an org's limits.** Every
  refusal function takes its `OrgLimits` result, never an `OrgPlan`, so a check that forgets the
  override is a type error; `loadOrgLimits()` is the DB loader and there is deliberately no loader
  returning the bare plan. A stored value that fails Zod is ignored **whole** and logged — the org
  falls back to its plan rather than half-applying a row nobody can vouch for, because a limit check
  must never widen access. `OrgLimits.overridden` is what lets a refusal say "your organization's
  custom plan" and Billing mark a row "set for your organization" instead of quoting a plan whose
  published limits no longer describe the org. Only the pricing strip on `/` reads
  `PLAN_LIMITS.FREE` directly, because it advertises the plan, not an org.
- **The checks race, on purpose.** Two concurrent tier creates or publishes can together pass a
  cap; the loss is a FREE org getting slightly more than its plan, never an oversold seat.
- Every refusal is 409 `code: "PLAN_LIMIT"` with the sentence from `plan-limits.ts`. The Connect
  button answers `?razorpay=plan_limit` instead, being a browser navigation.
- **Fixtures state the plan.** `seedOrg` defaults to `PRO` and route-test org mocks carry
  `plan: "PRO"`: an unstated plan reads as FREE and is refused one step before whatever the test
  meant to reach — the `paymentMode` fixture lesson again. `dashboard.spec.ts` bootstraps a real
  org, so it is the one walkthrough that runs on FREE, and asserts the seat refusal reaches the UI.

### Comp invites — a ticket nobody bought

`src/lib/invites.ts`, built 2026-09-01. Hosts, co-hosts, volunteers, speakers, guests. Until
then the only way to produce one was `scripts/import-registrations.ts` run from a developer's
laptop, which is not a thing an organizer can do — so the dashboard grew
`POST /api/events/[id]/invites` (MANAGER+, org-scoped, 30 per event per five minutes) and an
**Invite someone** card on `/dashboard/events/[id]`.

**It mints nothing of its own.** The whole function is `createPendingOrder()` →
`markOrderPaid({ reason: 'FREE' })` — the same spine a Razorpay purchase runs, for the reason
`import-registrations.ts` opens with: a direct `Ticket` insert produces admissions the inventory
ledger has never heard of, and `TicketType_quantity_check` eventually aborts an unrelated write on
behalf of it. So a comp is indistinguishable from a bought ticket everywhere it matters, which is
`MarkPaidReason`'s standing rule doing exactly what it was written for.

**`reason: 'FREE'`, never `'MANUAL'`.** `markOrderPaidManually()` synthesizes a `manual_…`
reference, which would claim money was collected somewhere and route a later refund down the
offline-liability path for a payment that never existed. `markOrderPaid()` refuses `FREE` on
anything but a ₹0 cart, so the reason and the tier guard check each other. The `manual` envelope
still rides along — `adminId` and `note` land on `verifiedByAdminId` / `verifiedAt` /
`verificationNote`, which is the only audit trail a comp has.

**`TicketType.inviteOnly` is a new column, and it is not `hidden`.** `hidden` means "not listed"
— BLUEPRINT §4 calls it "reachable by direct link only", and `takeHold()` has never refused one,
so a hidden tier is still buyable by anybody holding its cuid. Correct for an unlisted early-bird
price; wrong for a ₹0 crew tier, where it is a giveaway with an obscurity control in front of it.
The refusal is therefore **a conjunct inside `takeHold()`'s conditional UPDATE**, beside the
counter predicate, not a filter in a read above it — the flag can be flipped between a pre-check
and the write. `TIER_INVITE_ONLY` is 404 from public checkout (an enumeration oracle otherwise)
and 409 from the invite route, whose caller can already read the event.

**`TakeHoldInput.salesGateOverride` is the opt-in, and its three flags are separate on purpose.**
`inviteAttendee()` is the only caller. It relaxes `EVENT_NOT_PUBLISHED` (crew are invited before
a page goes live), `REGISTRATION_CLOSED` (a volunteer added the night before) and `inviteOnly`.
**What it cannot relax** is the whole point: the counter predicate (an oversold comp is an
attendee turned away at a door), `Event.endsAt`, and every per-tier rule. `createPendingOrder()`
forwards it and `/api/checkout/hold` must never let a body key reach it — the override is a
decision made by an authenticated organizer, not something a buyer may ask for.

`allowUnpublished` admits **`DRAFT` and nothing else.** `EventStatus` has four members, so "not
PUBLISHED" is not a synonym for "not yet published" — relaxing it wholesale would issue admission
to an event the organizer had themselves cancelled. The statement widens by one status rather
than dropping the conjunct, and `invite-panel.tsx` does not render at all for a CANCELLED or
COMPLETED event.

Four more properties, each with a test in `tests/unit/invites.test.ts` (20, DB-gated) and
`tests/e2e/invites.spec.ts` (11):

- **The tier must be ₹0.** Comping a ₹699 seat books ₹0 against that tier and understates its
  takings for ever — the same mistake the import script refuses with "never import a paid cohort
  as free". Refused before any seat is reserved.
- **One live ticket per person per event.** The test is an `ISSUED` ticket on `attendeeEmail`,
  case-insensitive, matching the import script's rule: identity is the *person*, not the request.
  A refunded or voided ticket deliberately does **not** block a re-invite. It is a read-then-write
  and it races; the loss is a duplicate ticket, not an oversell, and the counter predicate is
  still the only thing between any of this and the inventory.
- **The sales gates are relaxed; the form never is.** A required question with no answer is
  `FORM_INVALID`, refused before `takeHold()`. Hence the panel renders the event's own questions
  rather than hoping there are none. A required `FILE` question blocks the rail outright and the
  panel says so — `POST /api/checkout/upload` is anonymous and refuses an unpublished event,
  which is the event an invite most often targets.
- **The ticket and the email are two outcomes.** `InviteDto` carries `delivered` and
  `deliveryError` beside the reference, because `unusableBaseUrl()` makes a failed send the
  everyday local case. Saying "invited" over a mail that never left is how somebody arrives at a
  door expecting a list nobody told them about.

Invites are singular by design. A batch that takes eight seats in one hold and refuses on the
fifth name has to unwind four people's tickets and cannot say which one was the problem;
`import-registrations.ts` defaults to `--limit 1` from the other direction. Bulk import is still
that script.

### Fees and promos

Fee components are stored per order in paise and snapshotted from `Organization` at order
time (`platformFeeBpsSnapshot`, `feeBearerSnapshot`). **Never recompute a historical fee from
current org settings.** `computeOrderMoney()` is pure and is the whole of the rule:

```
platformFee = net === 0 ? 0 : roundHalfUp(net × bps / 10000) + flat × paidTicketCount
total       = feeBearer === BUYER ? net + platformFee : net
```

The bps component is charged on the **discounted** subtotal; the flat component applies only
to tickets on **paid** tiers; a net of zero carries no fee at all, which is what makes a 100%
promo code skip the gateway instead of routing a buyer to Razorpay for ₹3. `ORGANIZER` fee
bearing never changes the buyer's total — it comes out of `organizerNetPaise()`.

Promo codes are redeemed at **order creation**, in the same transaction as the `Order` row,
not at payment. Redeeming at payment fails after the buyer has already been charged.

**The launch promotion is over — the fee is back to `300` bps / `300` paise.** Migration
`20260827090000_restore_platform_fee` (2026-08-27) put the schema defaults back and reset every
organization still sitting at exactly `0`/`0`, which is the pair the promo migration wrote. An
org that had since chosen its own rate through `PUT /api/org` kept it: that migration ends a
promotion, it does not overwrite a decision somebody made.

It was restored a week ahead of the planned 2026-09-03 revisit, and the reason generalises:
**`platformFeeBpsSnapshot` freezes the rate per order, so a rate change during a sale window
charges early and late buyers differently on the same tier.** Change the rate *between* sales,
never during one. Nothing in the code reads a hardcoded rate — `computeOrderMoney()` takes it as
an argument and its one caller sources it from `feeRateForOrder()` (originally straight from
`Organization`) — so the whole restoration was a default plus an UPDATE.

Razorpay's own cut is unaffected either way and still recorded per order in `gatewayFeePaise`.

**A `UPI_VPA` event charges no platform fee regardless of what its organization is set to** — see
"Direct UPI collection" below. So an org's rate is the rate its *gateway* events charge, and
`/dashboard/billing` showing 3% does not mean a direct-UPI buyer pays it.

Both rates are set by the platform operator only, at platform or org level — see "The platform
fee — operator-set" above. They used to be editable by an `OWNER` through `PUT /api/org`, which let
any organizer zero their own fee; that moved behind `ADMIN_SECRET` on 2026-12-06. Bounded at 2500
bps and ₹100, because they multiply into every order and a fat-fingered `30000` would otherwise be
a silently accepted 300% fee.

**The fee is visible against the order that paid it** — `order-money-card.tsx` on
`/dashboard/orders/[id]`, the only screen that shows one. It reads `platformFeeBpsSnapshot` /
`feeBearerSnapshot` off the order and calls `organizerNetPaise()`; it may never reach
`Organization`. Two blocks, not one running column: under `BUYER` the fee is inside `totalPaise`
and then subtracted for the net, which reads as double-counting in a single column, and under
`ORGANIZER` it is absent from what the buyer paid entirely. A gateway order with
`gatewayFeePaise = 0` reports "not reported yet" rather than ₹0.00 — the cut arrives on capture,
and printing zero overstates the net by whatever Razorpay took. A `UPI_VPA` order gets no net at
all, because none is owed: that money never passed through us. `/dashboard/billing` shows the
*configuration* **and** the payout history — see "Settlement" below.

### Settlement — paying the organizer, `src/lib/settlements.ts`

PLAN-SETTLEMENT.md, built 2026-08-28. Until then `Settlement` and `Order.settlementId` had existed
since the initial schema and **had never been written to by anything**; the gap that closes is
that a gateway organizer's payout was a manual bank transfer with no record in the system.

**Nothing here moves money.** The transfer is still a human at a bank app. These rows are the
record that it happened — the same posture as `recordOfflinePayout()` on the refund side and
`claimUpiPayment()` on the collection side: a typed-in reference is an assertion, never a
settlement. Never add a route or cron that turns "a batch exists" into a transfer.

**Only the gateway rail is settled.** A `UPI_VPA` order is settled the moment it is paid — the
buyer pays the organizer's own `collectionVpa`, no platform fee was charged, and there is no net
to pay out. The claim carries `paymentModeSnapshot = 'GATEWAY'` **in SQL**, not in a filter above
it.

**One batch settles one event**, and `Order.eventId` is `NOT NULL`, so batches partition an org's
orders exactly. One real bank transfer may therefore cover several events, which is why
`markSettlementsPaid()` is plural, `utrReference` is deliberately **not** unique, and
`settlement-list.tsx` groups rows by UTR rather than by event.

**A settled batch is frozen; refunds carry forward.** `Settlement.netPaise` is what was actually
transferred and is never rewritten. A refund against an order an earlier batch already paid out
becomes a debit claimed by the *next batch for that same event*, through `Refund.settlementId`.
Recomputing instead would make a settled batch stop matching the bank statement, which is the one
thing the ledger exists to match. `netPaise` may be negative and there is deliberately no CHECK
forbidding it — a period whose carried-forward refunds exceed its new sales means the organizer
owes money back, and clamping at zero reports a debt as settled.

**The claim is one transaction and the statement ORDER is the whole design.** Every claim is a
conditional UPDATE with `RETURNING`, so membership and arithmetic are the same statement:

```
1. INSERT "Settlement"          — the FK target must exist first
2. claim ADJUSTMENTS            — refunds against orders settled by an EARLIER batch
3. claim ORDERS                 — this event's unsettled paid gateway orders
4. absorb THIS batch's refunds  — stamped, NOT debited
5. UPDATE "Settlement" totals
```

**2 before 3.** Step 3's orders were `settlementId IS NULL`, so the sets are disjoint only while
step 2 runs first against `IS NOT NULL`. Run 3 first and the orders it just claimed become
eligible for 2, which debits their refunds a second time on top of the `refundedPaise` already
inside their net. **4 after 3.** Step 3's `refundedPaise` already bakes those refunds in, so step
4 stamps them *without* debiting — and that stamp is what stops a **later** batch's step 2
claiming them again. That bug first appears on the *second* batch, so a single-batch test passes
throughout; `tests/unit/settlements.test.ts` asserts a three-batch sequence.

**One cross-module dependency, and it is load-bearing.** Between steps 3 and 4 a refund could
otherwise commit against a just-claimed order: absent from the `refundedPaise` step 3 read, yet
stamped by step 4 — swallowed, never debited. That window is closed by `voidAndQueueRefund()`
taking `SELECT … FOR UPDATE` on the `Order` row, because step 3's UPDATE holds those row locks
until commit. **Remove that `FOR UPDATE` and this race reopens silently.**

**Two SQL details that were bugs, not style.** `Settlement.eventId` is `NO ACTION`, *not*
`RESTRICT`: Postgres checks RESTRICT immediately, and `Organization` cascades to both `Event` and
`Settlement`, so RESTRICT would abort every org deletion — breaking `purge-e2e-records.mjs` and
every DB-gated test's `afterAll` — for any org that had ever been settled. And the
unreported-gateway-fee guard uses `IS NOT DISTINCT FROM` rather than `=`, because `left(NULL,4) =
'pay_'` is NULL, `NOT (NULL AND true)` is NULL, and a WHERE clause drops a NULL row: with `=`,
every free order was silently excluded from settlement for ever. The test caught it; nothing else
would have.

**Cutting and settling are `ADMIN_SECRET`, not `OWNER`.** `OWNER` is the *organizer's* top role,
so an OWNER-gated settle button lets an organizer write themselves a receipt for money they never
received. `requireAdminSecret()` (`src/lib/auth.ts`) is the first real `/api/admin/*` guard —
constant-time, and **fails closed when `ADMIN_SECRET` is unset**, deliberately inverting the
`isXConfigured()` convention because a missing key must never widen access. It is also the helper
GO-TO-MARKET.md:346 needs for moving the platform-fee fields off organizer self-service.

### Check-in

Check-in is another conditional update:

```sql
UPDATE "Ticket" SET "checkedInAt" = now(), "checkedInBy" = $adminId
WHERE id = $id AND "checkedInAt" IS NULL AND status = 'ISSUED'
```

Zero rows affected → already scanned, and the scanner must show *when* and *by whom*, not a
generic error. That distinction is the whole replay defence at the door.

QR payload is `{keyVersion}.{ticketId}.{HMAC-SHA256(keyVersion.ticketId)}` — signed, not
encrypted, and carrying no PII. It is separate from `Ticket.token`, the bearer credential for
the wallet page, which never appears in the QR. `TICKET_SIGNING_SECRET` accepts two shapes:

```
"abc123…"                     → one key, version "v1" (what production holds)
"v2:newsecret,v1:oldsecret"   → rotation in progress
```

The first entry signs; every entry verifies. Rotation is prepend → deploy → wait out the old
QRs → drop. `signTicketQr()` returns `null` rather than throwing when no key is configured.

### The labelled QR — the caption is in the pixels, not the page

`src/lib/qr-label/` renders the QR with four lines under it — event title, `SAT 05 SEPT ·
09:30 IST`, `attendee · tier · code`, and `Powered by IntelliForge` — **baked into the PNG
bytes**. Both surfaces use it: `/t/[token]` (U=12 → 540×684) and the ticket email
(U=8 → 360×456). The reason it is in the image rather than beside it is that the page already
tells people to screenshot the QR, and a bare square that has left its page identifies nothing.

**The credit is constant ink, not a `TicketLabel` field.** `PLATFORM_CREDIT` is a module
constant in `svg.ts`, so no caller — organizer input included — can write a free-text line onto
a credential. It is the smallest type on the plate and the only non-black ink on it (`#7a7a7a`),
because DESIGN.md §7.1 gives this plate to the scanner: the credit must never compete with
`Ticket.code`, which is what a door operator retypes when a camera will not focus. Branding
placed *beside* the image — a line on `/t/[token]`, a footer in the mail — is exactly the ink
that does not survive the screenshot, which is the same argument the attendee's own name is
baked in for. Adding a line moved `CANVAS_BOTTOM` from 14 to 16 modules, hence the new heights
above and `LAYOUT_VERSION = "qr-label-2"` (it is in the render cache key, so old pixels are
never served against a new layout).

**The SVG contains only `<rect>` and `<path>` — never `<text>`.** An SVG with `<text>` sends
librsvg through pango/fontconfig, whose family matching is fuzzy: an unresolvable font renders
tofu *without throwing*, so the try/catch fallback never fires and the caption ships as
garbage. With no `<text>` node that code path is never entered — no fontconfig, no system
fonts, identical output on Windows and on Vercel. `fontkit` converts glyphs to outlines and
`sharp` rasterizes. A consequence worth keeping: no user string ever reaches the markup, so
SVG injection through an event title is structurally impossible rather than escaped-and-hoped.

Fonts are **base64 in a generated `.ts` module**, not files read at runtime. `outputFileTracingIncludes`
would work until someone added a route — the email path is reachable from the Razorpay webhook
and the cron routes — and a missed entry is a prod-only ENOENT that our own fallback swallows
into a silently unlabelled QR. Regenerate with `node scripts/build-label-fonts.mjs`, which
verifies its own output and exits non-zero rather than emitting a font that renders nothing.

Three numbers are load-bearing, and all three have a test that fails if they move:

- **Quiet zone is 4 modules**, per ISO/IEC 18004. It used to be `margin: 1`, propped up by
  `bg-white p-3` on the `<img>` — and CSS padding does not travel with a screenshot. The
  fallback path uses `margin: 4` too.
- **Integer px per module.** Passing `qrcode`'s `width:` makes it scale by nearest-neighbour to
  a pixel target and emit modules unevenly 13 or 14 px wide. The test asserts *zero* antialiased
  pixels inside the symbol band — a decode test is far too tolerant to catch this. **The plain-QR
  fallbacks use `scale:` (px per module), never `width:`** — a pixel width is integer-clean only
  at one symbol version, and `width: 540` silently becomes 11.02 px/module at N=41.
- **The email `<img>` is 232×294, derived from the returned dimensions, not hardcoded.** The
  canvas grew from 39 to 45 modules, so leaving it at `width="200"` would shrink the symbol from
  190 to 164 CSS px — a 14% scannability regression in the surface that matters most.

**Never render tofu, and never blank a line to avoid it.** The vendored faces are Latin-1 plus
Latin Ext-A, so coverage is filtered **per character, after NFC normalisation** — an uncoverable
code point is dropped and the whitespace it leaves collapsed, so `Fest 🎉 2026` renders as
`Fest 2026` rather than as an empty first line. Line 3 filters **per segment**, splitting on
`" · "`: a Devanagari name disappears while the tier and the code survive. That matters because
the code is what a door operator types into manual check-in when a camera will not focus, and the
earlier all-or-nothing gate dropped the entire line — code included — for a tier merely named
`₹499 Early Bird`. A line that filters down to empty is dropped and its slot kept, so the canvas
height stays a function of geometry rather than content. Never transliterated: guessing a
romanisation of somebody's name is worse than omitting it.

Known gap: **JetBrains Mono carries no U+20B9 upstream**, so `₹` survives on the title line and is
filtered from lines 2–3 — `₹500 Tier` reads as `500 Tier`. Closing that needs a mono face with the
glyph or per-glyph fallback across the two faces, not a wider subset.

The renderers return `null` rather than throwing, like `signTicketQr()`, and both callers fall
back to a plain QR: an unlabelled QR scans, a missing one does not. **`sharp` is imported
dynamically inside that try/catch, and deliberately not statically.** It is a native addon that
throws at *module evaluation* when its platform binary is missing or mismatched — the most common
way sharp fails — and a static import puts that throw outside every fallback, 500-ing the page
someone is holding up at a door. `fontkit` stays static because it is pure JS: if it fails to
load, no fallback helps.

**The caption is a snapshot; the manifest is the authority.** A ticket handed on after delivery
keeps an already-emailed image showing the previous holder's name. That is the same gap
PRODUCTION-HARDENING §1.7 already records for the name at the door — the ticket scans green
either way, and single-use check-in is the actual defence. Do not treat the baked name as an
identity credential.

**One property changed.** The QR *payload* still carries no PII. The *image* now does — a
forwarded PNG leaks the attendee's name where it used to leak an opaque id. That is the
feature, and it grants no capability the symbol did not already carry.

### The event composer — one screen, three calls

`/dashboard/events/new` is `event-composer.tsx`, not `event-form.tsx`. **`EventForm` is now
edit-only** and still carries the full field set on `/dashboard/events/[id]`; the composer is a
deliberately smaller field set *plus a first ticket type*. They are not two copies of one form —
what they genuinely share (`useMapPin`, `ImageUploadField`, the Zod schemas) is imported.

It exists because creating an event took three screens, and the middle one was a dead end: you
filled a fourteen-field form, got redirected, and met a red panel saying the event could not be
published because it had nothing to sell. That panel asks a first-time organizer to already know
that "an event" and "a thing somebody can buy" are two rows.

**One submit, three calls, no transaction:** `POST /api/events` → `POST /api/events/{id}/tiers`
→ `PATCH /api/events/{id} {status:"PUBLISHED"}` (only if the Visibility chip says so). No server
route does all three, and adding one would put a multi-write path beside the money path for a
screen that runs once per event. What has to be right instead is the **failure semantics, which
are asymmetric**:

- **Call 1 fails** — nothing was created. Stay on the composer, render the message verbatim,
  release `pending`.
- **Call 2 or 3 fails** — the event *exists*. Navigate to `/dashboard/events/{id}` with the
  reason toasted, and never release `pending`. Staying put invites a resubmit that earns the slug
  409 and reads as "it never worked" when half of it did; the event page has `TierEditor` and
  `PublishToggle` on it already, so that is where the fix is.

**"Publish now" disables itself** when the rail is `UPI_VPA` and the org has no `collectionVpa`,
rather than letting call 3 earn the 409. That cross-table invariant lives in
`PATCH /api/events/[id]` and Postgres cannot express it, so the UI pre-empting it is the only
place the *avoidance* is observable — `event-composer.spec.ts` asserts it.

**Empty means the default, in both directions.** The Ticket price row reads "Free" at rest and
the Capacity row reads "Unlimited", because an empty box *is* that default. One control per row,
no mode toggle that can disagree with the value beside it. `TierEditor` follows the same rule for
capacity, or an organizer learns it on create and is refused on edit.

**"Unlimited" is a label over `UNLIMITED_CAPACITY` (1,000,000).** There is no unlimited in the
schema — `quantityTotal` is a required non-nullable `Int` and `TicketType_quantity_check` backs
the counters — and modelling a true absence would mean a nullable column, a migration relaxing
that CHECK, and an audit of every read in `src/lib/inventory.ts`. So: no schema change, and two
consequences to know rather than discover. It is exactly `tierBase.quantityTotal`'s Zod maximum,
so an unlimited tier sits at the ceiling and cannot be raised. And **exports and the API report
the number; only the UI says the word.**

`isUnlimitedCapacity()` is a *floor* (`UNLIMITED_CAPACITY_FLOOR`, 100,000), not an equality
test, and that is load-bearing: availability is `quantityTotal - held - sold`, so an unlimited
tier stops equalling the sentinel the moment somebody buys a seat. An equality test renders
"Unlimited" on the dashboard and "999,993 available" on `/e/[slug]` for the same tier — and only
the public half is wrong, which is the half nobody on the team is looking at.

**The visual label goes; the accessible label never does.** The composer is chromeless, and
`composer-parts.tsx` is a deliberate variant of `form-parts.tsx` (DESIGN.md §4 carries the
entry). Every row still renders a real `<Label htmlFor>` — `sr-only` on a chromeless row, drawn
on an options row — wired through the *same* `fieldA11y()` the labelled forms use. The page's
`<h1>` is `sr-only` for the same reason. `event-composer.spec.ts`'s first test asserts every
control is reachable by `getByLabel`, and it is the thing standing between this design and a
form nobody can fill in without a mouse. **This shape does not spread** to other dashboard
forms; a settings screen read once a quarter earns nothing by hiding its labels.

**No "Require approval" toggle**, despite the design being mimicked having one — nothing in the
schema backs approval, and DESIGN.md §7.6 rules out shipping a control that does not work. Its
row went to "How buyers pay". Public/Private became Draft/Publish now, which is the status
transition this product actually has.

The dates are a date box beside a time box, recombined by a private `joinDateTime` before
`zonedInputToIso`. **That adds no time arithmetic** — `format.ts`'s two-pass offset correction
stays the only implementation. The `.slice(0, 5)` in it is not tidying: an `<input type="time">`
emits `HH:mm:ss` when a seconds step is in play, and `zonedInputToIso` returns `null` for
anything longer, which surfaces as "That date could not be read" on a field filled in correctly.
The prefilled window arrives as **ISO props computed in the page**, because a clock read anywhere
in a client component is either a hydration mismatch or a `setState` in an effect (which the
React compiler lint rejects outright).

### Branding uploads — the filename is not evidence

An organizer sets `Organization.logoUrl` and `Event.bannerUrl` either by pasting a URL or by
uploading a file. **Both paths write the same free-text column**, and the paste path is retained
deliberately: an organizer already serving their logo from their own CDN must keep working, and
`optionalUrl` therefore stays permissive rather than being narrowed to our blob host. The
consequence to keep in mind is the converse — **a stored `logoUrl` / `bannerUrl` is not evidence
that the image went through our pipeline**, so no later code may reason "it is a blob URL, so it
is safe" and skip a check on that basis.

`src/lib/blob.ts` is the only writer. It follows the `isXConfigured()` convention exactly, and
`uploadBrandImage()` returns a typed failure rather than throwing — a branding upload must not be
able to 500 the settings page.

**Magic bytes decide the format; the filename and the browser's `content-type` decide nothing.**
Both are chosen by the uploader, and a `.zip` renamed `logo.png` arrives with a perfectly
plausible `image/png` on the part header. The allowlist is PNG, JPEG and WebP, each matched on
its signature. Two details are load-bearing and each has a test:

- **WebP needs `WEBP` at offset 8, not just `RIFF` at 0.** WAV, AVI and ANI are RIFF containers
  too, so the short check accepts all of them.
- **The PNG signature is all eight bytes.** A four-byte check passes on anything beginning
  `PNG`, which is trivially stapled to the front of an arbitrary payload.

**SVG is refused**, for three independent reasons: it is XML text with no magic number, so it
defeats the control above; it can carry `<script>` that runs when the stored URL is opened
directly; and WhatsApp, Slack and iMessage do not render it in a share card, so an SVG logo would
silently produce a blank preview on both fields that feed OpenGraph. The free-text field still
accepts an SVG *URL* — that is the existing posture and this did not change it.

**`sharp` re-encodes, and that is a privacy control as much as a validation one.** A banner
photographed on a phone carries GPS coordinates, and the stored object is world-readable at a
stable URL for ever. Three rules:

- **`.rotate()` with no argument, before the resize.** Orientation lives in EXIF, so stripping
  EXIF without auto-orienting first ships every portrait phone photo sideways — silently, because
  the file is otherwise valid. `tests/unit/blob.test.ts` builds its fixture with
  `withMetadata({ orientation })`; `withExif({ IFD0: { Orientation } })` writes a tag sharp reads
  back as `1`, so that fixture would pass against an implementation with no `.rotate()` at all.
- **Contain, never crop.** DESIGN.md's 16:7 is a *display* contract that `EventBanner`'s CSS
  already keeps. Cropping server-side destroys the part of a poster the organizer cared about,
  unrecoverably and with nothing in the form to say it happened.
- **The re-encode is opportunistic.** `sharp` is dynamically imported inside a try/catch for the
  same reason `qr-label` does it — a native addon throws at *module evaluation*, outside any
  catch around the call. When it will not load, the upload proceeds on the magic-byte verdict and
  the original bytes are stored, with `width`/`height` reported as `0`. **EXIF is not stripped on
  that path** (PRODUCTION-HARDENING §5). A degraded upload beats one packaging accident taking
  the whole feature down.

**The upload commits a blob; only Save writes the URL.** Abandoning the form therefore leaves an
orphan, and orphans are *accepted* — see PRODUCTION-HARDENING §5 for the arithmetic. Do not add a
cleanup cron (`vercel.json` is `{ "crons": [] }` and stays that way) and do not delete on replace:
the URL being replaced may already be live on a public page and an OpenGraph card.

**Two routes, not one switching on a body field** — `POST /api/org/logo` (OWNER, matching
`PUT /api/org`) and `POST /api/org/event-banner` (MANAGER, matching the event routes). Each floor
is a literal first statement, so `grep -rn "requireRole" src/app/api/` still enumerates the
authorization boundary. The banner route lives under `/api/org` rather than `/api/events/[id]`
because **the cover is chosen before the event row exists**: `event-composer.tsx` uploads it as
the first thing on the create screen, so an id-scoped route is unusable in the half of the flow
that matters most. (This used to say "`event-form.tsx` is one component for create and edit".
The composer split those apart and made the argument *stronger*, not weaker — do not read the
split as licence to move the route.)

**Multipart is the first thing here that gets no CORS preflight.** Every other mutation sends
`content-type: application/json`, which is a non-simple type a cross-origin page cannot post at
all. `multipart/form-data` is simple, so the upload routes check `Origin`. Clerk's `SameSite=Lax`
cookie already blocks the attack on the *branding* routes, but that is somebody else's default
defending an endpoint we own — and the attendee upload route below has no cookie at all, which is
why `originAllowed()` moved out of `_upload.ts` into `src/lib/upload-origin.ts` once a third caller
appeared.

### Registration file uploads — the same bytes, the opposite exposure

A `RegistrationField` of type `FILE` lets an attendee attach a PDF or a photo — a medical
declaration, an ID, a signed consent. The form engine has validated these since it shipped
(`FIELD_VALIDATORS.FILE`, `MAX_FILE_BYTES`, `ALLOWED_FILE_EXTENSIONS`); what did not exist was
anything that touched bytes, so checkout took the whole event off sale rather than render an
input that could not work. That guard survives as `hasUnavailableFileField()` (renamed from
`hasUnsupportedField()`) and now asks a **configuration** question rather than a type one: a FILE
field is refused only where `BLOB_READ_WRITE_TOKEN` is unset, so a bare clone still degrades
gracefully instead of pretending to collect.

**`uploadRegistrationFile()` is a separate function from `uploadBrandImage()`, and the separation
is the security control.** They differ on every axis: public vs **private** access, an
authenticated admin vs an **anonymous attendee**, three raster formats vs five including PDF, and
a logo the organizer publishes vs somebody's medical form. Merging them behind an `access` flag
would put that distinction one careless edit away from publishing attendee PII at a permanent URL.
It is the same argument `collectionVpa` and `payoutVpa` get: same string shape, opposite exposure
class, so keep them structurally apart rather than parameterised.

**One signature table, two policies.** `sniffImageFormat()` and `sniffRegistrationFormat()` filter
the same `MAGIC` array by allowed extension. A second copy of the table is how a fix to the RIFF
trap lands on one caller and silently misses the other. Two entries carry that trap forward:

- **PDF** is `%PDF-`, five bytes, unremarkable.
- **HEIC** needs `ftyp` at offset 4 **and** a brand of `heic`/`heix`/`hevc`/`mif1` at offset 8.
  `ftyp` alone is the ISO base media container and matches MP4, MOV, 3GP and AVIF too — exactly as
  bare `RIFF` matches WAV and AVI. Refusing HEIC outright was not an option: it is what every
  recent iPhone shoots by default.

**The extension must agree with the bytes.** `ALLOWED_FILE_CONTENT_TYPES` existed with no consumer
until `extensionMatchesBytes()`; a `.pdf` holding JPEG bytes is refused rather than silently
relabelled, because `FileAnswer.name` is what the organizer clicks and what the download is named,
and a filename that lies is one the organizer cannot debug.

**PDF and HEIC are stored as received.** A PDF cannot go through `sharp`; HEIC is passed through
because `reencode()` picks its encoder from the mime and has no HEIC branch, so it would emit JPEG
bytes under a `.heic` name — the very failure the check above exists to prevent — and because
libheif is not on every deploy. **EXIF survives on both**, recorded in PRODUCTION-HARDENING §5.

**The gate is not a hold, and it cannot be.** `POST /api/checkout/upload` is the second
DoS-shaped endpoint after `/api/checkout/hold`: public, unauthenticated, spending billed storage
before any money moves. The obvious gate — require a live `holdId` — is unreachable, because
`createPendingOrder()` runs `validateSubmission()` *before* `takeHold()`, so the file's URL must
already exist when the hold request is made. Gating on a hold would mean splitting answer
validation across two requests (breaking the engine's second invariant) or reserving seats for
anyone who merely clicks into checkout. So the gate is everything else, cheapest first: `Origin`,
a 5/min per-IP limit, **the event is PUBLISHED and `endsAt > now`** (the same predicate `takeHold()`
refuses on), and **the field is a live `FILE` field on that event** — which is what stops the
endpoint being generic storage.

**Its refusals are deliberately vague where every other route's are specific.** A missing event and
a draft one give one answer; a missing field and a wrong-typed one give another. This endpoint is
anonymous, so a precise message turns it into an oracle for walking ids and mapping unpublished
events. The organizer-facing routes stay specific because they are already role-gated.

**The upload fires once per submit, never per file pick.** `FieldInput` holds the chosen `File` and
each surface's submit handler sends it — which is also what keeps the renderer shared with the
transfer claim page, per the "one definition" rule.

**The unconfigured refusal is a UX property, not a control — and that is fine here.**
`hasUnavailableFileField()` is called in `checkout-data.ts` for the page and nowhere in
`/api/checkout/hold`, so a hand-forged `FileAnswer` posted directly at an unconfigured deployment
is not refused *for that reason*: `FIELD_VALIDATORS.FILE` takes any `z.url()`, and the row is
written. Nothing is exploitable downstream, because `registrationPathnameFromUrl()` refuses to
sign anything that is not a Blob URL under the registration prefix — the forged answer simply
503s when an organizer clicks it. Worth knowing before someone "hardens" the hold route on the
assumption the browser refusal was load-bearing.

**Reading one back is `GET /api/orders/[id]/files/[fieldId]`** (MANAGER+, org-scoped), which 302s
to a signed URL valid for minutes. The raw blob URL is never server-rendered into dashboard HTML —
same argument as `OrderTicketRow` carrying no `Ticket.token`: a credential in the page is exposed
on every visit, not only when somebody clicks.

### The PWA and the door scanner

The app installs as a PWA, and `manifest.webmanifest` sets `start_url: "/scan"` on purpose:
installing is a **staff** action, not an attendee one. Attendees have no accounts and reach a
ticket through a link — an installed icon would be one more thing to lose.

`public/sw.js` is hand-written; there is no Workbox. The rules it encodes:

- **`/api/*` is never cached.** Inventory, check-in state and order status are exactly the
  things a stale answer gets wrong, and a scanner that reads a cached "not yet checked in"
  admits someone twice.
- `/t/<token>` is stale-while-revalidate — a wallet page already opened must render in a
  basement. `/_next/static/`, `/icons/` and the manifest are cache-first (content-hashed or
  immutable); navigations are network-first with `/offline` as the fallback.

**The scanner never holds `TICKET_SIGNING_SECRET`.** The server signs each QR when it cuts the
manifest, and `verifyAgainstManifest()` in `src/lib/scanner-store.ts` is a map lookup plus a
string comparison. A stolen scanner phone therefore cannot mint a ticket — it can only
recognise ones the server already issued. Keep it that way: moving verification server-side
breaks the door, and moving the secret client-side breaks the whole scheme.

Its five refusals are deliberately distinct and must stay that way — `WRONG_KEY` (a key this
list does not have: re-download) reads very differently at a door from `BAD_SIGNATURE` (a
forgery), and collapsing them turns an operator mistake into a turned-away attendee.
`tests/unit/scanner-store.test.ts` pins each one. **But `WRONG_KEY` is not an admit, and its card
must never say so.** The key-version check runs *before* the revoked and HMAC checks, so a
refunded ticket's QR with `v1.` rewritten to `v2.` lands there with nothing checked. Until
2026-12-09 that card told volunteers the code was "probably fine — do not turn anyone away"; it
is now **Can't verify**, admits nobody, and offers Search by name, which runs the normal checks.

**Record before send, always.** `useCheckinQueue` writes every scan to IndexedDB *before* any
request, even when online — the post-then-fallback ordering loses the record whenever the tab
dies mid-request, which is precisely when a struggling phone kills tabs. On drain, **409 marks
an entry `sent`, not `failed`**: the check-in endpoint is a conditional UPDATE, so a
redelivered entry meaning "already checked in" is success from the queue's point of view.

`public/zxing_reader.wasm` is **gitignored and copied out of `node_modules` by
`scripts/sync-zxing-wasm.mjs`** on `postinstall` and `build`. Committing it lets the binary
drift from the `zxing-wasm` JS that loads it, and an ABI mismatch is a scanner that decodes
nothing, discovered at a venue. It is served from our own origin rather than the package's
default CDN so the first scan of the evening does not need the internet.

`/scan/[eventId]` renders no server data and enforces no server-side auth, deliberately: it
must render from cache with no network. The credential is the PIN token in the client's own
storage, and `requireScannerAccess()` checks it on the manifest and on every check-in — the
page alone is a viewfinder that can neither download a list nor record anything.

#### The scanner screen — verdicts, sync and the camera gates (2026-12-09)

The phone-first redesign (PR #28; `docs/scanner/HANDOVER.md` is the full record) moved every
decision out of the screen. Rules a later edit must not break, each with a test:

- **Every verdict comes from `src/lib/scan-resolve.ts`**, which is pure — no clock, no network,
  no IndexedDB. The screen performs at most one side effect per scan (record-then-send, or a
  lookup) and passes the outcome back in through `resolveServerAnswer()` /
  `resolveLookupAnswer()`. Card wording is `verdict-copy.ts`, also pure; `verdict-card.tsx` is
  layout only. Nothing in a component decides that a ticket is admitted.
- **A refusal the server already gave this phone is remembered.** `refusedOnPhone()` reads failed
  queue entries carrying a `rejectedReason` and is consulted on every path — QR, typed code, the
  order picker, both meal paths, search badges and the progress count (`revokedIds()`). Without
  it a rescan before the next delta reads green on a ticket the server just refused. A failed
  entry with **no** reason (an abandoned lookup) says nothing about the ticket and must not be
  treated as a refusal.
- **A live send owns its queue entry.** `recordThenSend()` adds the entry id to
  `SyncDeps.inFlight` right after the IndexedDB write and removes it only once the outcome is
  written; `drainQueue()` skips claimed ids. Without it a drain sends the same entry, commits
  first, and the live scan reads amber "Already in" against its own check-in.
  `checkin-queue-flush.test.ts` was mutation-checked against this.
- **A lookup the phone gave up on may still have committed.** `resolveLookupAnswer()` turns that
  409 into a green admit marked `recovered` only when an abandoned try for that code exists, the
  operator label matches `answer.by`, and it is within 10 minutes. Anything else stays amber.
- **The delta has a cursor.** The phone stores `deltaSince` (the last cut's `issuedAt`) and asks
  from `nextDeltaSince()`, 60 s (`MANIFEST_DELTA_OVERLAP_MS`) before it. Both manifest routes take
  `issuedAt` **before** their queries, so a check-in committing mid-query is inside the next
  window rather than lost between two. A delta list that comes back at `MANIFEST_DELTA_LIMIT`
  (10,000) is treated as truncated (`deltaTruncated()`) and triggers a full download — never
  applied as if complete.
- **The camera is gated, not just hidden.** A QR sighting is dropped while a card is showing,
  while any `ScanSheet` is open (`scanSheetOpen()`, a module-level count), while a scan is in
  flight (`busyRef` is a **count**, not a boolean) or while an order-picker batch runs. A camera
  that keeps decoding behind a sheet checks people in with the card rendered underneath, unseen
  and unannounced.
- **The "Scanned by" label never falls back to an email.** `checkedInByLabel()` ships to every PIN
  phone; a missing name reads "an organizer", capped at `CHECKED_IN_BY_MAX` (60).

Known gaps, deliberately not fixed: USB/Bluetooth scanners that type into the page (focus sits on
"Back to scanning", so their Enter dismisses a card); key rotation (the manifest carries one
`keyVersion`, so old-key tickets read Can't verify for the whole rotation); every poll still
rewrites the whole cached manifest record. Undo and Allow re-entry are designed in
`docs/scanner/PROPOSAL-undo-reentry.md` and need a migration — not built. **No real two-phone check
at a real door has been done yet**; the e2e suite runs in headless Chromium, which has no camera.

### Multi-tenant isolation

Every tenant-scoped table has a `NOT NULL orgId` FK to `Organization` (`ON DELETE CASCADE`),
enforced at the Postgres level — orphan rows are structurally impossible. `orgId` is
assigned at write time from the session; **never trust a client-supplied org id**.

Reads are scoped by an explicit `where: { orgId: session.orgId }` on every query. There is
deliberately no Prisma middleware doing this invisibly — an invisible guard is one raw query
away from being bypassed silently, and an explicit clause is greppable.

### Auth boundaries

`src/middleware.ts` decides exactly one thing: does this request need a signed-in Clerk user.
It uses `createRouteMatcher`, but only for that question — **authorization never happens
there**, because a path pattern that drifts from real routing leaves a route silently
unguarded (BLUEPRINT §3.2 "Amended 2026-08-01"). Default posture is PUBLIC; the protected set
is explicit and everything else falls through. Signed-out browsers get a redirect to
`/sign-in`; signed-out API calls get the same JSON 401 shape as every other error.

Authorization is `requireRole()` in `src/lib/auth.ts`, called as the **first statement** of
every protected handler:

```ts
const session = await requireRole("MANAGER");   // no request argument
```

Roles are ranked, not compared for equality: `OWNER (3) > MANAGER (2) > SCANNER (1)`, so
`requireRole("MANAGER")` admits OWNER and MANAGER. `requireRole("SCANNER")` is the "any
admin" floor (used by `GET /api/org`). A new role added to the enum without a rank is a type
error, not a silent bypass. The `Admin` row — not a Clerk session claim — is the source of
truth for role and org, because claims are cached in the token and go stale for up to a
minute after a demotion.

**One Clerk user belongs to exactly one organization.** `Admin.clerkUserId` is `@unique`
*globally*, not scoped to `orgId`, so there is no multi-org membership and no way to add somebody
to a second one. In practice that means one Google login per organization — ten orgs, ten logins.
There is also no team-management screen: `POST /api/org/bootstrap` is the only thing that ever
writes an `Admin` row, and its purpose is a Clerk user with *none*, so `MANAGER` and `SCANNER`
exist in the enum and nobody can be given one.

Both gaps, and why the obvious fix (moving an `Admin` row) is the one thing that must not be
done, are costed in [PLAN-TEAMS-AND-ORGS.md](PLAN-TEAMS-AND-ORGS.md).

`grep -rn "requireRole\|requireSession" src/app/api/` enumerates every guarded route; a
handler without one is a visible omission. `POST /api/org/bootstrap` is the sole exception —
its whole point is a Clerk user who has no `Admin` row yet — and it is rate-limited instead.

Webhook and cron routes are public in middleware and verify themselves: cron checks
`Authorization: Bearer ${CRON_SECRET}`, Razorpay checks its HMAC, and `/api/admin/*` checks
`ADMIN_SECRET` through `requireAdminSecret()` — since 2026-08-28, no longer a future tense.

**`requireAdminSecret()` is a different axis of authority from `AdminRole`, and it fails closed.**
`OWNER` is the *organizer's* top role — "runs this organization", not "runs the platform" — so an
action where the organizer is the interested party cannot be OWNER-gated without becoming
self-attested. It throws like `requireRole()`, so `withApiErrors()` is still the only thing
turning a failure into a response, and an unset `ADMIN_SECRET` refuses **every** request rather
than admitting them. That deliberately inverts the `isXConfigured()` convention: that convention
exists so the app *boots* without an integration, and a missing key must never widen access.

Attendees have **no accounts**. A ticket is a bearer token at `/t/[token]` — 32 random bytes,
unguessable, revocable by regeneration. Do not add attendee auth without revisiting
BLUEPRINT.md §2.

### Registration forms

`RegistrationField` rows are **archived, never deleted** (`archivedAt`) — hard-deleting a
field orphans answers already collected. `TicketType` follows the same rule. The field schema
is snapshotted onto `Order.formSnapshot` at checkout, and exports render from the snapshot,
not the live field list. Validation Zod schemas are generated from the field list by
`src/lib/registration-forms.ts`; client and server call the same function so they cannot
disagree.

**Two policy checks run after the shape checks pass, and both are optional context the caller
supplies** — `validateSubmission()` stays pure and queries nothing:

- **Age floors.** `TicketType.minAgeYears` is compared against the answer to whichever field
  carries the `DATE_OF_BIRTH` semantic. Three rules, each with a test in
  `tests/unit/eligibility.test.ts`: age is measured **at `Event.startsAt`**, not at purchase
  ("age on race day" is what every event means, and measuring at checkout sells a ticket you then
  refuse at the gate); the arithmetic is **calendar-based, never `/365.25`**, because the people
  it judges are by definition sitting on the boundary and a duration is wrong for every leap-day
  birthday; and a floor **never makes an optional question mandatory** — an unanswered birthday
  is `required`'s business, not the floor's.

  **A floor on an event with no `DATE_OF_BIRTH` field is not enforced.** It cannot be evaluated,
  and refusing every buyer on a misconfigured tier is worse than admitting one who is too young;
  the tier editor warns instead. Note the caller resolves *which* field is the date of birth and
  passes its id — `FormFieldDef` carries no `semantic`, deliberately, because that type describes
  how to render and validate one answer.

- **Approximate option caps.** `RegistrationField.optionLimits` is a sparse `option → cap` map,
  counted against existing answers on `PAID`/`PENDING` orders. **Approximate is the design, not a
  limitation:** making it exact means counting inside the tier lock, and `persistAnswers` is
  ordered *before* `consumeHold()` precisely to keep that window short. Overselling a seat means
  somebody paid and cannot get in; overselling size M means ordering six more mediums. So there
  is no counter column and no CHECK on a tally — the count is derived, which is also why an
  abandoned cart gives its size back with nothing to release. Every surface that shows a
  remaining count says "approximate".

`Order.formSnapshot` also carries a `checkout` envelope (the ticket plan, attendee list and
validated submission) — everything `markOrderPaid()` needs that a Razorpay webhook cannot
possibly supply. `restoreForm()` parses non-strictly and strips it, so the snapshot round trip
is unaffected; `tests/unit/checkout.test.ts` asserts that rather than assuming it.

### Notifications

All outbound attendee communication goes through the single orchestrator
`notify(recipient, type, message, context)` in `src/lib/notifications.ts`, which fans out to
email (AgentMail) and WhatsApp, respects opt-in, and writes a `NotificationLog` row.
**Never call the AgentMail client directly from a route or cron job.** It never throws —
callers are payment paths where an exception is the expensive failure.

The log row is written `PENDING` *before* the send and finalised `SENT`/`FAILED` after. A
crash then leaves a visible "we may have sent this", which beats the opposite ordering's "a
real email reached a real person and there is no record of it".

WhatsApp goes through `src/lib/whatsapp-hub.ts`, which exists (2026-08-18) and which only
`notify()` may import. The app holds no Meta secrets — it is tenant `events` of the central hub
on Fly, and the hub requires an opt-in row before it will send. **Nothing is configured, so
`deliverWhatsApp()` returns `NOT_CONFIGURED` on every call**; and even configured, only approved
templates go out, because outside Meta's 24h customer-initiated window a template is the one
thing the hub can deliver. That is why there is no `sendWhatsAppText()` to reach for.

**The manual WhatsApp rail is a link, and shares nothing with the hub but the app it lands in.**
`src/lib/whatsapp-share.ts` builds a `https://wa.me/?text=…` click-to-chat URL — Meta's
documented scheme — and the "Send to my WhatsApp" button on `/t/[token]` is an `<a>` pointing at
it. Nothing is sent by us: the holder's own WhatsApp opens with the message composed and *they*
pick the chat (its first entry being their own, which is the whole point — a ticket link is easy
to lose in a mail app and easy to find in a chat). So it needs no hub key, no opt-in row, no
approved template and no `NotificationLog`, and it therefore works on a bare clone with every
integration unset, which is the one thing `notify()`'s WhatsApp channel cannot do today.

Three properties are load-bearing, and `tests/unit/whatsapp-share.test.ts` pins each:

- **The body is percent-encoded whole.** An event title containing `&` would otherwise close the
  `text` parameter and drop the *tail* of the message — the ticket link, i.e. all of the payload —
  while still producing a URL that opens WhatsApp and looks like it worked. Same failure shape as
  an unencoded `&` in `buildUpiIntentUri()`, minus the money.
- **A phone is stripped, never normalized.** `wa.me` wants digits with no `+`, so an E.164 string
  loses its plus and *anything else yields no recipient at all* — the picker opens instead.
  Guessing `+91` onto a bare 10-digit number would open a chat with a real stranger and paste
  somebody's bearer token into it; a picker is an inconvenience, the wrong chat is unrecoverable.
- **The cap is stated in the message.** A large order lists `SHARE_TICKET_LIMIT` tickets and then
  says how many it left out, rather than trusting a URL length nobody agrees on. Same posture as
  the order list's "showing 101–150 of 587" — name what is not in view rather than imply there is
  nothing more.

The link is resolved against `window.location.origin` (falling back to `siteUrl()` for the server
render), which is **not** a relaxation of `unusableBaseUrl()`: that guard exists because a link
*mailed* to a third party is dead on arrival with no way for them to tell, whereas here the sender
reads the message first, on the device that just loaded the origin being pasted.

**The organizer half is `GET /api/orders/[id]/whatsapp-forward`, and it is a read.** MANAGER+,
org-scoped, no rate limit and nothing written, because nothing is sent — it returns one finished
`wa.me` URL per current holder and `whatsapp-forward-button.tsx` reveals them for the organizer to
open in their own WhatsApp. That is the button that works while the hub is unconfigured, which is
every contact today.

Four decisions in it are load-bearing:

- **A transferred ticket's link never travels in the buyer's message.** `buildOrderForwards()`
  splits an order by `groupByCurrentHolderPhone()`, so a four-seat order with one seat handed on
  produces two links. `claimTransfer()` rotates `Ticket.token` precisely to kill the old holder's
  link, so the buyer's copy of a rotated token is the credential-return failure the email side
  already had — and a *manual* forward has no `NotificationLog` to notice it afterwards. The tests
  assert the absence of the other holder's token, not just the presence of the right one.
- **A holder with no number gets their own picker link, never a shared one.** `phone: null` yields
  `https://wa.me/?text=…`, so WhatsApp asks which chat — useful, since an organizer often has a
  contact the row does not. One merged "unknown numbers" message would be the same leak by another
  route, so every addressless holder is a separate target.
- **There is a route at all because `OrderTicketRow` carries no `Ticket.token`.** Server-rendering
  the links would put a bearer credential for every ticket into the HTML of a page an organizer
  leaves open, on every visit, whether or not anyone forwards anything. Fetching on click narrows
  that to when it is asked for — it cannot close it, since a link *is* the message, which is why
  the response is `no-store, private`.
- **`unusableBaseUrl()` applies here in full**, unlike on the wallet page: the recipient is somebody
  else and cannot tell a `localhost` link from a live one. So this endpoint 502s in local
  development, exactly like `.../resend` and `.../whatsapp` do.

**Grouping by phone now has one definition too.** `groupByCurrentHolderPhone()` joined
`groupByCurrentHolder()` in `src/lib/delivery-recipients.ts` — both thin wrappers over one private
`groupHolders()`, because the rule is about who holds a ticket and no channel changes that.
`POST /api/orders/[id]/whatsapp` had reimplemented it inline and now calls the shared one; a third
copy for the forward link is the drift the one-definition list exists to stop.

The button **reveals links rather than opening WhatsApp directly**, for a mechanical reason worth
keeping: `window.open()` after an `await` has lost its user gesture and is blocked by Safari and
Firefox. The revealed anchors put the gesture back on the click that actually leaves the page, and
they also let the panel say who each message is for before one is sent — which is the same
state-before-action posture `DeliveryPanel` already takes for email.

### Ticket delivery — three rules learned the hard way

Each of these was a live failure on a real paid order, not a precaution.

**1. `fulfillOrder()` resolves the handler itself. Do not "restore" self-registration.**
`ticket-delivery.ts` exports `deliverOrder`; `fulfillOrder()` reaches it through a lazy
`await import()`. It used to register itself at module scope with `setOrderDeliveryHandler()`,
imported for the side effect from `src/instrumentation.ts` — which works in one long-lived
process and silently does not once the app is bundled per route. The route's bundle holds its
*own* module instance of `checkout.ts`, whose `deliveryHandler` was never assigned. One
mutation, two instances, reader sees null. The order was PAID with a ticket minted and the
buyer got nothing but a `DELIVERY_PENDING` string nobody was watching. Reading the export
directly is immune to module identity; the import stays dynamic so the money path keeps no
static dependency on the email stack. `setOrderDeliveryHandler()` still wins when called
explicitly, including with `null`, which is what the tests use.

**2. Never compose a ticket link against a localhost origin.** `NEXT_PUBLIC_APP_URL` falls
back to `http://localhost:3000`, which is correct for rendering and catastrophic for mail: a
ticket email's entire value is a link, and a dead one is indistinguishable from a live one
until the buyer taps it. `deliverOrder()` refuses `localhost` / `127.0.0.1` / `::1` / `.local`
and reports it as a delivery failure. Deliberately not gated on `NODE_ENV` — the machine that
made this mistake was in development; the recipient was not.

**3. The AgentMail `Idempotency-Key` is hashed over the message body, not just the order id.**
`order-{id}` alone dedupes a retry-after-timeout correctly and *also* blocks a corrective
resend for the full 24h key lifetime — which is how a buyer with broken links could not be
sent working ones. Keying on `order-{id}-{sha256(text).slice(0,16)}` keeps identical content
deduped while letting genuinely different content through.

### Ticket transfer — a mutation, never a re-issue

A holder who cannot attend hands their admission on. Driven either by them from `/t/[token]`
or by an organizer from `/dashboard/orders/[id]`; both funnel through `initiateTransfer()` /
`claimTransfer()` in `src/lib/transfers.ts`, so the guards cannot drift between the two
surfaces. The only difference recorded is `TicketTransfer.initiatedByAdminId`.

**The QR survives, and that is why transfer edits the ticket in place.** The payload is
`{keyVersion}.{ticketId}.{HMAC}` — keyed on the ticket id, carrying no PII — so mutating
`attendeeName`/`attendeeEmail` and rotating `token` leaves the signature valid and an
already-downloaded manifest still recognises it. Void-and-reissue would mint an id the manifest
has never seen and the scanner would refuse a legitimate attendee **while offline, at the
door**. Nothing is minted, no counter moves, `quantitySold` is untouched.

**Raising an offer does not touch the ticket.** It moves at *claim* time. The tempting
ordering — void now, hand over later — means an ignored transfer email strands a paid seat
nobody can use and nobody notices, which is exactly the failure PRODUCTION-HARDENING §1.6
records. Until someone claims, the original holder's link keeps working and they can still walk
in.

Four guards, all decided by Postgres rather than a read-then-write:

```
TicketTransfer_one_pending_per_ticket   PARTIAL unique index on (ticketId) WHERE status='PENDING'
TicketTransfer_one_claimed_per_ticket   PARTIAL unique index on (ticketId) WHERE status='CLAIMED'
claim   UPDATE "TicketTransfer" SET status='CLAIMED' WHERE id=$1 AND status='PENDING'
                                                       AND "expiresAt" > now()
                                                       AND NOT EXISTS (prior CLAIMED for ticket)
move    UPDATE "Ticket" SET ... WHERE id=$1 AND status='ISSUED' AND "checkedInAt" IS NULL
```

The partial indexes mean terminal rows accumulate as history while only one live offer exists.
The move is re-checked *inside* the transaction because the holder can walk through the door
between the claim page loading and its submit — a scanned ticket must not then be handed on.

**An event can refuse transfers outright.** `Event.transfersEnabled` is checked in
`initiateTransfer()` and **not in either route** — there are two entry points, holder-driven and
organizer-driven, and the whole reason both funnel through that function is that a guard must not
drift between them. The refusal is `TRANSFERS_DISABLED`, kept apart from `NOT_TRANSFERABLE`
(which is about a refunded or voided *ticket*): one means "check your ticket", the other means
"ask the organizer". An offer already `PENDING` when the switch is flipped **stays claimable** —
`claimTransfer()` does not read the column — because silently stranding a seat somebody has been
told is coming is worse than honouring the last offer.

**A ticket may be handed on exactly once.** A → B is allowed; B → C is not. The two partial
indexes divide the job: PENDING bounds how many offers are *live* (one), CLAIMED bounds how many
ever *complete* (one). CANCELLED and EXPIRED rows are deliberately left unconstrained — a
withdrawn or lapsed offer must not consume the single transfer a holder gets, or one mistyped
address would strand the seat for good, which is the same class of permanent burn that
`Order_org_utr_unique` inflicts when a rejected UPI claim leaves its reference in place.

`initiateTransfer()` counts CLAIMED rows and refuses with `ALREADY_TRANSFERRED`, but **that read
is ergonomics, not the guard.** The `NOT EXISTS` conjunct on the claim latch is what stops an
offer raised *before* this rule shipped: such a row is still PENDING and still claimable, and no
check at initiation can retroactively void it. `tests/unit/transfers.test.ts` reproduces exactly
that state by inserting the row directly, and separately forges a second CLAIMED row to assert
the index itself is armed — without which every application check still passes and the rule
quietly becomes advisory.

**The incoming holder re-answers the per-ticket questions, and their answers replace the
outgoing holder's.** A t-shirt size belonging to somebody who is not coming is merely wrong; an
emergency contact belonging to them is dangerous.

Offers expire at `min(now + 7 days, event end)`. `expireLapsedTransfers()` is cosmetic —
`claimTransfer()` refuses on `expiresAt` regardless; the sweep only stops the dashboard showing
a dead offer as "waiting".

**A transferred ticket is emailed link-only from then on.** The QR survives the hand-over by
design, so the copy in the outgoing holder's inbox keeps scanning; sending another to the new
holder would create a second permanently-valid image and every resend a third.
`deliverOrder()` therefore skips the inline QR for any ticket with a `CLAIMED` transfer — per
ticket, so a four-seat order only loses it on the one that moved. This caps the blast radius; it
does not retract the copy already sent. Single-use check-in and the current-holder name at the
door are the actual defences (PRODUCTION-HARDENING §1.7).

**And it is emailed to its new holder, never again to the buyer.** Delivery is one email per
*current holder*, grouped by `groupByCurrentHolder()` (`src/lib/delivery-recipients.ts`): an
untransferred ticket belongs to the buyer whatever address is on it, a `CLAIMED` one belongs to
whoever `attendeeEmail` now names. An order with one of four seats handed on therefore sends two
emails — three links to the buyer, one to the new holder.

The reason is the rotated token, not politeness. `claimTransfer()` rotates `Ticket.token`
precisely to kill the previous holder's link, and the email is built out of `/t/{token}` — so the
old one-email-to-`buyerEmail` shape mailed the new holder's live bearer credential straight back
to the person the transfer had just taken it from, and did it again on every press of "Resend".
Nothing about the send may fall back to the buyer: a transferred ticket with no holder address is
a **delivery failure** naming the ticket, not a copy to `buyerEmail`.

The holder rule is read from `Ticket.attendeeEmail` rather than from the `TicketTransfer` row.
It was written when a ticket could chain A → B → C and carry two `CLAIMED` rows, the first of
which named somebody who no longer held anything. One transfer per ticket makes that particular
case unreachable — **do not now "simplify" it back to reading the transfer row.** `attendeeEmail`
is the column the claim actually writes and the one the door and the manifest read; sourcing the
holder from anywhere else reintroduces two places that can disagree, and the failure mode is
mailing a live bearer token to the wrong person.

**The one gap left is the name at the door.** `ManifestTicketDto.name` is snapshotted when the
manifest is cut, so `manifest/delta` now carries **renames** as well as revocations and the
scanner folds them in on every reconnect. A scanner with *no* signal since before the claim
still shows the previous holder's name. The ticket scans green either way.

### Payment receipt — `/receipt/[token]` (2026-12-20)

An itemised, printable receipt, linked from the **buyer's** copy of the ticket email.

- **Its own token, never `Ticket.token`.** A ticket can be handed on and its new holder must not see
  what the buyer paid. `deliverOrder()` puts the link in the `isBuyer` group only.
- **Minted at delivery, not at payment.** `ensureReceiptToken()` runs after the commit, so the payment
  transaction is still four statements. It never throws: a failed mint costs the link, not the
  tickets. Orders from before the column get a token on their next ticket email, which is also how an
  organizer gets a buyer a receipt: resend. A free order never has one.
- **Snapshots only**, and only what the buyer was charged: an `ORGANIZER`-borne fee is absent, a
  synthesized `manual_…` id is never printed as a payment reference, and no ticket token, attendee,
  email or phone is on the page.
- **`Order.refundedPaise` moves when a refund is queued**, so `splitRefunds()` separates money sent
  (`PROCESSED`, or `payoutMarkedAt` set) from money still on its way.
- **Not a GST tax invoice, and the page says so.** No GSTIN, legal name or invoice number is stored.
- `.print-sheet` (globals.css) re-points the tokens for paper; without it the dark theme prints
  near-white text on white.

Rollout: **migrate `20261220120000_order_receipt_token` before the deploy**. Tests:
`receipts.test.ts`, the receipt cases in `ticket-delivery.test.ts`, `receipt.spec.ts`.

### Delivery resend

`POST /api/orders/[id]/resend` (MANAGER+, org-scoped, rate limited **per order**), surfaced as
a Ticket delivery card on `/dashboard/orders/[id]` and a per-row button on `/dashboard/orders`.
This is the organizer half of the gap PRODUCTION-HARDENING §1.2 records.

**A resend must change the email body or it silently does nothing.** The AgentMail
`Idempotency-Key` is `order-{id}-{sha256(text)}` with a 24-hour lifetime, so re-sending a
byte-identical message inside a day is accepted by the API, dropped, and *still reported as
delivered*. `OrderDeliveryContext.resendAt` stamps a "Resent on …" line into the body, which
changes the hash and therefore the key. The stamp is **second-granular on purpose**: two clicks
in the same second are a double-click and should collapse; two a minute apart are two
deliberate requests and must both send.

The rate limit is keyed on the **order**, not the caller. The harm to prevent is one attendee's
inbox filling up, which is a property of the order — per-IP would throttle an organizer working
through a backlog while doing nothing about several admins hammering one order.

**A resend follows the tickets, not the order.** It reaches every current holder and nobody else,
so an order with a transferred seat produces two emails and `OrderResendDto.toEmails` is a list.
The addresses are reported by the sender (`FulfillResult.recipients`) rather than re-derived at
the API or in the UI — deriving "who holds this now" a second time is how the toast ends up
naming someone the mail never reached.

### Order search

`/dashboard/orders` filters by free text (reference / buyer name / buyer email), order status,
ticket-email state and event, all as query params.

**Filtering and paging both run in Postgres, not the browser.** One page is fetched at a time
(`?page=`, `?pageSize=`, 20 by default, bounded at 200), so filtering or slicing the fetched rows
client-side would search only what is on screen and confidently report "no results" for a buyer on
page 3. The page says which slice it is showing — "showing 101–150 of 587 orders".

**`page` is clamped, never trusted.** `loadOrders()` counts first, then clamps against the real
match count, so a stale `?page=7` renders the last page instead of an empty table under a "587
orders" heading. `OrderListResult.page` is the page *returned*, and the pager must render that
rather than what the URL asked for. The count therefore runs before the query rather than racing
it in a `Promise.all` — that ordering is the cost of clamping in one round trip.

**Both sort orders carry an `id` tiebreaker, and it is load-bearing.** Neither `createdAt desc`
nor `paymentClaimedAt asc` is unique, and under `skip`/`take` a non-total ordering returns the
same order on two pages while skipping another — with the per-page row counts staying correct
throughout, which is why only a whole-walk test catches it (`tests/unit/orders-pagination.test.ts`
seeds 20 orders per timestamp precisely so the tie groups straddle a page boundary).

**Any filter change drops `page`.** `setParam()` in `order-filters.tsx` clones the whole query
string, so without an explicit `next.delete("page")` a search typed on page 7 keeps `page=7` and
lands on an empty page — the organizer sees "no orders match" for a buyer sitting on page 1.
Paging is a position *within* a result set; changing the set invalidates the position.

A delivery filter implies `status: PAID` (an unpaid order has no ticket email), and "failed"
wins over "sent" when an order carries both, matching what the table renders. A malformed query
param narrows nothing rather than erroring.

## Testing

`E2E_BYPASS_CLERK=1` swaps the middleware for a pass-through, because Playwright cannot drive
Clerk's hosted UI. In that mode `src/lib/auth.ts` reads identity from an `x-e2e-clerk-user-id`
header instead — behind **two** locks (`NODE_ENV !== "production"` *and* the flag), and even
then the `Admin` row must already exist, so the bypass grants no role that was not seeded.
Client components pick their stub through `NEXT_PUBLIC_E2E_BYPASS=1` — the `X / XClerk /
XStub` component triple (`src/components/clerk-boundary.tsx`).

`playwright.config.ts` and `tests/setup-env.ts` both **blank live credentials to `""` rather
than deleting them** — `next dev` reads `.env.local` off disk itself, so a merely-absent key
is read straight back. Live `rzp_live_…` keys and `AGENTMAIL_API_KEY` are withheld from every
test run; a paid-cart spec would otherwise create real orders on a real merchant account, and
fixture recipients on non-existent domains would hard-bounce against the sending domain.

Tests that need a real dependency (`DATABASE_URL`, `RAZORPAY_KEY_SECRET`) are **skipped, not
failed**, when it is absent — which is why the integration CI job exists.

After running Playwright against a shared DB, purge test rows:
`node --env-file=.env.local scripts/purge-e2e-records.mjs --execute`. Delete the
*organization*, never just the orders: `Hold.orderId` is `ON DELETE SET NULL`, so an
order-only cleanup leaves a CONSUMED orphan hold propping up `quantitySold` on a tier that no
longer has a matching order — a permanently oversold event.

**`npm run test:e2e` runs against whatever `DATABASE_URL` is in `.env.local`, and that is
production.** `playwright.config.ts` strips live Razorpay and AgentMail credentials before the
dev server sees them; it does **not** strip the database. Point `DATABASE_URL` at a throwaway
before running the suite locally, or leave it to the integration CI job, which spins its own
Postgres 17 container. This is not a hypothetical: 33 of 34 organizations were once
`checkout-test-…` throwaways, a dozen of them PUBLISHED and publicly listed.

### E2E coverage gaps — mostly closed

| Surface | Unit coverage | E2E |
|---|---|---|
| Ticket transfer | `transfers.test.ts` (22; 18 DB-gated) | **`transfer.spec.ts` (4)** |
| Confirmation → WhatsApp | none | **`checkout-whatsapp.spec.ts` (2)** |
| Order paging | `pagination.test.ts` (18), `orders-pagination.test.ts` (12, DB-gated) | **`orders-pagination.spec.ts` (5)** |
| Order search / filters / scope | none | **`orders-search.spec.ts` (7)** |
| Direct UPI rail | `upi.test.ts` (139), `upi-hold-ttl.test.ts` (15) | **`upi.spec.ts` (18)** |
| Offline refund destination | `refunds.test.ts` | **`refund-offline.spec.ts` (11)** |
| `GATEWAY_UNREFUNDABLE` guard | `checkout.test.ts` + `refunds.test.ts` | **`refund-offline.spec.ts`** |
| Delivery resend | `ticket-delivery.test.ts` (8) | **`order-delivery.spec.ts` (4)** |
| Manual WhatsApp forward | `whatsapp-share.test.ts` (13), `whatsapp-forward.test.ts` (10) | **`order-delivery.spec.ts` (3)** — guards only |
| Branding image upload | `blob.test.ts` | **`uploads.spec.ts` (6)** — unconfigured path only |
| Registration `FILE` answers | `blob.test.ts` (73), `registration-uploads.test.ts` (27) | `registration-file.spec.ts` |
| Event cancel / delete | none | **`event-lifecycle.spec.ts` (7)** |
| Event composer | `event-composer.test.ts` (8) | **`event-composer.spec.ts` (7)**, `dashboard.spec.ts` |
| Markdown descriptions | `markdown.test.ts` (10) | none |
| CSV encoding | `csv.test.ts` (16) | none |
| Promo code CRUD | `promo-code-schema.test.ts` (22), `promo.test.ts` | none |
| Registration form builder | `registration-forms.test.ts` (the engine it drives) | **`field-builder.spec.ts` (12)** † |
| Attendee list / export | none | **`attendees.spec.ts` (11)** † |
| Tier groups, deadline, transfer switch | `event-deadline.test.ts` (16) | none |
| Age floors, approximate option caps | `eligibility.test.ts` (28) | none |
| Settlement ledger | `settlements.test.ts` (19; 16 DB-gated) | **`admin-settlements.spec.ts` (3)** — the `/admin` Settlements tab: cut, refusal, one-UTR payout |
| Comp invites | `invites.test.ts` (20, DB-gated) | **`invites.spec.ts` (11)** |

**† These two specs were finally executed on 2026-08-31, and both failed.** They had been written
on a machine with no local Postgres and no Docker daemon; they typechecked, linted and collected
all 23 tests under `--list`, and that was the whole of what was known about them. Running them
cost one `docker run` and found what static checks structurally cannot:

- **`field-builder.spec.ts:364`** — `getByRole('form', { name: 'New question' })
  .getByLabel('Question', { exact: true })` never resolves. The spec was written against an
  assumed DOM that does not exist. Nothing short of execution finds this.
- **`attendees.spec.ts:432`** — `page.goto` on the attendees page of the 620-ticket fixture
  exceeds 30s. Most likely cold-route compile under `next dev` rather than a product defect, but
  unconfirmed.

Both files are `test.describe.configure({ mode: "serial" })`, so the failures took the **5**
tests behind them with them ("did not run"). **These two rows are still not trustworthy** — the
specs are now known-broken rather than merely unknown, which is progress in the direction of
honesty and not yet coverage.

The wider run: **189 passed, 3 failed, 3 skipped, 5 did not run**, in 16.6 minutes at
`--workers=1`.

**The third failure is the one that justifies the whole exercise.** `smoke.spec.ts:14` asserts a
`/publish your event/i` link on the landing page. Commit `91f30d2` ("sign in and get started,
instead of one opaque door") replaced it with **Sign in** / **Get started** and did not update the
spec. That is an ordinary stale-test regression, it has been in `master` since 2026-08-28, and CI
would have caught it the same day had CI been running. It is exactly the class of thing the
billing outage above is costing.

What each is for, since neither is reachable from a unit test:

- **`attendees.spec.ts` seeds 620 tickets on purpose**, past the 500-row export batch, because
  `walkAttendees()` cursors on the primary key and a non-total ordering under a cursor duplicates
  one row and drops another *with every batch the right size*. That is the failure
  `orders-pagination.test.ts` documents on a different query, and only a whole-walk assertion
  catches it.
- **`field-builder.spec.ts` asserts the 409 messages verbatim.**
  `describeFieldEditConflict()` is thoroughly unit-tested as a pure function, but the property
  that matters to an organizer is that its wording *survives to them* — the `OPTION_IN_USE`
  refusal names the option attendees chose, and a route mapping it to a generic 409 would leave
  every unit test green.

**Tier groups, the deadline and the transfer switch have no e2e coverage at all.** The deadline
is the gap worth closing: it is a conjunct inside `takeHold()`'s conditional UPDATE, which is the
one statement in this codebase where a refusal has to hold under concurrency, and
`event-deadline.test.ts` only covers which values the schema accepts.

Three older rows are deliberately partial, and the reason is the same each time: the green path needs a
credential this suite withholds on purpose. `uploads.spec.ts` cannot assert a successful upload
without a live Blob token (there is no test mode, and nothing here ever deletes a blob), and
`order-delivery.spec.ts` cannot assert a delivered email or a live `wa.me` link without a public
`NEXT_PUBLIC_APP_URL` and an AgentMail key. In each case the *refusal* is the branch that matters
and is what gets asserted — a resend that cannot build a usable link must 502 and leave
`deliveredAt` null, which is the API-boundary form of the localhost-link incident under "Ticket
delivery".

**Two specs had quietly stopped testing what they claimed, and both failed the same way: a fixture
that did not state the payment rail.** Worth reading before adding a third.

- `seedOrg` never set `Event.paymentMode`, so every seeded event inherited the column default —
  `UPI_VPA`. `checkout.spec.ts`'s "a paid cart fails closed when the gateway is unconfigured" was
  therefore being refused `UPI_NOT_CONFIGURED` (409) one step *before* the gateway branch it names,
  and its remaining assertions (no PAID order, no ticket) still held, so only the status check
  caught it. No real event is ever written that way — `POST /api/events` always sends an explicit
  mode — which is exactly why the column default was reachable only from a fixture.
- `seedTicket` never set `razorpayPaymentId`, so every fixture order looked like an *offline*
  settlement to `isGatewayRefundable()`. Once the `GATEWAY_UNREFUNDABLE` acknowledgement landed,
  every refund in `refunds.spec.ts` was refused 409 before it voided anything — and because the
  file runs serially, the first failure took the other **seven** tests with it.

Both fixtures now state the rail (`SeedEvent.paymentMode`, `seedTicket.razorpayPaymentId`) and
carry the reasoning at the definition. The general rule: **a fixture must state anything a product
default might later move under it**, because a schema default silently rerouting every test into a
neighbouring branch is invisible in a green run.

`scanner.spec.ts` is the precedent for why any of this matters: it exists because the
truncated-HMAC bug passed every unit test it had while refusing every genuine ticket at a real
door.

The UPI rail is the one that had the furthest to travel — 154 unit tests, and every one of them
running with `takeHold` mocked or no database at all. Three of its properties are only decidable
at this layer, and each corresponds to a production incident or a shipped defect:
`Order_org_utr_unique` is a partial index only Postgres can enforce; the hold TTL bug was never in
the arithmetic but in which field the call site passed, so only a real hold's expiry reveals it;
and reject-racing-verify once applied *both*, leaving a PAID order with a ticket, no payment
reference, and a note saying the claim was rejected.

It also covers the one cross-table invariant on this rail — a `UPI_VPA` event whose org has no
`collectionVpa` cannot be published. Postgres cannot express that (the two columns live on
different tables), so it is enforced in `PATCH /api/events/[id]` and is therefore only observable
over HTTP. Publishing is the right place to stop it: the alternative is a live listing whose every
cart is refused `UPI_NOT_CONFIGURED` at checkout, which reads to a buyer as a broken site rather
than as a setting the organizer has not filled in. That same rule is why `dashboard.spec.ts`'s
console walkthrough now picks the gateway explicitly — the org it bootstraps has no VPA, and the
form defaults to the org's `defaultPaymentMode`.

**Transfer is now covered, and the harness that runs it is no longer a footgun.**
`tests/e2e/transfer.spec.ts` drives all four hops through the browser — offer from `/t/<token>`,
claim at `/transfer/<claimToken>`, the old link 404ing in the same navigation that the new one
renders — plus the three refusals no unit test can reach: a replayed claim link, a ticket scanned
between the claim page loading and its submit, and a second hand-over refused by
`TicketTransfer_one_claimed_per_ticket`.

**`playwright.config.ts` now refuses a non-loopback `DATABASE_URL`.** The warning below used to
live only in prose here, while the config happily handed `.env.local` straight to the dev server —
Razorpay, AgentMail and Blob were all withheld and the database was not. Two things changed: an
already-set `DATABASE_URL` now wins over `.env.local` (matching what `tests/e2e/helpers.ts` always
did, so the spec process and the dev server can no longer point at *different* databases), and a
remote host aborts the run with the docker command to use instead. `E2E_ALLOW_REMOTE_DB=1` opts
out. CI is unaffected: its Postgres service container is `localhost`.

**Run the e2e suite with `--workers=1` locally.** `workers` is CPU-derived off CI, and every
worker shares one dev server whose routes compile on first hit — two specs racing a cold
`/api/checkout/hold` both time out. Both specs added here passed alone, failed together, and
passed again serialized; nothing about the code changed in between. CI already uses one worker.

One trap the guard does **not** catch, found while writing it: `localhost` on a developer machine
may be some *other* project's Postgres. A port collision on 55432 sent a run at an unrelated
database, which failed only because the credentials happened not to match. Check what is already
bound before picking a port.

**A cold route answers 404 in HTML, and that silently satisfies an authorization assertion.**
Found while writing `registration-file.spec.ts`, and it generalises to every spec whose first
assertion is a status code. Under `next dev` a route that has not been compiled yet does not 404
*as itself* — Next serves its own not-found page, with `content-type: text/html`. A test asserting
"an anonymous request is refused" sees 404 and passes without the handler ever having run. It
survived at roughly one run in four, which is exactly the rate that gets written off as flake.

`Promise.all` warm-up does not fix it: the warm request is itself served the HTML 404 and returns
happily. The working shape is a **sequential** warm-up that retries each API path until the
response is `application/json`. That works because every handler is wrapped in `withApiErrors()`,
so a JSON body is proof the route compiled and the wrapper ran — an HTML body proves only that
Next answered. `registration-file.spec.ts` has the helper; copy it rather than reinventing the
diagnosis.

**A streamed page briefly renders twice — wait with `expectStreamed()`.** Right after
`page.goto()` or `page.reload()` of any dashboard page (`dashboard/loading.tsx` wraps every child
segment that has no boundary of its own), the content first arrives as React's streaming segment:
`<div hidden id="S:n">` at the end of `<body>`, outside `<main>`. React reveals it into `<main>`
about 300 ms later, because it batches reveals. A probe recorded that sequence locally, and on CI
both copies have been seen at once. `getByRole` skips hidden elements; `getByText`, `getByTestId`
and `getByLabel` do not. A bare `page.getByText(...)` polled in that window fails with *"strict mode violation:
resolved to 2 elements"*, then passes on retry. The first CI run after the billing block lifted
lost six order-page specs to it, and a `getByRole` heading wait earlier in the same test did not
help, because that wait cannot see the hidden copy.

`expectStreamed(page, text)` (or `{ testId }`) in `tests/e2e/helpers.ts` waits for it to be visible inside
`<main>`, then for the page to hold **exactly one** copy of it. The count wait is what makes the
page-wide locators after it safe. Call it once after each navigation to a server-rendered
dashboard page, with text that page always renders. Do not fix this by scoping every locator to
`main`: toasts render outside it, so a test that asserts on a toast would stop finding it.

## Conventions

- Money: stored in paise (`Int`), displayed as `₹` with `en-IN` locale. Never floats.
- Dates: DD/MM/YYYY display, ISO in DB, timezone Asia/Kolkata (IST). Event times stored UTC
  with an explicit `timezone` column.
- Phone: normalized to E.164 (`+91XXXXXXXXXX`).
- Migrations: `prisma migrate deploy` in production, never `db push`.
- Rate limiting: `rateLimitAsync()` from `src/lib/rate-limit.ts` on every public POST
  (Upstash Redis when configured, in-memory otherwise). `/api/checkout/hold` is the
  DoS-shaped endpoint — it mutates inventory before any payment. Use `getClientIp()`, which
  prefers `x-vercel-forwarded-for` / `x-real-ip`; the leading entry of `x-forwarded-for` is
  caller-controlled and rotating it would give an attacker a fresh bucket per request.
- External clients expose `isXConfigured()` and return null config rather than throwing at
  import time, so the app boots with the integration unset. Check the guard before calling.
- Maps (`src/lib/maps.ts`) are two tiers on purpose: the **directions link is keyless** and
  always renders, because that is what an attendee actually needs on the day and it must not
  depend on configuration; the **embedded preview** needs `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` and
  returns `null` without it. `venueQuery()` prefers `latitude,longitude` over the address text,
  and uses `!= null` rather than truthiness — latitude `0` is a real latitude. The map iframe
  sets `referrerPolicy="strict-origin"`: it also renders at `/t/<token>`, whose *path is the
  bearer credential*, so Google must be sent the origin (a referrer-restricted key requires it)
  and never the path. `no-referrer` would break the key restriction; the default is right today
  but is a default.
- Marketing copy, city list, category labels, and pricing text live as exported constants in
  `src/lib/constants.ts`, not inlined in components. **`/help` is the documented exception**
  (BLUEPRINT §7): its 28 articles are MDX under `src/content/help/`, and they are the only prose
  *authored in the repo*. They share `prose prose-forge` with one other surface — an event's own
  description, rendered from organizer markdown (DESIGN.md §10 and §10.1).
- **`src/lib/help/registry.ts` is the single source of truth for the help centre** — the sidebar,
  `generateMetadata`, the sitemap, the breadcrumb, prev/next and every in-product `HelpLink` read
  it, and nothing hand-writes a `/help/…` URL. `src/lib/help/links.ts` is the client-safe half
  (hrefs plus titles, ~350 B gzipped) so `HelpLink` can render inside the door scanner and the
  UPI checkout panel without pulling 23 descriptions into those bundles; `tests/unit/help-registry.test.ts`
  asserts the two agree in both directions, which is the only reason the duplication is safe.
- **An article that describes a user-visible behaviour must be updated in the same PR that
  changes it.** Each `.mdx` opens with a comment naming the files it documents, so
  `grep -rl "src/lib/upi.ts" src/content/help/` answers "what did I just invalidate". A unit test
  asserts every article declares its sources.
- **Help content must not describe anything on the "Not built at all" list above** — no PDF
  tickets, no `/[city]` discovery. **Nor `/api/admin/*`**, though for a different reason since
  2026-08-28: those routes now exist, but they are a *platform operator's* surface and an
  organizer cannot call them, so an article telling one to is telling them to do something they
  cannot. An article may still name an admin route in its `Sources:` comment —
  `when-you-get-paid` documents the settlement ledger and does exactly that. And **never a
  specific platform-fee
  rate**: the operator sets a platform rate and may override it per organization (some orgs
  already carry overrides), so any number quoted in an article is wrong for somebody whatever the
  current default is. `/dashboard/billing` renders the org's real
  figures; that is where a rate belongs. WhatsApp articles describe
  the manual `wa.me` forward only, because hub sends still answer `NOT_CONFIGURED`.
  `tests/unit/help-registry.test.ts` greps the bodies for each of those claims.
- **`/help` is not in the service worker's precache** (`public/sw.js` holds `/scan` and
  `/offline`). `src/app/offline/page.tsx` therefore carries no help link — it would be guaranteed
  dead for the one visitor who is certainly offline — and the e2e spec asserts the absence.
- **Seven things have exactly one definition, and each was extracted because a second copy
  would drift silently.** Do not reimplement any of them locally:
  - `siteUrl()` / `unusableBaseUrl()` (`src/lib/site-url.ts`) — the guard that refuses to mail
    a `localhost` link. Every module that sends a link uses it: ticket delivery *and* transfer
    claim emails. It was private to `ticket-delivery.ts` until the second sender appeared, and
    the original incident happened precisely because a link-sender did not have the check.
  - `manifestHmacFor()` (`src/lib/tickets.ts`) — the truncated per-ticket match key. There are
    now **two** producers of a manifest entry (`manifest` and `manifest/delta`, the latter for
    renames after a transfer). The manifest ships 24 chars and a QR carries 43; a client that
    compared them with `!==` once refused every genuine ticket at a real door while its unit
    test stayed green on a same-string fixture. Its tests assert the *relationship* between the
    lengths, not fixture equality.
  - `groupByCurrentHolder()` (`src/lib/delivery-recipients.ts`) — who currently holds a ticket,
    and therefore who its email goes to. `deliverOrder()` uses it to address the mail and the
    dashboard's delivery panel uses it to tell the organizer where a resend will land. A panel
    that names an address the send skipped is worse than no panel: the organizer chasing "she
    never got it" checks the wrong inbox and concludes the system is fine.
  - `TicketLabel` (`src/lib/qr-label/`) — the caption baked into a QR image. The wallet page
    and the ticket email each build one and hand it to the same renderer, so the two surfaces
    cannot end up describing the same ticket differently. Its `ident` field **must** use
    `" · "` (space, U+00B7, space) as its separator: it is the split point for per-segment
    coverage filtering, so any other separator collapses line 3 back into one all-or-nothing
    unit and a single uncoverable character takes the ticket code down with it.
  - `FieldInput` / `Labelled` (`src/components/public/registration-fields.tsx`) — how a
    `RegistrationField` renders. Checkout and the transfer claim page ask the same questions;
    the field types are the contract, and `registration-forms.ts` generates the matching Zod
    schema from the same definitions.
  - `originAllowed()` (`src/lib/upload-origin.ts`) — the `Origin` check on every multipart route.
    Multipart is the one content type a cross-origin page can POST with no preflight, so this is
    the only control of its kind those endpoints have. It was private to
    `src/app/api/org/_upload.ts` until the attendee upload route became a third caller. The
    dangerous direction of a second copy here is not that it drifts loose — it is that it drifts
    *absent*, on the one route (`/api/checkout/upload`) with no session cookie to fall back on.
  - `csvCell()` (`src/lib/csv.ts`) — CSV cell encoding, and specifically the **formula guard**
    that neutralises a leading `=`/`+`/`-`/`@` before Excel treats an attendee's name as a
    formula. Private to the orders export until the attendee export appeared. The dangerous
    direction of a second copy is the one the whole one-definition list keeps warning about: not
    that it drifts loose, but that it drifts *absent* — and the caller that would lose it is the
    one carrying attendee-typed free text into a spreadsheet an organizer opens on event day.
    The two rules also have a required **order** (formula guard first, quoting second), which a
    reimplementation gets wrong silently and only for values containing a comma.
  - `Markdown` (`src/components/public/markdown.tsx`) — organizer-authored long-form text. Its
    entire security posture is one absence: `rehype-raw` is not in the plugin list, so embedded
    HTML is escaped rather than executed. A second renderer is how one surface ends up
    permitting what another refuses, on a field an organizer types into. DESIGN.md §10.1 carries
    the entry, and `tests/unit/markdown.test.ts` asserts the behaviour rather than the config.
  - `useMapPin()` (`src/components/dashboard/use-map-pin.ts`) — how a pasted Google Maps pin is
    parsed, described and resolved. It was inline in `event-form.tsx` until `event-composer.tsx`
    became a second caller. Its whole value is the *distinction* between a short link and a
    string carrying no coordinates: those need opposite advice ("open it, then copy the address
    bar" vs "paste a Maps link"), a second copy collapses them into one generic error the first
    time somebody tidies it, and an organizer sent round that loop twice pins the wrong gate.
- Styling is **Tailwind v4 only** — no CSS Modules, no CSS-in-JS, no inline `style` for
  anything themeable. Category colours are static class strings in a lookup map; a class built
  as `` `bg-cat-${slug}` `` is purged silently. See DESIGN.md.

## Related repos

Patterns here are lifted from sibling IntelliForge projects — see BLUEPRINT.md appendix for
the file-by-file list. `intelliforge-bootcamp/src/lib/sprint-payment.ts` is the model for the
*shape* of dual-path payment — short-circuit on PAID, a manual sibling, fulfil after commit —
and **is not a model for the guard**. `markSprintEnrollmentPaid()` is a `findUnique` status
check followed by an unconditional `$transaction`, with no conditional predicate on its seat
increment: the read-then-write this codebase has hardened past, and the same shape that produced
a double-spend on the UPI rail here. Copying it verbatim reintroduces that bug, and bootcamp
itself is probably worth auditing for it. `hrms-intelliforge` is Next 14 / React 18 / Prisma 5, a
generation behind; copy its *logic* (rate-limit, notifications, PDF), not its stack choices.
