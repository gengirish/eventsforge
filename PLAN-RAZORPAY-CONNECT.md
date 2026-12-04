# PLAN — Connect Razorpay (each host's own Razorpay account)

> **STATUS: BUILT 2026-12-04 (T1–T7 on `feat/razorpay-connect`); T0 and the rollout are not done, so
> no real money has crossed this rail.** Planned 2026-12-03. Ported from awaazos, where the same feature
> was built and went live on 2026-10-30 (`docs/RAZORPAY_PARTNER_PLAN.md`, `lib/razorpay-oauth.ts`,
> `lib/storefront-razorpay.ts`, `app/api/vendor/payments/razorpay/{connect,callback}`,
> `app/api/webhooks/razorpay-partner`). This plan uses awaazos's mechanism and changes what
> EventsForge's own rules require: fees, refunds, settlement, reconcile and the
> one-writer-for-`prisma/` build order.

## What it is

The organizer clicks **Connect Razorpay**, approves IntelliForge's Razorpay *Technology Partner*
app on Razorpay's own consent page, and is sent back. From then on, events on the new rail
create Razorpay orders **in the host's account**, as the host, through an OAuth access token.
The buyer's money settles straight into the host's Razorpay balance.

This gives EventsForge a third rail beside the two that exist:

| Rail | Money lands in | Platform fee | Refund executes | Settlement ledger |
|---|---|---|---|---|
| `GATEWAY` (today) | IntelliForge's merchant account | collected | platform keys | yes: we pay the host |
| `UPI_VPA` (today) | host's VPA | **zeroed** | never: offline liability | no |
| **`RAZORPAY_CONNECT`** (new) | **host's Razorpay account** | **zeroed** (see D1) | **host's OAuth token** | **no** |

**What it is not:** Razorpay **Route** or the aggregator / sub-merchant model. With those, buyer
money lands in IntelliForge's account first, which makes us part of the flow of funds. awaazos
made the same call and wrote it down: OAuth access to the host's own account, never
collecting on their behalf.

## Decisions to make before building

| | Decision | Recommendation |
|---|---|---|
| **D1** | **The platform fee on this rail.** The money never passes through us, so nothing can deduct 3% + ₹3 from the payment, the same position as `UPI_VPA`. Razorpay's OAuth orders API has no "application fee" field that we know of (**check this with Razorpay before building**). | Zero it in `computeOrderMoney()` exactly like `UPI_VPA`. Revenue on this rail is the Technology Partner commission Razorpay pays on connected volume. If a fee is still wanted, that is invoicing the host separately, which is a different project. |
| **D2** | **A new enum value, or reuse `GATEWAY`?** | **New value `RAZORPAY_CONNECT`.** `settlements.ts:287` and `reconcile.ts:243` filter `= 'GATEWAY'` in SQL, so a new value keeps connected orders out of settlement and out of the platform-key payment sweep without touching either file. Reusing `GATEWAY` would put connected orders into a batch that pays the host money they already have. |
| **D3** | **Keep the existing `GATEWAY` rail?** | Yes. It is proven with real money (2026-08-29 settlement). A host who won't or can't connect (no Razorpay account, KYC not done) still sells through it. Connected events are opt-in per event, through "How buyers pay". |
| **D4** | **Its own Razorpay app or awaazos's?** | **Its own application** ("IntelliForge Events") under the same Technology Partner account. Redirect URIs, consent-screen branding and the app webhook are per application, and an EventsForge payment arriving at awaazos's webhook would be lost. |
| **D5** | **One Razorpay account on several orgs?** | Refuse it (`ACCOUNT_IN_USE`) with a partial unique index on live connections. awaazos allowed it. Here it would make the revoke webhook disconnect an unrelated organization, and nobody has asked for it. Easy to relax later. |

## Two traps already in the code

These are the reasons this cannot be "add an enum value and a button":

