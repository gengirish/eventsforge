# EventsForge — MVP Blueprint

> **Status, 2026-08-04.** This is the *original design intent*, kept for the reasoning behind
> each decision. It is not a description of what is currently built, and several things here
> were amended during construction — the scanner PIN is now scrypt-hashed rather than stored,
> the platform fee is zero for the launch month, and delivery resolves its handler by import
> rather than registration.
>
> **For what actually exists right now, read [CLAUDE.md](CLAUDE.md) "What exists".** Where the
> two disagree, CLAUDE.md is correct and this file is history.


Events ticketing platform. Organizers publish events, sell tickets, scan attendees in at the door.

This blueprint follows the conventions already proven across the IntelliForge products
(`hrms-intelliforge`, `intelliforge-bootcamp`, `citeforge`) — same stack, same auth shape,
same payment idempotency spine, same notification orchestrator, same multi-tenant isolation rule.
Where this document departs from those, the reason is stated.

---

## 1. Scope

### 1.1 Competitive read — Townscript

[Townscript](https://www.townscript.com/) is the closest India-market incumbent and the
most useful reference. Five things it gets right that shape this blueprint:

1. **It sells "event registration", not "ticketing".** Its landing pages target conferences,
   workshops, marathons, treks, college fests, and meetups — categories where the organizer
   needs to *collect information*, not just take money. A marathon needs t-shirt size and
   emergency contact; a workshop needs prior experience; a trek needs a medical
   declaration. **This moved custom registration forms from post-MVP into the MVP** — it is
   the difference between a payments wrapper and a product an organizer will switch to.
2. **Discovery is a first-class surface, not a marketing afterthought.** City and category
   routes (`/in/bengaluru`, `/us/united-states/tech`) are the SEO engine and the demand side
   of a two-sided marketplace. Cheap to build, compounding to own.
3. **The business model is a take rate**: platform fee (% + flat per ticket) plus a gateway
   fee, and the organizer chooses whether the buyer or the organizer absorbs it. Fees must
   be first-class columns on the order from day one — retrofitting a fee ledger onto
   historical orders is painful and the numbers are never trustworthy afterwards.
4. **Free events are supported and free to host.** A ₹0 ticket must skip Razorpay entirely.
   That is a distinct code path, not a special case of checkout, and it is the fastest way
   to get organizers onto the platform.
5. **Organizer dashboard IA**: Manage Events / Billing & Payouts / Reports / Promotions, with
   a separate attendee side (My Bookings / Following). A dedicated organizer app exists
   purely for door check-in — which validates the scanner-PWA priority in section 3.

What EventsForge should *not* copy: Townscript's 27-country multi-currency sprawl (India
only, INR only for MVP), its virtual-events product, and its account requirement for
attendees.

### 1.2 In scope for MVP

| Capability | Detail |
| --- | --- |
| Organizer onboarding | Sign up, create org, publish an event in under a minute |
| Event + ticket tiers | Multiple `TicketType` rows per event, each with price, quantity, sale window |
| **Custom registration forms** | Per-event field schema; answers collected per attendee at checkout |
| Free events | ₹0 tiers bypass Razorpay entirely — register → issue ticket |
| Public event page | `/e/[slug]` — SSR, indexable, no auth to browse |
| Discovery | `/[city]` and `/[city]/[category]` browse, SSR + sitemap |
| Checkout | Hold → Razorpay order → payment → confirmed tickets |
| Ticket issuance | One `Ticket` row per admission, signed QR payload, emailed + WhatsApp |
| Door check-in | Scanner PWA at `/scan/[eventId]`, single-use scan, works on flaky venue wifi |
| Attendee self-service | `/t/[ticketToken]` — view/download ticket, no login |
| Ticket sharing | One tap from `/t/[ticketToken]` forwards the ticket into the holder's own WhatsApp; an organizer can forward from theirs |
| Organizer dashboard | Sales, revenue, check-in rate, attendee list + form answers, CSV export |
| Fees + payout ledger | Platform fee and gateway fee recorded per order; payouts settled manually |
| Refunds | Organizer-initiated, full or partial, restores inventory |
| Promo codes | Percent or flat, usage cap, per-event |

### 1.3 Explicitly out of scope for MVP

Reserved seating / seat maps (general admission only), multi-currency and non-India events,
multi-day passes, waitlists, resale marketplace, **automated** organizer payouts
(money settles to the platform Razorpay account; the ledger is recorded, settlement is
manual), virtual/streaming events, mobile native apps, recurring events, organizer
following.

**Reserved seating** and **automated payouts** are the most likely first post-MVP asks.
Section 4 notes where the schema leaves room for each so neither becomes a rewrite.

> **Amended 2026-08-08 — ticket transfer is in scope and shipped.** This section originally
> excluded "resale/transfer marketplace" as one item. Those are two different things, and
> lumping them together hid a cheap feature behind an expensive one. *Resale* needs pricing,
> escrow and a fraud posture, and remains out of scope. *Transfer* — a holder who cannot attend
> hands their admission to a named person, no money involved — turned out to be a mutation of
> one row plus a claim flow, because the QR is keyed on the ticket id and survives the change of
> holder. See CLAUDE.md "Ticket transfer" for the design and PRODUCTION-HARDENING §1.7 for what
> it does not cover.

---

## 2. Stack

Matching `intelliforge-bootcamp` (the newest and cleanest of the existing repos), not
`hrms-intelliforge` (Next 14 / React 18 / Prisma 5 — a generation behind).

