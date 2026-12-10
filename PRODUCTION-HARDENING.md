# PRODUCTION-HARDENING.md

What is configured, what is not, and which gaps cost money. Specific to this deployment —
every item names the file or command that proves or fixes it.

Ordered by what it costs when it goes wrong, not by how hard it is.

> **Verify against Vercel, not `.env.local`.** Everything below inspects the local file
> because that is what is readable from here. Production values live in the Vercel project
> and can differ. `vercel env ls` (after `npm i -g vercel`) is the authoritative check.

---

## 1. Gaps that lose money

### 1.1 `cron/reconcile-orders` — BUILT 2026-08-20

**Status: BUILT.** `src/lib/reconcile.ts` + `GET /api/cron/reconcile-orders`, on the 15-minute
schedule `vercel.json` had been pointing at a 404 ~96 times a day.

It covers the failure this section was written for — **the Razorpay webhook never arrives and the
buyer also closed the tab**, leaving the order `PENDING` with the money captured — by asking
Razorpay directly for the payments against `Order.razorpayOrderId` and routing a `captured` one
into `markOrderPaid({ reason: 'RECONCILE' })`. `escalateUnfulfillablePayment()` never covered
this; it fires when a payment lands on an *expired hold*, a different case, and the sweep now
alerts `PAYMENT_UNFULFILLABLE` when it hits exactly that.

Two sweeps were added beyond the original scope, each for an incident that had already happened:

- **`retryDeliveries()`** — PAID orders with `deliveredAt IS NULL`, which is §1.2's missing
  *detection*, now with automatic recovery attached.
- **`auditUpiClaims()`** — reports stale UPI claims and, separately, claims whose hold is gone
  (`UPI_CLAIM_ORPHANED`, the 2026-08-18 shape). It **verifies nothing**; a cron that promoted a
  claim to a payment would make that rail *type twelve digits, get in free*.

Still worth running before a settlement, because the sweep looks back seven days and logs rather
than pages anyone:

```sql
SELECT reference, "totalPaise", "createdAt" FROM "Order"
WHERE status = 'PENDING' AND "createdAt" < now() - interval '30 minutes'
ORDER BY "createdAt";
```

**What is still missing is the page, not the sweep.** Its alerts go to `console.error`, which on
Vercel means someone has to open the logs. Wiring `ReconcileResult.alerts` into Sentry — already
configured, already used by `qr-label` — is the remaining work, and is the same gap §1.2 records.

### 1.2 A failed delivery is now recoverable — but only by hand, and nothing detects it

**Partly fixed 2026-08-07.** `POST /api/orders/[id]/resend` exists (MANAGER+, org-scoped, rate
limited per order), surfaced as a Ticket delivery card on `/dashboard/orders/[id]` and a
per-row button on `/dashboard/orders`. `POST /api/admin/retry-delivery` — the `ADMIN_SECRET`
route `src/lib/checkout.ts` still names in its comments — does **not** exist.

What is still missing is **detection**. `fulfillOrder()` writes `Order.deliveryError` and moves
on (correct — an email must never unwind a paid order), and nothing alerts on it. A ticket that
fails to send stays unsent until a human looks. That has happened twice already: once emailing
a `localhost` link, once refusing to (§4.2). Both were found by querying the database.

The filters on `/dashboard/orders` are the interim detector — `?delivery=NEVER` and
`?delivery=FAILED` are bookmarkable — but they are a screen somebody has to remember to open,
not an alert. Until §3.1 is done, that is the whole of it.

**Second channel, added 2026-08-19: the organizer can hand the link over on WhatsApp instead.**
`GET /api/orders/[id]/whatsapp-forward` composes one `wa.me` link per current holder and the
Ticket delivery card reveals them; the organizer sends from their own account. This matters here
because it shares *nothing* with the path that failed — no AgentMail, no sending domain, no
`Idempotency-Key`, and not the WhatsApp hub either (which is unconfigured, so every `notify()`
WhatsApp send returns `NOT_CONFIGURED`). When the email stack is the broken part, this is the way
a paid attendee gets their ticket today.

It does not touch detection, and it must not be mistaken for delivery. Nothing is written when
those links are built: `deliveredAt` stays null, `deliveryError` stays as it was, and the standing
query below still reports the order as undelivered — correctly, because we still have no evidence
anyone received anything. Whether the organizer actually pressed send in WhatsApp is outside this
system's knowledge, which is the honest state and is why the row is not touched.