1. **`src/lib/checkout.ts:316`: `feeIsCollectible = fees.paymentMode !== "UPI_VPA"`.** A third
   rail is *fee-collectible by default*. A connected buyer would be charged 3% + ₹3 under
   `feeBearer: BUYER`, and all of it would go to the **host**. That repeats the 2026-08-27
   `UPI_VPA` overcharge exactly. **Flip it to `=== "GATEWAY"`** so any rail added later charges
   no fee unless someone decides it should. Add a test per rail.
2. **`isGatewayRefundable()` checks for a `pay_` prefix.** A connected payment id also starts
   with `pay_`, so today's `processRefund()` would send it to `createRazorpayRefund()` with the
   **platform** keys. Razorpay answers "no such payment" and the refund fails. `processRefund()`
   must decide by `paymentModeSnapshot` first: connected → the host's token, `GATEWAY` → platform
   keys, `UPI_VPA` → offline liability.

## Design

### Schema: `ef-schema`, one migration

```prisma
enum PaymentMode { UPI_VPA  GATEWAY  RAZORPAY_CONNECT }

/// One live Razorpay OAuth connection per organization. A FOURTH exposure class:
/// payoutVpa is ours-to-them, collectionVpa is public, Refund.buyerVpa is buyer PII,
/// these tokens never leave the server and are never logged.
model RazorpayConnection {
  id                 String    @id @default(cuid())
  orgId              String    @unique
  org                Organization @relation(fields: [orgId], references: [id], onDelete: Cascade)
  accountId          String    // acc_…
  mode               String    // "test" | "live", from the public token prefix
  publicToken        String    // rzp_(test|live)_oauth_…; the Checkout `key`, public by design
  accessTokenEnc     String    // AES-256-GCM, AAD = "rzp:access:<orgId>"
  refreshTokenEnc    String    // AAD = "rzp:refresh:<orgId>"
  accessExpiresAt    DateTime
  refreshExpiresAt   DateTime  // past this the host must reconnect
  connectedByAdminId String
  connectedAt        DateTime  @default(now())
  revokedAt          DateTime? // set by disconnect or the revoke webhook; the row is kept as history
  lastIssue          String?   // "AUTH" | "ACCOUNT"; Razorpay refused (revoked / KYC not done)
  lastIssueAt        DateTime?
  @@index([accountId])
}

model Order {
  …
  /// The host account that took this payment. Snapshotted when the Razorpay order is attached,
  /// because a host may disconnect and reconnect a DIFFERENT account. A refund must go to the
  /// account that holds the money, and the webhook matches on it.
  razorpayAccountId String?
}
```

- A partial unique index `RazorpayConnection_live_account` on `(accountId) WHERE "revokedAt" IS
  NULL` (D5), written in the migration's SQL.
- A CHECK `Order_connect_account`: `paymentModeSnapshot <> 'RAZORPAY_CONNECT' OR
  "razorpayOrderId" IS NULL OR "razorpayAccountId" IS NOT NULL`. Add it to
  `verify-constraints.mjs`.
- **Keep the history on disconnect:** set `revokedAt`, null both token columns, keep the row.
  That needs `accessTokenEnc` / `refreshTokenEnc` nullable plus a CHECK that a live row has both.
- `Event.paymentMode` and `Organization.defaultPaymentMode` take the new value with **no default
  change**.

### Server modules: `ef-integrations`