| Layer | Choice | Why |
| --- | --- | --- |
| Framework | Next.js 16 App Router, Turbopack dev | Single monolith, no separate backend service |
| Runtime | Node.js on Vercel Fluid Compute | Not Edge — needs `crypto`, Prisma, long PDF/QR work |
| UI | React 19, Tailwind v4, shadcn/ui, lucide-react | `class-variance-authority` + `tailwind-merge` as in bootcamp |
| DB | Neon Postgres via Prisma 6 | `DATABASE_URL` (pooled) + `DIRECT_URL` (migrations) |
| Auth (organizer) | Clerk | Bootcamp precedent; do not hand-roll JWT for a new product |
| Auth (attendee) | None — signed ticket token | Attendees never create accounts; friction kills conversion |
| Auth (scanner) | Clerk session + `SCANNER` role, or per-event scanner PIN | PIN path so venue staff need no account |
| Payments | Razorpay orders + webhook | INR-native, UPI; bootcamp already has the verified webhook code |
| Email | AgentMail | Existing IntelliForge transactional sender |
| WhatsApp | Central hub on Fly, tenant `events` | Reuse `whatsapp-hub.ts` verbatim; app holds no Meta secrets |
| WhatsApp (manual) | `wa.me` click-to-chat URL | Keyless. The person clicking sends it from their own account, so it needs no hub, no opt-in and no template |
| Rate limit | Upstash Redis, in-memory fallback | Lift `hrms-intelliforge/src/lib/rate-limit.ts` as-is |
| Files | Vercel Blob | Event banners, ticket PDFs |
| Errors | Sentry | `@sentry/nextjs`, as in HRMS/citeforge |
| Tests | Vitest (unit) + Playwright (e2e) | CI order: lint → typecheck → unit → build → e2e |

**Deliberate departure:** attendees get no account. HRMS mints its own session and
bootcamp delegates to Clerk; EventsForge does neither for buyers. A ticket is a bearer
token — `/t/[token]` where the token is a 32-byte random string, unguessable, revocable.
This removes the entire attendee auth surface from the MVP.

---

## 3. Architecture

```
                    ┌─────────────────────────────────────────┐
   public           │  /e/[slug]        event page (SSR)      │
   (no auth)        │  /t/[token]       my ticket             │
                    │  /o/[orgSlug]     organizer profile     │
                    └─────────────────────────────────────────┘
                                     │
                    ┌─────────────────────────────────────────┐
   Clerk-guarded    │  /dashboard/*     organizer console     │
   (middleware)     │  /scan/[eventId]  door scanner          │
                    └─────────────────────────────────────────┘
                                     │
   ┌────────────────────────────────────────────────────────────────────┐
   │  src/app/api/                                                      │
   │    checkout/hold          POST  reserve inventory, 10-min TTL      │
   │    checkout/order         POST  create Razorpay order              │
   │    checkout/confirm       POST  client-side fallback confirm       │
   │    webhooks/razorpay      POST  HMAC-verified, source of truth     │
   │    tickets/[id]/checkin   POST  scanner → single-use check-in      │
   │    events/*, orders/*, refunds/*, promo/*                          │
   │    cron/release-holds     */1   expire abandoned holds             │
   │    cron/event-reminder    daily T-24h attendee reminder            │
   │    cron/post-event        daily settlement + organizer summary     │
   └────────────────────────────────────────────────────────────────────┘
                                     │
   ┌────────────────────────────────────────────────────────────────────┐
   │  src/lib/    inventory.ts  checkout.ts  tickets.ts  qr.ts          │
   │              notifications.ts  razorpay.ts  prisma.ts  rate-limit  │
   └────────────────────────────────────────────────────────────────────┘
```

All API logic lives in Route Handlers under `src/app/api/`; all business logic lives in
`src/lib/` and is callable from a route, a cron job, or a script without change. No
business logic in a route handler beyond parse → authorize → delegate → shape response.

### 3.1 Multi-tenant isolation

Same rule as HRMS, enforced the same way: **every tenant-scoped table carries a
`NOT NULL orgId` FK to `Organization` with `ON DELETE CASCADE`.** Orphan rows are
structurally impossible at the Postgres level, not merely discouraged in application code.

`orgId` is assigned at write time from the session — never from the request body. A route
that accepts a client-supplied org id is a bug, not a feature.

Reads are scoped by an explicit `where: { orgId: session.orgId }` on every query. There is
no Prisma middleware doing it invisibly; HRMS learned that an invisible guard is one
`raw` query away from being bypassed silently, and an explicit clause is greppable.

### 3.2 Auth boundaries

`src/middleware.ts` is the single choke point, following HRMS's model of centralising role
guards rather than scattering them across handlers:

- Public: `/`, `/e/*`, `/t/*`, `/o/*`, `/api/webhooks/*`, `/api/checkout/*`
- Clerk-required: `/dashboard/*`, `/scan/*`, `/api/events/*`, `/api/orders/*`, `/api/refunds/*`
- Role-gated in middleware, not per-route: `SCANNER` admins get 403 on everything except
  `/scan/*` and `POST /api/tickets/*/checkin`; only `OWNER` may touch `/api/refunds/*`,
  `/api/org`, and admin invites.

Webhook and cron routes are public in middleware and **verify themselves**: cron checks
`Authorization: Bearer ${CRON_SECRET}`, Razorpay checks its HMAC signature against
`RAZORPAY_WEBHOOK_SECRET`. That split is the same one HRMS uses and the reason its
`getSession()` falls back to reading the cookie directly.

#### Amended 2026-08-01 — authentication in middleware, authorization in a helper

This section originally put **role guards** in middleware, following HRMS. Clerk 7 deprecates
`createRouteMatcher` and recommends moving auth checks into each route, because path matching
can silently diverge from Next's actual routing — a route the matcher does not cover is then
unguarded, with nothing to signal it. For tenant isolation that is an unacceptable failure
mode, so the two concerns are now split:

- **Middleware does authentication only** — `clerkMiddleware()` decides logged-in vs not, and
  which segments require a session. Coarse, and safe to express as patterns.
- **Authorization lives in `requireRole()`** (`src/lib/auth.ts`), called at the top of every
  protected handler: `const session = await requireRole("OWNER")`. It takes no request —
  Clerk 7's `auth()` reads request context ambiently. Failures **throw** `AuthError`, which
  `withApiErrors()` converts to the response; `requireRole` never returns a falsy session, so
  there is no return value to forget to check, and a handler missing the wrapper fails
  **closed** (uncaught throw → 500) rather than open.