Standing check —

```sql
SELECT reference, "buyerEmail", "deliveryError" FROM "Order"
WHERE status = 'PAID' AND "deliveredAt" IS NULL;
```

**A resend inside 24h only works because the body changes.** AgentMail keys on
`order-{id}-{sha256(body)}`, so a byte-identical resend is accepted, dropped, and still
reported delivered. `OrderDeliveryContext.resendAt` stamps the body to break that. If anyone
ever "tidies" that stamp away, the button goes back to lying — silently.

### 1.3 Rate limiting is in-memory — Upstash is not configured

`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are **unset**, so
`rateLimitAsync()` silently falls back to the in-process `Map` in `src/lib/rate-limit.ts`.

On Vercel that limiter is close to decorative: it resets on every cold start and does not
coordinate across concurrent instances, so the real limit is *N instances × the configured
limit*.

It matters most at `/api/checkout/hold`, which CLAUDE.md flags as the DoS-shaped endpoint —
**it mutates inventory before any payment**. Someone hammering it can hold an event sold out
for free until the reap catches up. The scanner PIN exchange has the same weakness, and a
4-digit PIN is 10,000 guesses.

Fix: provision Upstash and set both variables. No code change — the guard is already there.

### 1.4 The platform fee — CLOSED 2026-12-07

Both halves of this gap are shut.

- **The launch promotion ended on 2026-08-27.** Migration `20260827090000_restore_platform_fee`
  put the rate back to 300 bps + ₹3.
- **The rate is operator-only since 2026-12-06** (live 2026-12-07, migration
  `20261207120000_platform_fee_settings`). It used to be OWNER-editable through `PUT /api/org`,
  which let any organizer zero their own fee. Now:
  - `PlatformSetting` (one row) holds the platform rate.
  - `Organization.platformFeeBps` / `platformFeeFlatPaise` are nullable per-org overrides. NULL
    means "inherit the platform rate".
  - Both are written only through `POST /api/admin/fees`, behind `requireAdminSecret()`.
  - `PUT /api/org` refuses either fee field with 403 `FEE_OPERATOR_ONLY`.
  - CHECKs bound both levels at 2500 bps and ₹100.

**What remains is a decision, not a gap.** Three orgs kept the overrides they had set themselves
while the rate was OWNER-editable: `aquila` 0/0, `federal-bank-gunners` 0 bps + ₹1 and
`outskill-hyderabad` 200 bps + ₹3. A gateway event on `aquila` therefore earns the platform
nothing. Clear an override with `{scope:"ORG",orgSlug,inherit:true}` if it should not stand.
Only `GATEWAY` charges a fee at all; see CLAUDE.md, "The platform fee — operator-set".

### 1.4a Settlement — BUILT 2026-08-28, not yet live

`src/lib/settlements.ts` + `POST /api/admin/settlements[/settle]` + `/dashboard/billing`
(PLAN-SETTLEMENT.md). Before this, a gateway organizer's payout was a bank transfer with **no
record in the system**: the money landed in the IntelliForge Razorpay account, `Settlement` had
never been written to, and reconciliation meant reading Razorpay's own report and subtracting
refunds by hand.

**Two things must happen before it works in production**, and neither is code:

- ~~**`npm run db:deploy`.**~~ **Done 2026-08-28.** Migration
  `20260828120000_settlement_ledger` is applied; `prisma migrate status` reports the schema up to
  date and `Settlement` carries `reference` and a non-null `eventId` in production. Left here as
  a record rather than deleted, because the next migration needs the same warning: do not use
  `npm run db:migrate` — it is `prisma migrate dev` and `.env.local` points at production.
- **Set `ADMIN_SECRET` in Vercel.** Declared in `.env.example`, unset everywhere. The routes
  **fail closed** without it — every request answers 401 — which is the correct posture but means
  the feature is inert until it is set.

What it still does **not** do, deliberately: no automated payout (the transfer is a human at a
bank app; `payoutVpa` / `payoutAccountLast4` / `payoutIfsc` remain display-only), no email to the
organizer when a batch is settled, and no Razorpay Route. A batch records that a transfer
happened; nothing here makes one happen.

One consequence worth knowing before the first payout: **a settled batch is frozen**, so a refund
on an already-paid-out order becomes a debit on that event's *next* batch, and a batch's
`netPaise` can be negative — meaning the organizer owes money back. There is no mechanism to
collect that; it is netted off their next payout, and if the event never sells again it stays
outstanding with nothing chasing it.

### 1.4b The Razorpay webhook must name `www.eventsforge.app` — CLOSED 2026-12-07

**Proven with real money.** The first gateway purchase after the re-open was `EF-7QFYQQ`
(`pay_U9EUdruYGEOjyA`, 2026-12-07 17:05 UTC). Its `payment.captured` webhook landed on the `www`
host and was processed 11 s later, and the ticket was minted and emailed. By 2026-12-09 there were
six paid gateway orders across two orgs. Each was delivered, and every webhook since the re-open
(7 captured, 3 failed) was processed within 11 s. The single unprocessed row is an acknowledged
`ORDER_NOT_FOUND` for a ₹4,999 bootcamp payment on the shared merchant account. It is not one of
our orders. The rest of this section is kept as the reason the URL must not drift back.

By 2026-12-07, `eventsforge.intelliforge.tech` 308-redirects to `https://www.eventsforge.app`.
Razorpay does not follow redirects. A webhook URL still naming the old host therefore fails every
delivery. Each payment still lands, but nothing confirms it automatically. The ticket then
depends on two things:

- the buyer's own browser completing `/api/checkout/confirm`; or
- the **daily** `recoverPayments()` sweep, which can take up to 24 hours.

Fix: in the Razorpay dashboard (Settings → Webhooks), set the URL to
`https://www.eventsforge.app/api/webhooks/razorpay`. Proof: a POST there answers 401 JSON (the
HMAC refusal), not a 308. Then make one real gateway purchase. Its `WebhookEvent` row should have
`processedAt` set and a ticket minted within seconds. The same rule applies to any cron or curl
command written against the old host: `curl -X POST` without `-L` stops at the 308.

### 1.5 Accepted money behaviours — do not "fix" without revisiting

Both are deliberate and documented; they are here so a settlement discrepancy is recognised
rather than investigated as a bug.

- **Goodwill refunds erode the platform fee** (PLAN-REFUNDS-SCANNER decision 4). A money-only
  refund books against the fee first, and `organizerNetPaise()` already subtracts the whole
  refund — so the three parties stop summing to the order total by exactly the sum of
  `feePortionPaise` across the order's money-only refunds.
- **A money-only refund for the full total permanently strands inventory.** The order reads
  `REFUNDED` while every ticket stays `ISSUED` and `quantitySold` never moves, and no later
  refund can recover the seats. The dashboard panel guards this with explicit confirmation
  copy; **the API does not**.

### 1.6 An externally-settled order cannot be refunded through the gateway

**Guarded since 2026-08-07. Read this before refunding anything imported by script.**

`markOrderPaidManually()` — which every `scripts/import-registrations.ts --settled-externally`
row goes through — synthesizes a `manual_…` payment reference. Razorpay has no payment object
for it, so `payments/{id}/refund` answers **"Payment not found"**.

That is correct behaviour and not fixable: the money never arrived through Razorpay, so it
cannot leave through Razorpay.

What made it dangerous was the ordering. `voidAndQueueRefund()` voids the tickets, frees the
seats and flips the order to `REFUNDED` in one local transaction; `processRefund()` only talks
to the gateway afterwards. So the local half committed, the remote half 404'd, and a **real
attendee was left with a dead ticket and no money while the order read `REFUNDED`** — with no
alert, because the row is terminal (`retryable: false`) and the stuck-refund check watches only
retryable rows.

Now: `isGatewayRefundable()` (`src/lib/checkout.ts`) is checked **before** the void, and such a
refund is refused with `GATEWAY_UNREFUNDABLE` unless the caller passes
`acknowledgeOfflineRefund`. The dashboard asks once, in its own dialog, and states plainly that
the tickets die and the money must be returned by hand.

Two things to know when it happens:

- **The refund still shows as `FAILED`.** `RefundStatus` has no "owed, pay by hand" member, so
  the liability is carried in the row's `error` text rather than its status. A dedicated status
  (or a settlement-channel column) is the real fix and is not done.
- **`Order.refundedPaise` is still incremented**, so `organizerNetPaise()` subtracts money that
  was never returned. Reconcile that by hand at settlement.

Standing check for any event whose orders were imported:

```sql
SELECT o.reference, r.status, r."amountPaise", r.error
FROM "Refund" r JOIN "Order" o ON o.id = r."orderId"
WHERE o."razorpayPaymentId" LIKE 'manual\_%' AND r.status <> 'PROCESSED';
```