| File | Contents |
|---|---|
| `src/lib/secret-box.ts` (port) | AES-256-GCM, `v1:iv:tag:ct`, per-org-and-column AAD, `PAYMENT_KEYS_ENCRYPTION_KEY`, `isSecretBoxConfigured()`. Copy awaazos's file and its tests verbatim. |
| `src/lib/razorpay-oauth.ts` (port) | `razorpayOauthConfig()` (anything but an explicit `live` is test mode), `authorizeUrl`, signed `state` = base64url(orgId, nonce, expiry) + HMAC with the nonce also in an httpOnly cookie, `exchangeCode`, `refreshTokens`, `revokeToken`, `parseTokenResponse`. **Change:** EventsForge has no `AUTH_SECRET` (Clerk), so the state key is `RAZORPAY_OAUTH_STATE_SECRET`, or HKDF from the encryption key. |
| `src/lib/razorpay-connect.ts` (new) | `getConnectCreds(orgId)`: decrypts, refreshes **on demand** inside `SELECT … FOR UPDATE` on the connection row and re-reads after the lock, because refresh tokens **rotate** and two concurrent refreshes lock the host out. Also `disconnect(orgId)` (best-effort revoke, then clear) and `recordIssue` / `clearIssue`. |
| `src/lib/razorpay.ts` (extend) | Connected calls go through plain `fetch` with `Authorization: Bearer`: `createOrder`, `fetchOrderPayments`, `fetchPayment`, `createRefund`. **The platform-key functions stay byte-identical**, because they are the proven path. Copy the live-key-off-production guard: a `rzp_live_oauth_` public token outside production needs `ALLOW_LIVE_RAZORPAY_IN_DEV=1`. |
| `src/app/api/webhooks/razorpay-partner/route.ts` (new) | Raw body, then HMAC with `RAZORPAY_PARTNER_WEBHOOK_SECRET` **before any DB read** (the secret is platform-wide), then insert-first into `WebhookEvent` (`provider: "razorpay-partner"`), then the top-level `account_id`. Payment events match on `razorpayOrderId` **and** `Order.razorpayAccountId = account_id`, then go to `markOrderPaid()`. `refund.*` events go to `settleRefund()`. `account.app.authorization_revoked` sets `revokedAt`. **Pull the existing webhook's event handling into a shared function** taking a scope (`platform` / `account`), so the two receivers cannot drift (awaazos's `applyRazorpayPaymentEvent`). The status codes keep the existing retry protocol. |

### Money path: `ef-core`, serial, never parallel

- `computeOrderMoney()`: trap 1. Only `GATEWAY` collects a fee. Snapshot zeroed along with the
  charge.
- `createPendingOrder()`: refuse a `RAZORPAY_CONNECT` cart **before `takeHold()`** when the org has
  no live connection (`GATEWAY_NOT_CONNECTED`, 409). Same place and shape as the `UPI_VPA`
  `canCollectByUpi` refusal (`checkout.ts:919`).
- `attachRazorpayOrder()`: on the connected rail, create the order with the host's token and
  write `razorpayOrderId` **and** `razorpayAccountId` in the same conditional UPDATE. Return the
  `publicToken` as the Checkout `key`. A 401 from Razorpay records `AUTH`, a 400/403 records
  `ACCOUNT` (most likely KYC not finished; awaazos never confirmed this against a real unactivated
  account), and either way the buyer gets a clear refusal, not a 500.
- `POST /api/checkout/confirm`: in Connect mode **do not use the Checkout HMAC.** Razorpay's docs
  disagree about which secret signs it. Fetch the payment as the host and require
  `status=captured`, the order's own `razorpayOrderId`, the full amount and INR. The server's own
  read is the proof. This is the branch the route already has for "re-fetch from Razorpay".
- **Capture:** EventsForge mints only on `captured`. An `authorized` payment depends on the
  **host's** auto-capture setting, which we don't control. Ask for capture on order create
  (`payment_capture`) and test it in test mode. If that isn't honoured, the partner webhook
  captures on `payment.authorized` with the host token before `markOrderPaid()`.