The original goal was that guards be greppable and impossible to forget. A single helper
delivers exactly that — `grep -rn "requireRole" src/app/api/` enumerates every guarded route,
and a handler with no `requireRole` call is visibly missing one — without betting
authorization on pattern matching. A route added without a guard is now a visible omission in
the handler rather than an invisible gap in a regex.

**When adding a new admin-only mutation, call `requireRole()` as the first statement in the
handler.** Middleware still decides whether the segment needs a session at all.

---

## 4. Data model

Full schema in [prisma/schema.prisma](prisma/schema.prisma). The parts that carry design
decisions:

### 4.1 Inventory — the one thing that must not be wrong

Overselling is the failure mode that destroys trust in a ticketing platform. Three counters
on `TicketType`:

```
quantityTotal   fixed at creation, only an organizer edit changes it
quantityHeld    reserved by an in-flight checkout, TTL 10 minutes
quantitySold    paid and issued
available = quantityTotal - quantityHeld - quantitySold
```

Holds are taken by **one conditional UPDATE**, which Postgres serializes on the row:

```sql
UPDATE "TicketType"
SET "quantityHeld" = "quantityHeld" + $qty
WHERE id = $id
  AND "quantityTotal" - "quantitySold" - "quantityHeld" >= $qty
```

Zero rows affected means sold out. This is the entire concurrency story — no advisory
locks, no `SERIALIZABLE` retries, no application-level mutex that dies with the serverless
instance. Every inventory mutation goes through `src/lib/inventory.ts`; nothing else may
write those three columns.

A `Hold` row records what was reserved and when it expires. `cron/release-holds` runs every
minute and decrements `quantityHeld` for expired holds. The cron is a safety net, not the
primary path: a hold is also released the moment its order is cancelled or fails.

**Release-on-read (added 2026-08-01).** Sub-daily Vercel crons require a Pro plan, and the
plan is not exposed through the API — so rather than let correctness hinge on a billing
question, expired holds are also reaped **inline, at the start of every availability read and
every hold attempt**, in the same statement batch. `cron/release-holds` becomes a genuine
backstop rather than a dependency, which is what this section already claimed it was.

The reaping is itself a conditional update keyed on `status = 'ACTIVE' AND expiresAt < now()`,
flipping to `EXPIRED` and decrementing in one transaction, so two concurrent readers cannot
double-release the same hold. Without that guard, release-on-read is a worse bug than the one
it fixes: it would decrement `quantityHeld` twice and silently oversell.

A `CHECK (quantityHeld >= 0 AND quantitySold >= 0 AND quantityHeld + quantitySold <= quantityTotal)`
constraint is added as a raw-SQL migration. If a bug ever tries to oversell, the write fails
loudly instead of quietly issuing a ticket for a seat that does not exist.

> **Post-MVP room:** reserved seating adds a `Seat` table keyed to `TicketType`, and the
> hold becomes a set of `Seat` rows rather than a counter bump. The `Hold` → `Order` →
> `Ticket` flow does not change shape.

### 4.2 Payment — dual-path, idempotent

Copied deliberately from `intelliforge-bootcamp/src/lib/sprint-payment.ts`, which already
solves this:

1. `POST /api/checkout/hold` — validate, take the hold, create a `PENDING` order.
2. `POST /api/checkout/order` — create the Razorpay order, store `razorpayOrderId` on the
   `Order` (unique index).
3. Razorpay checkout runs client-side.
4. Payment is confirmed by **two independent paths that must both stay idempotent**:
   - `POST /api/webhooks/razorpay` — HMAC-verified, the authoritative path;
   - `POST /api/checkout/confirm` — client fallback, verifies the `order|payment`
     signature or re-fetches the payment from Razorpay.

   Both funnel into `markOrderPaid()` in `src/lib/checkout.ts`, which **short-circuits when
   `status === "PAID"`**. Preserve that guard when editing — it is the only thing standing
   between a duplicate webhook and a double-issued ticket batch.

5. `fulfillOrder()` then does the side effects: convert hold → `quantitySold`, mint `Ticket`
   rows, generate QR + PDF, send email, send WhatsApp. **Ticket minting is transactional
   with the status flip; delivery is best-effort.** An email failure must never roll back a
   paid order — it is logged to `deliveryError` and retried by
   `POST /api/admin/retry-delivery`, exactly as bootcamp handles `lmsEnrollmentError`.

#### The payment transaction is a lock window — keep it short (added 2026-08-01)

`consumeHold()` takes the `TicketType` row lock, and with a caller-supplied transaction it
**holds that lock until the caller commits**. Adversarial review of phase 3 reproduced the
consequence: a 6-second stand-in for minting inside the payment transaction blocked *every*
concurrent buyer on that tier for the full six seconds, and with an expired-but-unreaped hold
in play it also stalled `getAvailability()` and the global reap cron.

That is a 504 storm waiting for a busy on-sale: `HOLD_TX_OPTIONS` allows 15s, Vercel functions
have a ~10–15s wall clock, and every blocked buyer pins a Prisma pool connection while it
waits. So, inside the `markOrderPaid()` transaction:

- **Call `consumeHold()` as late as possible**, and do nothing slow after it.
- **Nothing that is not a database write belongs in there.** No QR generation, no PDF render,
  no HTTP call, no email, no WhatsApp. Those are `fulfillOrder()`'s job, *after* the commit.
- **Mint tickets in one bulk `createMany`**, not a loop of inserts.
- Treat the transaction body as a latency budget measured in milliseconds, not seconds.

The rule this generalises to: the transaction that holds an inventory lock does the minimum
set of writes that must share a fate, and everything else moves outside it.

`markOrderPaidManually()` is the same path for offline/UPI payments, invoked by
`POST /api/admin/mark-paid`.

A `WebhookEvent` table stores every Razorpay event id with a unique index. Insert first,
process second; a duplicate insert means the event was already handled. Razorpay retries
are frequent enough that "the short-circuit will catch it" is not sufficient on its own.