### 1.7 Ticket transfer: what it does not cover

**Shipped 2026-08-08.** A holder hands their admission on, from `/t/[token]` or from
`/dashboard/orders/[id]`. The safety properties are in CLAUDE.md; these are the edges.

- **A scanner with no signal since before a claim shows the previous holder's name.**
  `manifest/delta` carries renames and the scanner folds them in on every reconnect, so the
  window is "no connectivity at all since the hand-over". The ticket scans green regardless —
  the QR is keyed on the ticket id and survives a transfer — so this is a *human* failure mode:
  staff told to check the name see the wrong one. Brief door staff, or have them check the
  ticket code instead.
- **A QR already emailed to the previous holder keeps scanning after they hand the ticket on.**
  The QR is keyed on the ticket id and survives a transfer — that is deliberate, and it is what
  lets an already-downloaded offline manifest still recognise the ticket at the door. The
  consequence is that the purchase email in the *outgoing* holder's inbox remains scannable.

  Mitigated, not closed. A ticket that has changed hands is emailed **link-only** from then on,
  so no second QR copy is created for the new holder and none is added by a later resend. The
  copy already sent cannot be recalled. The real defences remain: check-in is single-use, so
  only one of them gets in, and the scanner shows the **current** holder's name (kept fresh by
  the manifest delta). Brief door staff to check the name, not just the green tick.
- **The resend used to mail the rotated link back to the previous holder. Fixed 2026-08-14.**
  `claimTransfer()` rotates `Ticket.token` for one reason — to kill the outgoing holder's link —
  and the ticket email is built out of `/t/{token}`. Delivery, however, sent one message per
  *order* to `Order.buyerEmail`, carrying every ticket on it. So after a claim, the buyer's copy
  contained the **new** holder's freshly rotated token, and every press of "Resend" handed it
  back to the person the transfer had just taken it from. It also meant the new holder received
  nothing at all.

  Delivery is now one email per **current holder** (`groupByCurrentHolder()` in
  `src/lib/delivery-recipients.ts`), so a transferred ticket goes to whoever holds it and to
  nobody else, and an order with one seat handed on sends two emails. There is deliberately no
  fall back to the buyer: a transferred ticket with no holder address is reported as a delivery
  failure. `tests/unit/ticket-delivery.test.ts` asserts the previous holder's copy does not
  contain the rotated token.

  Worth noting what this does *not* undo — a resend performed before the fix already posted the
  live token to the previous holder, and that email cannot be recalled. If an event ran with
  transfers and resends between 2026-08-07 and 2026-08-14, rotate the affected tickets' tokens
  (regenerating `Ticket.token` invalidates the leaked link; the QR is unaffected).
- **Whoever holds a ticket link can give the ticket away.** That is inherent to a bearer
  credential with no attendee accounts (BLUEPRINT §2). Forwarding a link already shares the
  ticket today; transfer adds the ability to take it permanently. The mitigation is that the
  outgoing holder is emailed the moment a claim lands, so they find out by email rather than at
  the door — see `notifyTransferCompleted()`, and do not make that send conditional.
- **`toEmail` is not verified.** A typo sends the claim link to a stranger's inbox, and it is a
  bearer credential. The offer can be withdrawn until it is claimed, which is the only recovery.