- `processRefund()`: trap 2. Connected → `getConnectCreds()` for the org, and only if
  `connection.accountId === order.razorpayAccountId`. A missing connection or a different account
  becomes a **terminal offline liability** ("refund it from your Razorpay dashboard, then mark it
  settled"), the same shape as `GATEWAY_UNREFUNDABLE`. `Refund.requestKey` is still the
  `Idempotency-Key`.
- `reconcile.ts`: add `recoverConnectedPayments()`. It does what `recoverPayments()` does, per org,
  through `getConnectCreds()`, and **only `captured` counts**. Same daily tick, no new cron
  (`vercel.json` stays two entries on `0 0 * * *`). **Optional:** a fifth sweep that refreshes
  connections whose refresh token expires within 30 days, so a host with a quiet season does not
  silently lose online pay. awaazos had no cron and accepted reconnects. We already wake daily, so
  it costs nothing.
- `settlements.ts`: **no change.** The `= 'GATEWAY'` claim already excludes the new rail. Add a test
  that proves it.

### Routes: `ef-api`

- `GET /api/org/razorpay/connect`: `requireRole("OWNER")` first (payout-class authority), env and
  secret-box gate, rate limit, signed state plus the nonce cookie scoped to
  `/api/org/razorpay`, then a 303 to Razorpay.
- `GET /api/org/razorpay/callback`: check the state's HMAC, expiry and cookie nonce, then require
  the session to be OWNER of **the org the state names** (else `owner_only`), then exchange the
  code, then `ACCOUNT_IN_USE`, then store encrypted, then 303 to
  `/dashboard/settings?razorpay=<outcome>`. **Every outcome is a redirect, never JSON**, so this
  handler needs a redirect-shaped sibling of `withApiErrors()`. Log no code, state or token.
- `DELETE /api/org/razorpay`: OWNER. Refused while any **PUBLISHED, not ended**
  `RAZORPAY_CONNECT` event exists (it would become unsellable mid-sale). Otherwise revoke and
  clear.
- `GET /api/org`: add `{ connected, accountId, mode, issue, refreshExpiresAt }`, never a token.
- `PATCH /api/events/[id]`: **you cannot publish a `RAZORPAY_CONNECT` event without a live
  connection**, the same cross-table invariant as `collectionVpa`, enforced in the route.
- Check `src/middleware.ts`: `/api/org(.*)` must already be protected, so the callback is reached
  with the Clerk cookie (a top-level GET from Razorpay, so `SameSite=Lax` carries it).

### UI: `ef-ui`

- `/dashboard/settings` gets a **Payments** card: a "Connect Razorpay" button. When connected it
  shows `acc_…`, a test/live badge, who connected it and when, and Disconnect. It shows
  **Reconnect** when `refreshExpiresAt` is under 30 days away or `lastIssue = AUTH`, and **"Finish
  activating your Razorpay account"** when `lastIssue = ACCOUNT`. Show the `?razorpay=` outcome as
  a toast. Under the button: "No Razorpay account? You can sign up inside the Connect flow"
  (Razorpay's co-branded onboarding; partner platforms get no referral link).
- "How buyers pay" in `event-composer.tsx`, `event-form.tsx` and `org-form.tsx` gets a third
  choice, **Your Razorpay account**. "Publish now" disables itself without a live connection, the
  same pattern as the `UPI_VPA` VPA rule.
- `checkout-form.tsx` / `/e/[slug]`: the connected rail opens Razorpay Checkout with the
  `publicToken` key. Otherwise the buyer flow is the same as `GATEWAY`.
- `order-money-card.tsx`: a connected order shows **no net owed** ("paid directly to your Razorpay
  account"), like `UPI_VPA`. `/dashboard/billing` says connected events are not part of payouts.
- Help centre: a new `connect-razorpay.mdx`, and updates to `when-you-get-paid` and the
  payment-method article, **in the same PR**. No fee numbers. Register it in `registry.ts` and
  `links.ts`.

### Environment variables (set by the owner on Vercel, never pasted into chat)

`RAZORPAY_OAUTH_CLIENT_ID`, `RAZORPAY_OAUTH_CLIENT_SECRET`, `RAZORPAY_OAUTH_MODE` (`test` until
rollout step 3), `RAZORPAY_PARTNER_WEBHOOK_SECRET`, `RAZORPAY_OAUTH_STATE_SECRET`,
`PAYMENT_KEYS_ENCRYPTION_KEY` (`openssl rand -base64 32`). The Connect button renders only when
the client id, the client secret and the encryption key are all set (the `isXConfigured()`
convention). `tests/setup-env.ts` and `playwright.config.ts` blank all six.

## Build order (BUILD-PLAN §0: one `prisma/` writer, money path serial)

| Step | Agent | Work | Runs alongside |
|---|---|---|---|
| T0 | user + Claude in Chrome | Partner dashboard: new application, redirect URIs (prod + `localhost:3100`), **test** app webhook with `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, `refund.failed`, `account.app.authorization_revoked`. Set env vars. Ask Razorpay about D1's application fee. | T1 |
| T1 | `ef-schema` | Migration, enum, `RazorpayConnection`, `Order.razorpayAccountId`, CHECKs, partial index, `verify-constraints` | nothing else |
| T2 | `ef-integrations` | secret-box, razorpay-oauth, razorpay-connect, Bearer client, partner webhook + shared event handler | — |
| T3 | `ef-core` | the two traps, attach, confirm, capture, refunds, reconcile sweep | T4 (different files) |
| T4 | `ef-api` | connect, callback, disconnect, org DTO, publish invariant | T3 |
| T5 | `ef-ui` + help | settings card, the three payment pickers, money card, billing copy, article | T6 |
| T6 | `ef-test` | below | T5 |
| T7 | `ef-review` | adversarial pass on T2–T4 before any live money | — |

## Tests

**Unit** (`tests/unit/`):
- secret-box round trip; wrong AAD, tamper and wrong key all fail.
- state: tampered, expired, other-browser nonce, other org.
- `parseTokenResponse` rejects malformed tokens.
- **fee zeroed on `RAZORPAY_CONNECT` and `UPI_VPA`, charged on `GATEWAY`** (trap 1).
- **a connected refund never calls the platform-key client; an account mismatch becomes an
  offline liability** (trap 2).
- partner webhook rejects a bad HMAC with zero DB reads; an `account_id` mismatch doesn't mark
  paid; a replayed event id doesn't re-process.
- **DB-gated:** two concurrent refreshes → one network call and both callers get the new token;
  a settlement cut over a mixed event claims only `GATEWAY` orders; the `ACCOUNT_IN_USE` index
  holds; a published connected event blocks disconnect.

**E2E** (`tests/e2e/razorpay-connect.spec.ts`, every integration blank):
- the Connect button is hidden with the env unset;
- the callback with another org's state → `owner_only`, nothing stored;
- you cannot publish a connected event without a connection, and the composer disables "Publish now";
- checkout on a connected event with no connection refuses **before** a seat is held;
- the money card on a connected order shows no net.
- State the payment rail in every fixture (`SeedEvent.paymentMode`), per the CLAUDE.md fixture
  rule.

## Rollout

1. **Test mode** (`RAZORPAY_OAUTH_MODE=test`): connect a throwaway org → buy on a connected
   event with Razorpay's test instruments → ticket minted via confirm. Repeat, **closing the tab
   mid-payment**, and check that the partner webhook mints it. Refund it, and check
   `refund.processed` settles the row.
2. **Disconnect from the host's Razorpay dashboard** and check that the revoke webhook marks the
   connection revoked and the settings card asks for a reconnect.
3. **Live app**, live webhook with its own secret, `RAZORPAY_OAUTH_MODE=live`: connect a real host
   (KYC done) → **₹1 ticket → refund**, both in the host's Razorpay dashboard. Record the payment
   and refund ids in memory, as was done on 2026-08-18.
4. Then a host whose **KYC is not finished**: confirm what Razorpay actually returns, and correct
   the `ACCOUNT` mapping if needed. awaazos still lists this as an assumption.
5. Only then point the help article and the onboarding copy at it. `GATEWAY` stays the default
   for hosts who have not connected.

## Risks worth knowing in advance

- **CI is dark** (billing, since 2026-08-06). Run the DB-backed suites locally per CLAUDE.md
  (port 55987, `max_connections=300`) before merging. A green check proves nothing.
- **Revocation mid-sale.** A host can revoke from Razorpay's side at any time, and we cannot stop
  them. Their published events then refuse checkout with `GATEWAY_NOT_CONNECTED` before any seat
  is held. That is the correct failure, but nobody is told. An organizer email on the revoke
  webhook is the follow-up.
- **Refund after reconnecting a different account** cannot be executed by us (trap 2's mismatch
  path). That is accepted and goes to the offline-liability queue, which is the reason
  `Order.razorpayAccountId` exists.
- **The 180-day refresh lifetime** silently retires a quiet host's connection unless the optional
  refresh sweep is built.