### 4.3 Tickets and check-in

One `Ticket` row per admission. Two secrets per ticket, with different jobs:

- `token` — 32 random bytes, base64url. The bearer credential in `/t/[token]`. Long-lived,
  revocable by regenerating.
- QR payload — `{ticketId}.{HMAC-SHA256(ticketId, TICKET_SIGNING_SECRET)}`, truncated to 16
  bytes. Signed, not encrypted; it carries no PII, so a photographed QR leaks nothing about
  the holder.

The scanner verifies the HMAC locally, then check-in is another conditional update:

```sql
UPDATE "Ticket" SET "checkedInAt" = now(), "checkedInBy" = $adminId
WHERE id = $id AND "checkedInAt" IS NULL AND status = 'ISSUED'
```

Zero rows affected → already scanned, and the scanner shows *when* and *by whom*. That is
the replay defence: a forwarded screenshot of a valid QR fails on the second scan, and door
staff see it as "already used at 19:42", not as a generic error.

The scanner PWA caches the event's valid ticket-id + HMAC set on load so it can validate
offline; check-ins queue in IndexedDB and flush when connectivity returns. Venue wifi is
reliably bad, and a scanner that stops working at the door is a worse failure than a
double-entry.

### 4.4 Refunds

`Refund` rows are append-only and reference the `Order`. On success: mark tickets
`REFUNDED`, decrement `quantitySold`, notify the attendee. A refunded ticket fails check-in
because the conditional update requires `status = 'ISSUED'`.

Partial refunds refund money without voiding tickets (`ticketIds` empty) — used for
goodwill and price adjustments.

### 4.5 Custom registration forms

The Townscript-inspired differentiator. Each event owns an ordered list of
`RegistrationField` rows:

```
type      TEXT | EMAIL | PHONE | NUMBER | SELECT | MULTISELECT | CHECKBOX | DATE | FILE
scope     PER_ORDER   (billing address, company name)
          PER_TICKET  (t-shirt size, emergency contact, dietary needs)
required  bool
options   Json?      choices for SELECT/MULTISELECT
ticketTypeIds  String[]   empty = applies to all tiers
```

Answers land in `RegistrationAnswer`, keyed to either the `Order` or a `Ticket` depending on
scope. Two rules keep this from rotting:

- **Fields are versioned by soft-delete, never hard-deleted.** An organizer who removes
  "t-shirt size" mid-sale must not orphan the answers already collected. Set `archivedAt`;
  the field disappears from the form and stays in exports.
- **The field schema is snapshotted onto the order at checkout time** (`Order.formSnapshot`).
  An export run three months later must render the form the attendee actually saw, not the
  form as it exists today. This is the single most common source of "the CSV doesn't match
  what people filled in" bugs in registration products.

Validation is generated from the field list into a Zod schema at request time in
`src/lib/registration-forms.ts` — client and server build it from the same function, so
they cannot disagree.

`FILE` fields upload to Vercel Blob and store the URL. Cap at 5 MB and a fixed extension
allowlist; an unbounded upload field on a public checkout endpoint is a liability.

**Built for organizer branding first, then for attendees.** `src/lib/blob.ts` and the two
authenticated routes above it (`POST /api/org/logo`, `POST /api/org/event-banner`) implement that
cap and allowlist — and enforce the type from magic bytes rather than the extension, because a
filename is chosen by the uploader.

This section used to say `FILE` registration fields were "still refused at checkout", and set out
what a public upload would need: *its own route with per-IP limits, an order-scoped pathname, and
an answer to "what stops this being free file hosting"*. That has been built, and each of the three
was answered — one of them differently than predicted:

- **Its own route.** `POST /api/checkout/upload`, public and unauthenticated like `/checkout/hold`
  beside it, with an `Origin` check (multipart gets no CORS preflight and there is no session
  cookie here) and a 5/min per-IP limit.
- **Not an order-scoped pathname — an *event*-scoped one.** `event/{eventId}/reg/{fieldId}` with a
  random suffix. Order scoping turned out to be impossible: `createPendingOrder()` validates the
  answers *before* it takes the hold, so the file's URL has to exist before there is an order or a
  hold to scope it to. The event prefix is also the better seam for a retention sweep or an
  erasure request, which is the query that will actually be run against these one day.
- **What stops it being free file hosting**: the event must be `PUBLISHED` and still sellable
  (`endsAt > now`, the same predicate `takeHold()` refuses on), *and* the `fieldId` must resolve to
  a live `FILE` field on that event. Without the second conjunct any id pair would take bytes.

The reusable seam was indeed the layer below, and `uploadRegistrationFile()` is a caller of it
rather than a rewrite — but it is a **separate function, never a flag on `uploadBrandImage()`**.
These blobs are `access: "private"`; a branding image is public. Same bytes, opposite exposure
class, so they are kept structurally apart for the reason `collectionVpa` and `payoutVpa` are.
See CLAUDE.md, "Registration file uploads".

### 4.6 Fees and the payout ledger

Every paid order records four money columns, all in paise:

```
subtotalPaise      sum of tier prices × quantity
discountPaise      promo code effect
platformFeePaise   our take: bps + flat per ticket, from Organization
gatewayFeePaise    Razorpay's cut, from the webhook payload where available
totalPaise         what the buyer actually paid
```

`Organization.feeBearer` is `BUYER` or `ORGANIZER`. When `BUYER`, the fee is added on top of
the subtotal and shown as a line item before payment — never as a surprise at the last step.
When `ORGANIZER`, the buyer pays the ticket price and the fee is deducted from the
organizer's settlement.

`organizerNetPaise = totalPaise - platformFeePaise - gatewayFeePaise - refundedPaise`,
computed per order and aggregated per event. **The MVP records this ledger but does not move
money** — settlement is a manual bank transfer against the event's net figure, run from
`/dashboard/billing` and marked via `POST /api/admin/mark-settled`.

Recording the ledger from day one is what makes automated payouts (RazorpayX, as HRMS
already does for stipends) a later feature rather than a data-backfill project.