- **A claim page can look usable while its file upload is refused.** `loadClaim()` computes
  `unusableReason` from the transfer's `status`/`expiresAt` and the ticket's
  `status`/`checkedInAt` — it never consults the *event's* status. `prepareRegistrationUpload()`
  does: it requires `PUBLISHED` and `endsAt > now`. So if an event is cancelled while an offer is
  still `PENDING` and unexpired (offers live up to 7 days, so a cancellation of a future or
  multi-day event is realistic), the claim page renders its questions normally but a `FILE`
  field's upload answers `EVENT_UNAVAILABLE`, and the claimant sees a form that cannot be
  submitted with no way to tell why. Narrow — it needs a non-PUBLISHED event *and* a FILE field on
  that event — but the failure is indistinguishable from a bug.

  Deliberately **not** fixed by loosening the upload gate: that gate is the only thing standing
  between an anonymous endpoint and free file hosting. The honest fix is for `loadClaim()` to
  refuse a claim on an event that is no longer live, which is a change to transfer semantics
  (should a cancelled event's ticket still be transferable at all?) and a product decision rather
  than a patch.
- **No E2E coverage.** See below.

### 1.8 A mistyped code is refused as a forgery, and a door failure leaves no trace

**Found 2026-08-09, in the runtime logs of the 2026-08-08 event. Not fixed.**

Two `POST /api/tickets/{code}/checkin` requests arrived at 13:45:51 and 13:46:07 IST, fifteen
seconds apart, both **403**, for ticket code `EF-ZKN8CV-01` — a code shaped exactly like a real
one that exists nowhere in the database. The path carried a *code*, not an id, so this was
**manual entry**, the camera-denial fallback. Somebody typed a code at a door, was refused
twice, and stopped. **No attendee was ever recorded as admitted at that event.**

Two defects, both in `src/app/api/tickets/[id]/checkin/route.ts`:

**1. `!ticket` returns `BAD_SIGNATURE`.**

```ts
if (!ticket) {
  return forbidden("This code is not valid", "BAD_SIGNATURE");
}
```

The scanner renders that red, as a forgery. A volunteer who mistypes one character sees exactly
what they would see for a forged pass, with nothing suggesting they check the digits. CLAUDE.md
is explicit that the refusals must stay distinct because `WRONG_KEY` "reads very differently at
a door from `BAD_SIGNATURE`", and collapsing them "turns an operator mistake into a turned-away
attendee". That is precisely what happened here. Manual entry needs its own `NO_SUCH_CODE`
refusal — *"No ticket with that code. Check the digits."*

**2. Nothing records that a scanner was ever running.**

There is no model for a scanner session, no log of a manifest download, and the check-in route
persists only on success. So **zero check-ins and fifty check-ins stranded unsynced in a
volunteer's IndexedDB are indistinguishable from the server.** The queue flushes only when the
scanner app is reopened; if the tab was closed after the event, they are still on that phone.

That is why the 2026-08-08 door cannot be diagnosed now, and why every future one will fail the
same way until it changes. The cheapest fix is a `checkInSource`-tagged attempt log — even
refused attempts — so a post-event query can answer "was the door running, and what did it
refuse?". Sentry (§3.1) would have caught the two 403s live.

**Interim, before any event:** run the §6 checklist item 1 for real — scan a genuine printed
ticket *and* enter one code by hand — on the day, at the venue, before doors.

### 1.9 The scanner's list went permanently stale — and refused 96% of a real event

**Root cause of the 2026-08-08 door failure. Fixed 2026-08-09.**

The operator scanned tickets and the scanner said *"Do not admit — Not on the list for this
event"*. Three defects compounded, and none of them involved connectivity:

**1. The delta carried no additions.** `GET /api/events/[id]/manifest/delta` returned
revocations (and later renames) only. It had no concept of a ticket sold *after* the cached list
was cut.

**2. Nothing ever re-downloaded the full list.** `sync()` full-syncs only on first load or when
a human presses "Refresh list". Mount and reconnect both pass `"auto"`, which is delta-only once
a manifest exists.

**3. `ttlSeconds` was stored and never read.** The cached manifest had no expiry at all.

Together: **a manifest, once cached, was authoritative forever, and could never learn about a
new ticket.** The door PIN was set on 2026-08-04, when the event had **2 tickets**. The other
49 were minted on the 5th, 6th and 7th by the registration importer. On the day the scanner was
still running the 2-ticket list, so 96% of attendees were refused — on full signal it would have
behaved identically.

**4. The copy blamed the attendee.** `UNKNOWN` rendered as "Do not admit — Not on the list for
this event", which reads as a bad ticket. It means "not in the copy of the list on this phone",
which is at least as often our fault. A volunteer following that turns away valid holders.

Fixed:

- the delta returns `added: ManifestTicketDto[]` for tickets ISSUED since `since`, riding the
  same upsert-by-id path as renames;
- `sync()` honours `ttlSeconds` and takes the whole list again past it;
- `UNKNOWN` now reads *"Not on this device's list"*, states the list's age and ticket count, and
  says to refresh rather than to refuse.

Replayed against the real event data: the stale manifest held **2** tickets, the old delta would
have added **0**, the new delta adds **48** — coverage 50/51 after one sync (the 51st is
correctly excluded as refunded).

**Still not fixed:** there is no server-side record that a scanner session ever ran, so a door
that fails silently is still only diagnosable from Vercel runtime logs, and only inside their
retention window. This one was caught because the logs were still there. §1.8.

---

## 2. Availability

### 2.1 No timeout on outbound gateway calls

Neither the Razorpay SDK path nor `createRazorpayRefund()`'s `fetch` sets one. A hung call
pins a Vercel function against its wall clock while holding nothing useful. Pre-existing, not
introduced by the refund work. Add an `AbortSignal.timeout(…)` to the `fetch` and a client
timeout to the SDK.

### 2.2 The payment transaction is a lock window

Already correct in code, and the single easiest thing for a future change to break.
`consumeHold()` holds `TicketType` row locks until the caller commits, blocking **every**
concurrent buyer on those tiers. Measured: a 6s body stalled them all for 6s.

If you add anything to `markOrderPaid()`'s transaction or `voidAndQueueRefund()`'s, it must be
a database write and nothing else. No HTTP, no email, no PDF, no blob upload.

### 2.3 Hold expiry no longer depends on the server clock

Fixed in migration `0004_timestamptz`, applied in production. Worth knowing why it mattered:
every `DateTime` was `timestamp without time zone` compared against `now()` (`timestamptz`),
so on a non-UTC session `takeHold`'s conditional UPDATE refused tiers that were **100% free** —
a total sales outage presenting as a healthy app.

`scripts/verify-constraints.mjs` now fails if any zoneless column reappears. Keep that check in
CI.

---

## 3. Observability — currently near zero

### 3.1 Sentry is wired but inert

`SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` are **unset**, so `Sentry.init` never runs and
`onRequestError` is a no-op. `sentry.server.config.ts`, `sentry.edge.config.ts` and
`instrumentation.ts` are all in place — this is one environment variable away from working.

Until it is set, every failure in this document is discovered by running SQL.

### 3.2 What has no alert today

Each writes `console.error` and nothing else. Once Sentry is on, these deserve alerts:

| Signal | Where | Means |
|---|---|---|
| `INVENTORY CORRUPTION absorbed by the reap` | `inventory.ts` | `tiersClamped > 0` — ledger already broken |
| `PAYMENT_UNFULFILLABLE` | `checkout.ts` | money captured, no tickets, refund queued |
| stuck refunds (>24h, still retryable) | `cron/drain-refunds` | money owed to a real person |
| `DELIVERY_PENDING` / `deliveryError` | `checkout.ts` | a buyer has no ticket email |

---

## 4. Security posture

### 4.1 Currently correct — keep it that way

- **`E2E_BYPASS_CLERK` is double-locked**: it requires `NODE_ENV !== "production"` *and* the
  flag, and even then only supplies a claimed user id whose `Admin` row must already exist.
  It must never appear in Vercel's production environment.
- **The scanner never holds `TICKET_SIGNING_SECRET`.** The server signs the manifest; the
  scanner does a lookup and a comparison. A stolen scanner phone can recognise tickets, not
  mint them.
- **Door PINs are scrypt hashes** (migration 0003). They cannot be recovered, only replaced —
  which is why the dashboard shows a PIN once, at the moment it is set.
- **`orgId` is never taken from a request.** Every scoped query carries an explicit
  `where: { orgId: session.orgId }`. Verify with
  `grep -rn "requireRole\|requireSession\|requireScannerAccess" src/app/api/`.
- **Image uploads trust the bytes, never the filename.** `src/lib/blob.ts` matches PNG/JPEG/WebP
  signatures and refuses SVG; the uploader's filename is never read, so the stored path cannot
  carry a traversal sequence or a second extension. Both routes are role-gated to the floor of
  the route that persists the URL — OWNER for a logo, MANAGER for a banner — so nobody can spend
  storage producing a URL they cannot save.
- **The upload routes are the only endpoints that check `Origin`.** They accept
  `multipart/form-data`, the one content type here that a cross-origin HTML form can POST without
  a CORS preflight. Clerk's `SameSite=Lax` cookie also blocks it, but that is a default we do not
  control; the explicit check is in `src/app/api/org/_upload.ts`. Every other mutation is
  protected by being JSON.

### 4.2 `NEXT_PUBLIC_APP_URL` is load-bearing for correctness, not just links

A real buyer was once emailed `http://localhost:3000/t/…` from a laptop-run retry, and every
signal said the send succeeded. Delivery now refuses to compose links against localhost. The
consequence to remember: **any script that sends email must be run with the production
origin explicitly set** —

```bash
NEXT_PUBLIC_APP_URL="https://www.eventsforge.app" npx dotenv -e .env.local -- tsx …
```

### 4.3 Secret rotation is supported but never exercised

`TICKET_SIGNING_SECRET` accepts `"v2:new,v1:old"`; the first signs, all verify, and the QR
carries its key version. Rehearse a rotation **before** you need one — an untested rotation
path during an incident invalidates every issued QR.

### 4.4 Accepted risk: the manifest signature is not verified client-side

`EventManifestDto.signature` is stored but never checked by the scanner, so a tampered
IndexedDB cache is undetected offline. Bounded: the server re-verifies every check-in, so a
forged local manifest changes what is *displayed*, never what is *recorded*.

---

## 5. Data and privacy

- **Registration CSVs are PII** — names, emails, phone numbers. `/*.csv` is gitignored. Never
  paste rows into commits, issues or logs.
- **Test fixtures have polluted production before**: 33 of 34 organizations were once
  `checkout-test-…` throwaways, a dozen of them PUBLISHED and publicly listed. After any
  Playwright run against a shared database:
  `node --env-file=.env.local scripts/purge-e2e-records.mjs --execute`
- **Delete the organization, never just the orders.** `Hold.orderId` is `ON DELETE SET NULL`,
  so an order-only cleanup leaves a `CONSUMED` orphan hold propping up `quantitySold` on a tier
  with no matching order — a permanently oversold event.
- **A forwarded ticket puts a bearer credential in somebody's chat history — by design.** The
  "Send to my WhatsApp" button on `/t/[token]` and the organizer's `whatsapp-forward` links both
  carry `/t/<token>`, which is the ticket. This grants nothing the product did not already hand
  out: the page tells people to screenshot the QR, and the QR alone checks that person in. What is
  worth knowing is the *shape* of the exposure — a chat message is forwardable, searchable and
  outlives the event, and the token does not expire. Revocation is regenerating `Ticket.token`,
  which there is still no UI for; single-use check-in is the actual defence (§1.7). Organizer-side
  links are `no-store, private` and fetched only when the button is pressed, so they are not sitting
  in the HTML of an open dashboard tab.
- **Confirm Neon backups / PITR retention** covers at least one full event cycle.
- **Uploaded branding images are orphaned on purpose, and never reclaimed.** An upload writes the
  blob the moment a file is picked; the URL only reaches the database on Save. Abandoning the
  form, or picking three files in a row, leaves objects nothing references. This is accepted:
  Blob storage is roughly $0.023/GB-month, so a thousand orphaned 5 MB images is about
  $0.12/month, and both alternatives are worse. A cleanup cron would be a fourth entry in
  `vercel.json` with no handler (§1.1 records what the first three cost); delete-on-replace needs
  the client to track which URLs it uploaded *this unsaved session*, and getting that wrong
  deletes an image off a live public page. The `org/{orgId}/` pathname prefix is the seam: a
  future reconciliation, or a tenant deletion, can find every asset of one organization with
  `list({ prefix })` and no schema column.
- **A deleted organization's uploaded images persist.** `Organization` cascades across every
  tenant-scoped table, but nothing cascades into Blob. Relevant if a DPDP/GDPR erasure request
  ever arrives; the prefix above is how it would be answered.
- **EXIF is stripped only when `sharp` loads, and never from a PDF or a HEIC.** Two separate gaps
  under one heading:
  - *Branding images.* The re-encode is deliberately opportunistic (CLAUDE.md, "Branding
    uploads"), so on a deploy where the native binary is missing the upload still succeeds and the
    original bytes are stored — GPS coordinates from a phone camera included. The degradation is
    silent by design; `width`/`height` coming back as `0` is the only signal, and nothing alerts
    on it.
  - *Registration `FILE` answers.* `uploadRegistrationFile()` re-encodes PNG, JPEG and WebP
    through the same path, but **passes PDF and HEIC through untouched**, so whatever metadata
    they carry survives. Neither is an oversight. A PDF cannot go through `sharp` at all. HEIC is
    passed through because `reencode()` picks its output encoder from the mime and has no HEIC
    branch — routing it there would emit JPEG bytes under a `.heic` name, which is precisely the
    filename-lies-about-content failure `extensionMatchesBytes()` exists to prevent — and because
    deployments vary on whether `sharp` carries libheif, so decoding would reject real iPhone
    photos on some builds and not others. The exposure is narrower than the branding case (these
    blobs are private and reach only the organizer who must read them) but it is real: an
    attendee's ID photo may carry the coordinates of their home.
- **An uploaded branding blob is public the instant it exists, before the form is saved.** A DRAFT
  event's banner is therefore reachable at a URL while the event itself is unpublished. Harmless
  for a poster. This entry used to warn that the same module was "the obvious place to serve
  `FILE` registration answers later, where it would not be" — that came true, and the answer was
  a **separate function** (`uploadRegistrationFile()`, `access: "private"`) rather than a flag on
  the existing one, so the public default could not be inherited by accident. See CLAUDE.md,
  "Registration file uploads".
- **Registration attachments are orphaned on the same terms as branding, but attendee-driven.**
  The upload fires at submit, before `/api/checkout/hold` — it has to, because
  `createPendingOrder()` validates the answers before it takes the hold — so a buyer who uploads
  and then abandons at the payment step leaves bytes nothing references. Bounded by the 5 MB cap
  and a 5/min per-IP limit, and accepted for the same reasons §5 already accepts branding
  orphans. The `event/{eventId}/reg/` prefix is the seam a retention sweep or an erasure request
  would work on.

---

## 6. Before each event — the door checklist

1. **A real phone scans a real printed ticket.** Not an emulator. This caught the HMAC
   truncation bug that would have refused every genuine attendee.
2. **Rescan the same ticket** → amber naming *when* and *by whom*. If it goes green twice, the
   replay defence is gone.
3. **Airplane mode**: scan queues, reconnect, flushes, and **no duplicate check-in lands**.
4. **A refunded ticket reads red.**
5. **Camera denial** falls back to manual code entry — phones refuse permission more than you
   expect.
6. **The door PIN is known to the staff who will be there**, and works. It cannot be recovered
   if lost, only replaced.
7. **Capacity**: `quantityTotal - quantityHeld - quantitySold` covers everyone expected.
8. **No `PENDING` orders older than 30 minutes** (§1.1 query) and **no `PAID` orders with a
   null `deliveredAt`** — `/dashboard/orders?delivery=NEVER` and `?delivery=FAILED` answer the
   second one without SQL.
9. **Download the manifest at the venue, not the night before.** Transfers claimed after the
   download show the previous holder's name until the scanner next has signal (§1.7). A fresh
   pull at the door costs seconds and closes the window.
10. **No unclaimed transfers you were expecting to land.** A pending offer means the *original*
    holder still has the working ticket — which is correct, but tells you who to expect.

---

## 7. Fix order

If you do nothing else, do these three — they are the ones that cost money or hide failures:

1. **Set `SENTRY_DSN`** (§3.1). One variable; turns every other item from "found by SQL" into
   "found by alert". This is now the single highest-value item on the list — the resend button
   and the order filters made delivery failures *recoverable*, which means the only thing still
   missing is noticing them.
2. **Provision Upstash** (§1.3). One variable pair; makes the limiter on the inventory-mutating
   endpoint real. It also now backs the transfer and resend limits, which are in-process and
   therefore close to decorative on Vercel.
3. ~~**Build `cron/reconcile-orders`** (§1.1)~~ — done 2026-08-20. `event-reminder` and
   `post-event` are still phantom entries in `vercel.json`; build them or delete them, so the
   schedule stops lying about safety nets that do not exist.
4. **Route the sweep's alerts somewhere a human reads** (§1.1). It now *finds* money without
   tickets and tickets without email; it reports both to `console.error`. Sentry is configured
   and `qr-label` already reports to it — that is the last hop between detection and noticing.

## 8. E2E coverage debt

Five surfaces shipped with unit tests only and no Playwright spec: **ticket transfer**,
**delivery resend**, **order search/filters**, the **`GATEWAY_UNREFUNDABLE`** refund guard, and the
**manual WhatsApp forward** (23 unit tests across `whatsapp-share` and `whatsapp-forward`; no spec
covers the button, and the part a spec could not reach anyway is whether a real WhatsApp client
parses the `wa.me` link — the same gap the camera left in the scanner).

Transfer is the one worth writing first. It is a four-hop flow — offer → claim page → submit →
the old `/t/[token]` dies while a new one renders — and no unit test crosses a page boundary.
Its two cross-page refusals (a replayed claim link; a claim on a ticket scanned in between) are
likewise unreachable from a unit test.

**Do not run `npm run test:e2e` on a laptop without repointing `DATABASE_URL` first.**
`playwright.config.ts` strips live Razorpay and AgentMail credentials; it does not strip the
database, so the suite runs against production. Use the integration CI job, which spins its own
throwaway Postgres 17.