### 4.7 Free events

A tier with `pricePaise = 0` bypasses payment entirely: hold → validate the registration
form → mint tickets → notify. `Order.status` goes `PENDING` → `PAID` with
`totalPaise = 0` and no Razorpay ids, so every downstream query, export, and check-in path
treats it identically to a paid order. `markOrderPaid()` is still the single entry point;
free orders simply arrive with a `reason: 'FREE'` instead of a payment id.

An event that mixes free and paid tiers in one cart still goes through Razorpay if the total
is above zero. Only a zero-total order skips it.

---

## 5. Core flows

### 5.1 Purchase

```
Browse /e/[slug]
   │
   ├─ POST /api/checkout/hold      → Hold (10 min TTL) + Order(PENDING)
   │                                  409 if sold out
   ├─ registration form            → answers validated against generated Zod
   │                                  form schema snapshotted onto the Order
   │
   ├─ total == 0 ? ──────────────→ markOrderPaid(reason: 'FREE') ──┐
   │                                                                │
   ├─ POST /api/checkout/order     → Razorpay order id              │
   ├─ Razorpay checkout (client)
   │
   ├─ webhook  payment.captured ──┐
   │                              ├─→ markOrderPaid()  [idempotent]
   └─ client   confirm-payment ───┘         │
                                            ├─ tx: Order→PAID, Hold→consumed,
                                            │      quantitySold += n, mint Tickets
                                            └─ best effort: QR/PDF, email, WhatsApp
                                                            │
                                              /checkout/success?order=…
```

Failure modes and their handling:

| Failure | Handling |
| --- | --- |
| Sold out at hold time | 409 with current availability, no order row created |
| User abandons checkout | Hold expires in 10 min, cron releases inventory |
| Payment fails | Order stays `PENDING`, hold released immediately on `payment.failed` |
| Webhook arrives twice | `WebhookEvent` unique insert + `status === 'PAID'` short-circuit |
| Webhook never arrives | Client fallback confirms; if the user also closed the tab, `cron/reconcile-orders` polls Razorpay for `PENDING` orders older than 15 min |
| Email bounces | Logged to `deliveryError`, ticket still valid at `/t/[token]`, retryable |

### 5.2 Check-in

```
Scanner opens /scan/[eventId] → auth (Clerk SCANNER role or event PIN)
   → downloads signed manifest {ticketId: hmac} for the event
   → camera scan → verify HMAC locally → POST /api/tickets/[id]/checkin
        200 { name, tierName, checkedInAt }   → green
        409 { alreadyCheckedInAt, by }        → amber, shows prior scan
        403 { reason: 'REFUNDED' | 'WRONG_EVENT' | 'BAD_SIGNATURE' } → red
```

### 5.3 Notifications

All outbound attendee communication goes through a single orchestrator
`notify(recipientId, type, data)` in `src/lib/notifications.ts`, which fans out to email
(AgentMail) and WhatsApp (hub), respects per-recipient opt-in, and writes a
`NotificationLog` row. **Never call the AgentMail or WhatsApp client directly from a route
or cron job** — this is the single most-repeated rule in the HRMS codebase, and the reason
its delivery reporting is trustworthy.

MVP notification types: `ORDER_CONFIRMED`, `TICKET_ISSUED`, `EVENT_REMINDER_24H`,
`EVENT_CANCELLED`, `REFUND_ISSUED`, `ORGANIZER_DAILY_SALES`.

**Amended 2026-08-19 — a second WhatsApp rail, which `notify()` does not own.**

Everything above is about *us* sending, and on WhatsApp that is expensive: a hub key, an opt-in
row per contact, and an approved Meta template, because outside Meta's 24h customer-initiated
window a template is all the hub can deliver. None of it is configured, so as shipped the WhatsApp
channel reaches nobody.

The manual rail is a **link**, not a send. `src/lib/whatsapp-share.ts` builds a
`https://wa.me/?text=…` click-to-chat URL; the holder taps it on `/t/[token]` and their own
WhatsApp opens with the message written, or an organizer fetches one link per current holder from
`GET /api/orders/[id]/whatsapp-forward` and sends it from theirs. It is keyless, works on a clone
with every integration unset, and is deliberately **outside** `notify()`: nothing is delivered by
us, so there is no `NotificationLog` row to write and no consent of ours to check — the sender is a
human choosing a chat in their own app.

That boundary is the rule to keep. A `wa.me` link must never become a way for the *platform* to
message someone who has not opted in; the moment code sends on its own initiative it belongs
behind `notify()` and the hub. And because such a link carries `/t/<token>` — a bearer credential —
the split of which links go in which message is `buildOrderForwards()`, so a ticket handed on
never travels in the buyer's chat.

---

## 6. Route map

### Pages

| Route | Auth | Purpose |
| --- | --- | --- |
| `/` | public | Landing + featured events, city picker |
| `/[city]` | public | City event feed — SSR, ISR 5 min, in sitemap |
| `/[city]/[category]` | public | Category feed within a city |
| `/e/[slug]` | public | Event detail, tier picker, checkout entry |
| ↳ | | Serves `PUBLISHED` **and `COMPLETED`**; `DRAFT`/`CANCELLED` 404 identically to an unused slug |
| `/checkout/success` | public | Post-payment, links to tickets |
| `/t/[token]` | bearer token | Ticket wallet — QR, add-to-calendar, PDF |
| `/o/[orgSlug]` | public | Organizer's public event list |
| `/dashboard` | Clerk | Org overview: sales, upcoming events |
| `/dashboard/events/[id]` | Clerk | Event editor, tiers, promo codes |
| `/dashboard/events/[id]/form` | Clerk | Registration form builder |
| `/dashboard/events/[id]/attendees` | Clerk | Attendee list + form answers, check-in status, CSV |
| `/dashboard/orders/[id]` | Clerk | Order detail, refund action |
| `/dashboard/billing` | Clerk `OWNER` | Fee breakdown, net payable, settlement history |
| `/dashboard/settings` | Clerk `OWNER` | Org profile, team, fee bearer, payment config |
| `/scan/[eventId]` | Clerk `SCANNER` or PIN | Door scanner PWA |

Discovery routes are the SEO surface. `/[city]` and `/[city]/[category]` need
`generateStaticParams` over a fixed city list in `src/lib/constants.ts`, ISR revalidation,
`generateMetadata` per page, `Event` JSON-LD on `/e/[slug]`, and a generated
`sitemap.xml`. Skipping the structured data is the cheapest mistake to avoid — it is what
gets events into Google's event rich results.

### API

| Route | Method | Auth | Notes |
| --- | --- | --- | --- |
| `/api/checkout/hold` | POST | public + rate limit | Body: `eventId`, `items[]`, `promoCode?` |
| `/api/checkout/order` | POST | public + rate limit | Creates Razorpay order |
| `/api/checkout/confirm` | POST | public | Client fallback path |
| `/api/webhooks/razorpay` | POST | HMAC | `payment.captured`, `payment.failed`, `refund.processed` |
| `/api/tickets/[id]/checkin` | POST | scanner | Conditional update, 409 on replay |
| `/api/tickets/[id]/pdf` | GET | bearer token | `@react-pdf/renderer`, as in HRMS offer letters |
| `/api/events` | GET POST | Clerk | Org-scoped |
| `/api/events/[id]` | GET PATCH DELETE | Clerk | Publish/unpublish |
| `/api/events/[id]/tiers` | POST PATCH | Clerk | Inventory edits via `inventory.ts` only |
| `/api/events/[id]/fields` | GET POST PATCH | Clerk | Registration form builder; archive, never delete |
| `/api/events/[id]/manifest` | GET | scanner | Signed ticket manifest for offline scan |
| `/api/events/[id]/attendees` | GET | Clerk | Paginated + `?format=csv` |
| `/api/refunds` | POST | Clerk `OWNER` | Full or partial |
| `/api/promo` | POST PATCH | Clerk | Per-event codes |
| `/api/admin/retry-delivery` | POST | `ADMIN_SECRET` | Re-sends failed ticket deliveries — **not built** |
| `/api/admin/mark-paid` | POST | `ADMIN_SECRET` | Offline/UPI settlement — **not built** |
| `/api/admin/settlements` | POST | `ADMIN_SECRET` | Cuts a payout batch for one event (PLAN-SETTLEMENT.md) |
| `/api/admin/settlements/settle` | POST | `ADMIN_SECRET` | Records one bank transfer across one or more batches |
| `/api/org/settlements` | GET | Clerk `OWNER` | The organizer's own payout history, read-only |
| `/api/cron/release-holds` | GET | `CRON_SECRET` | Every minute |
| `/api/cron/reconcile-orders` | GET | `CRON_SECRET` | Every 15 min |
| `/api/cron/event-reminder` | GET | `CRON_SECRET` | Daily 09:00 IST |
| `/api/cron/post-event` | GET | `CRON_SECRET` | Daily 02:00 IST |

Schedules in [vercel.json](vercel.json) are UTC. Sub-daily crons require a Vercel **Pro**
plan — on Hobby, `release-holds` and `reconcile-orders` will not fire at these intervals.
Confirm the plan during phase 0, because the hold-expiry safety net is not optional.

Route handler shape, matching bootcamp:

```ts
export async function POST(req: Request) {
  // A malformed body is the caller's mistake, not a 500 on our side.
  const raw = await req.json().catch(() => null);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json<ApiResponse<null>>(
      { success: false, error: "Invalid input" },
      { status: 400 }
    );
  }
  const result = await doTheThing(parsed.data);   // business logic in src/lib
  if (!result.ok) {
    return NextResponse.json<ApiResponse<null>>(
      { success: false, error: result.error },
      { status: 400 }
    );
  }
  return NextResponse.json<ApiResponse<Thing>>({ success: true, data: result.value });
}
```

Every response uses the shared discriminated union from `src/lib/api-response.ts`:

```ts
export type ApiResponse<T> =
  | { success: true; data: T }
  | { success: false; error: string };
```

---

## 7. Conventions

Carried over from HRMS/bootcamp; keep them identical so people moving between repos are
never surprised.

- **Money**: stored in paise (`Int`), displayed as `₹` with `en-IN` locale. Never floats.
- **Dates**: DD/MM/YYYY display, ISO in DB, timezone Asia/Kolkata (IST). Event times are
  stored UTC with an explicit `timezone` column — a venue does not move when DST does.
- **Phone**: normalized to E.164 (`+91XXXXXXXXXX`) for WhatsApp.
- **Migrations**: `prisma migrate deploy` in production, never `db push`. Schema changes are
  versioned SQL files in `prisma/migrations/`.
- **Rate limiting**: `rateLimitAsync()` on checkout, promo validation, and every public POST.
  Checkout hold is the DoS-shaped endpoint — it mutates inventory before any payment.
- **External clients**: each exposes `isXConfigured()` and returns null config rather than
  throwing at import time, so the app boots with the integration unset. Check the guard
  before calling.
- **Content**: pricing copy, FAQ, category lists live as exported constants in
  `src/lib/constants.ts`, not inlined in components. **The one exception is `/help`**: its
  long-form articles are MDX under `src/content/help/`, because a 900-word procedure inside a
  TypeScript string literal is unreviewable and undiffable — and this rule exists to stop copy
  drifting *inside components*, not to force prose into a shape it does not fit. Their
  *metadata* is still a typed constant, in `src/lib/help/registry.ts` (deliberately not
  `constants.ts`, which is shared-ownership per BUILD-PLAN §1). Every surface that links into
  help does so through `HelpLink`, whose `to` prop is the `HelpArticleId` union, so a renamed
  article is a compile error at every call site rather than a 404. See DESIGN.md §10 for how
  that prose is styled.
- **Env**: `.env.local` (not `.env`); every `db:*` script and the Playwright config read it
  explicitly via `dotenv-cli`.

### Environment variables

```
DATABASE_URL / DIRECT_URL                     Neon
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY / CLERK_SECRET_KEY
RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / NEXT_PUBLIC_RAZORPAY_KEY_ID
RAZORPAY_WEBHOOK_SECRET
TICKET_SIGNING_SECRET                         HMAC for QR payloads — rotating invalidates QRs
AGENTMAIL_API_KEY / AGENTMAIL_INBOX
WHATSAPP_HUB_URL / WHATSAPP_HUB_API_KEY / WHATSAPP_TENANT_ID=events
UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
BLOB_READ_WRITE_TOKEN                         Branding + registration uploads — optional, see below
SENTRY_DSN / NEXT_PUBLIC_SENTRY_DSN
CRON_SECRET / ADMIN_SECRET
NEXT_PUBLIC_APP_URL
NEXT_PUBLIC_GOOGLE_MAPS_API_KEY               Maps Embed API — optional, see below
```

**`DIRECT_URL` is the one that will not be in a freshly pulled `.env.local`.** Neon — and the
Vercel–Neon integration that writes the file — exports the non-pooled connection string under the
name `DATABASE_URL_UNPOOLED`. `prisma/schema.prisma` reads `directUrl = env("DIRECT_URL")`. Same
string, different name, so a fresh pull leaves `DIRECT_URL` unset and **every `db:*` command dies
with `P1012: Environment variable not found: DIRECT_URL`** before it opens a connection.

The app itself is unaffected, which is what makes this confusing: nothing at runtime uses
`directUrl` — only `prisma migrate` does. So the site runs perfectly against a `.env.local` that
cannot apply a migration, and the failure surfaces only when someone tries.

The fix is one line — `DIRECT_URL` set to the same value as `DATABASE_URL_UNPOOLED`. Do not point
it at `DATABASE_URL`: that is Neon's `-pooler` endpoint, and pgbouncer cannot run DDL inside a
transaction, which is exactly what a migration is. Anywhere that runs `migrate deploy` needs it —
a developer machine, CI, or a deploy step — and nowhere else does.

`NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` is the one env var that is *meant* to reach the browser:
it travels in the map iframe's `src`, so there is no variant of this that hides it. Google's
control is an HTTP-referrer restriction on the key itself — restrict it to the production
host and `localhost` in the Cloud console, and a copied key is useless elsewhere. Unset,
event pages render the address and a keyless "Get directions" link and nothing breaks.

`BLOB_READ_WRITE_TOKEN` is optional in the same way. Unset, the branding and event forms render
their upload control disabled with a message saying so, and the paste-a-URL field beside it keeps
working exactly as it did before uploads existed — `isBlobConfigured()` is the guard and the two
routes answer 503. It is server-side only and must never be prefixed `NEXT_PUBLIC_`: it grants
write access to the store, and `src/lib/blob.ts` carries `import "server-only"` so a client
component importing it is a build error rather than a shipped token.

Unset, it also disables registration `FILE` fields: `hasUnavailableFileField()` refuses checkout on
an event that asks for one, rather than rendering a picker whose upload would 503. That is the
right degradation but a blunt one — an event with a single optional attachment field cannot sell
at all on a deployment with no token.

`TICKET_SIGNING_SECRET` is the one that needs a rotation plan before launch: rotating it
invalidates every issued QR. Add a `keyVersion` byte to the payload prefix now so a future
rotation can accept both.

---

## 8. Testing

CI (`.github/workflows/ci.yml`) runs, in order: **lint → typecheck → unit → build → e2e**.
Match that sequence locally before pushing.

Tests that need a real dependency are **skipped rather than failed** when it is absent —
`DATABASE_URL` for anything touching inventory, `RAZORPAY_KEY_SECRET` for signature
round-trips. This is bootcamp's convention and it keeps the suite green on a fresh clone.

### Unit (Vitest) — the non-negotiable set

| Test | Asserts |
| --- | --- |
| `inventory.test.ts` | Concurrent holds on the last seat: exactly one wins |
| `inventory.test.ts` | Hold expiry restores availability exactly once |
| `checkout.test.ts` | `markOrderPaid` twice issues one ticket batch |
| `checkout.test.ts` | Webhook + client fallback racing issues one batch |
| `qr.test.ts` | Tampered payload fails verification |
| `qr.test.ts` | Ticket from event A rejected at event B's scanner |
| `refund.test.ts` | Refund restores `quantitySold` and voids check-in |
| `promo.test.ts` | Usage cap is not exceeded under concurrency |

The two concurrency tests are the ones worth writing first — run them with real parallel
`Promise.all` writes against a live Postgres, not mocks. A mocked inventory test proves
nothing about the thing that can actually break.

### E2E (Playwright)

Full purchase → email → `/t/[token]` → scan → duplicate scan rejected. Playwright cannot
drive Clerk, so tests run with `E2E_BYPASS_CLERK=1` / `NEXT_PUBLIC_E2E_BYPASS=1`, which
swaps the middleware for a pass-through and picks the `*Stub` variant in the
`X` / `XClerk` / `XStub` component triple. When adding a Clerk-dependent component, follow
that three-file pattern or the suite will hang on Clerk's UI.

Razorpay is stubbed in e2e — a fake webhook POST with a correctly computed HMAC.

After running Playwright against a shared DB, purge test rows:
`node --env-file=.env.local scripts/purge-e2e-records.mjs --execute`. All `scripts/*.mjs`
are dry-run by default and require `--execute` to write.

---

## 9. Build order

Each phase ends somewhere shippable. Estimates assume one focused developer.

| Phase | Deliverable | Days |
| --- | --- | --- |
| **0. Foundation** | Next 16 scaffold, Prisma + Neon, Clerk, middleware, `ApiResponse`, `rate-limit`, Sentry, CI | 2 |
| **1. Organizer core** | Org + Admin models, `/dashboard`, event CRUD, tier CRUD, publish/unpublish | 3 |
| **2. Public event page** | `/e/[slug]`, SSR, tier picker, availability display, JSON-LD | 2 |
| **3. Inventory** | `inventory.ts`, `Hold`, conditional-update holds, CHECK constraint, `cron/release-holds`, **concurrency tests** | 3 |
| **4. Registration forms** | Field builder UI, dynamic Zod generation, answers, form snapshot, CSV export | 3 |
| **5. Checkout** | Razorpay orders, webhook, client fallback, `markOrderPaid` idempotency, fee ledger, free-event path, `WebhookEvent`, reconcile cron | 5 |
| **6. Tickets** | `Ticket` minting, QR signing, `/t/[token]`, PDF, `notify()` orchestrator, email + WhatsApp | 3 |
| **7. Check-in** | `/scan/[eventId]` PWA, manifest endpoint, conditional check-in, offline queue | 3 |
| **8. Discovery** | `/[city]`, `/[city]/[category]`, sitemap, metadata, ISR | 2 |
| **9. Operations** | Refunds, promo codes, billing/settlement view, retry-delivery, reminder crons | 3 |
| **10. Hardening** | E2E suite, load test on the hold endpoint, Sentry triage, launch checklist | 3 |

**~32 working days to a launchable MVP.** The Townscript review added roughly a week —
registration forms, the fee ledger, the free-event path, and discovery.

Phases 3 and 5 are the load-bearing ones. Everything else is CRUD and can be rushed or
outsourced; those two cannot. If the schedule compresses, cut phase 8 (discovery is pure
growth, worthless before there is supply) then phase 9 (refunds go manual via `scripts/`,
promo codes ship later) before touching time on 3 or 5.

**Sequencing note:** phase 4 lands before checkout deliberately. Registration answers are
collected *during* checkout, so building the form engine afterwards means reopening the
checkout flow — the one place where rework is most expensive.

### Launch checklist

- [ ] `CHECK` constraint on `TicketType` counters is live in production
- [ ] Razorpay webhook registered, HMAC verified against a real event
- [ ] `TICKET_SIGNING_SECRET` set, distinct from staging, `keyVersion` prefix in place
- [ ] Load test: 200 concurrent holds on a 100-seat tier → exactly 100 succeed
- [ ] Scanner tested on airplane mode, then reconnect, then verify queue flushed
- [ ] Sentry alerting on `markOrderPaid` failures — a paid order that fails to mint is P0
- [ ] A refund tested end-to-end against Razorpay test mode
- [ ] `cron/reconcile-orders` verified to recover an order whose webhook was dropped

---

## 10. Known risks

| Risk | Mitigation |
| --- | --- |
| Oversell under flash-sale load | Single conditional UPDATE + DB CHECK constraint; load-tested before launch |
| Paid order fails to mint tickets | Minting is in the same transaction as the status flip; Sentry P0 alert; `/t/[token]` works even if delivery failed |
| Razorpay webhook dropped | Client fallback + `cron/reconcile-orders` polling `PENDING` orders |
| QR photographed and shared | Single-use check-in with visible prior-scan time; door staff see the conflict |
| Venue wifi down | Offline-capable scanner with signed manifest + IndexedDB queue |
| Hold-endpoint abuse exhausting inventory | Rate limit per IP, short TTL, and a per-order quantity cap |
| Clerk dev instance in production | Bootcamp currently ships a `pk_test_` instance — do not repeat that here; verify a production Clerk instance before launch |
| Organizer edits the form mid-sale, breaking exports | Fields are archived not deleted; the form schema is snapshotted onto every order |
| Free-event abuse (bulk fake registrations) | Rate limit + email verification on ₹0 orders above a per-event threshold |
| Fee arithmetic disputed by an organizer | Every fee component stored in paise per order and reproducible from `Organization` settings at order time — never recomputed from current settings |
| Two-sided cold start (no supply, no demand) | Discovery is phase 8 for a reason — win organizers first with the registration-form differentiator, not with a marketplace nobody browses |

---

## Appendix — files to lift, not rewrite

| Take from | File | Change needed |
| --- | --- | --- |
| `hrms-intelliforge` | `src/lib/rate-limit.ts` | none |
| `hrms-intelliforge` | `src/lib/prisma.ts` | none |
| `hrms-intelliforge` | `src/lib/notifications.ts` | swap notification types |
| `hrms-intelliforge` | `src/lib/agentmail.ts` | none |
| `hrms-intelliforge` | `src/lib/pdf.tsx`, `pdf-brand.tsx` | rebrand, ticket layout |
| `intelliforge-bootcamp` | `src/lib/whatsapp-hub.ts` | tenant id → `events` |
| `intelliforge-bootcamp` | `src/lib/api-response.ts` | none |
| `intelliforge-bootcamp` | `src/lib/sprint-payment.ts` | model of `checkout.ts` — same idempotency shape |
| `intelliforge-bootcamp` | `src/lib/razorpay-webhook.ts` | dispatch on order → `Order` table |
| `intelliforge-bootcamp` | `tests/e2e/helpers/env-local.ts` | none |

The WhatsApp hub also needs, on its side:

- **The tenant key.** Run `node --env-file=.env.scripts scripts/onboard-tenant.mjs events`
  from the `intelliforge-otp` repo. Keys are now **DB-backed** rows in `tenant_api_keys`
  (SHA-256 hashed), resolved DB-first, so this needs no secret editing and no redeploy of
  the Fly apps. The older `events:if_live_…` pair in the `WHATSAPP_API_KEYS` env string
  still works as a fallback, but takes a redeploy of both apps to apply.
- **The inbound webhook** — `events:https://<domain>/api/webhooks/whatsapp` in
  `WHATSAPP_TENANT_WEBHOOKS` (still an env string), or inbound replies never come back.
  Probe the exact URL before registering it: a wrong host *or path* fails silently —
  outbound sends keep working and only replies vanish, so nothing looks broken.

See `.claude/skills/otp-whatsapp-tenant-integration/SKILL.md` for the full sequence,
including the opt-in and approved-template requirements that gate the first send.
