# WhatsApp notifications through Omnly

Transactional WhatsApp messages for EventsForge: booking confirmations, reminders, event changes,
cancellations and a new-booking alert to the organiser, sent through Omnly
(`panel.omnly.in`) from the platform's own WhatsApp number.

Everything sits behind **`WHATSAPP_NOTIFICATIONS_ENABLED`**, which is off unless it reads `true`.
Off, every message is still recorded, as `SKIPPED_DISABLED`, and nothing leaves the server.

Email is unaffected. WhatsApp is an extra channel beside it, never a replacement.

---

## 1. Architecture

```
 payment verified ─┐                                   ┌─> Omnly  POST /restapi/requestjson.php
 (any rail)        │                                   │        (Authorization: Basic <authkey>)
                   ▼                                   │
 fulfillOrder() → deliverOrder() ─ scheduleOrderWhatsApp() ─ after() ─> dispatchDueNotifications()
                   │                   │                                  ▲
                   │                   └─ NotificationLog rows (QUEUED)   │ daily reconcile tick
                   │                                                      │ /api/cron/dispatch-notifications
                   └─ email, as before                                    │ (by hand)
                                                                          │
 Omnly ── POST /api/webhooks/omnly/status?token=… ─> handleStatusWebhook() ─> SENT → DELIVERED → READ
 Omnly ── POST /api/webhooks/omnly/inbound?token=… ─> STOP / UNSUBSCRIBE recorded (if inbound is on)
```

### The outbox: `NotificationLog`

Every WhatsApp message is one `NotificationLog` row with `channel = WHATSAPP`, written **before** any
network call. The row is the queue, the audit trail and what the dashboard reads.

| Status | Meaning |
|---|---|
| `QUEUED` | Waiting for its `scheduledFor` time. A reminder is queued days ahead. |
| `PENDING` | Claimed by a dispatcher, so the request is in flight. |
| `SENT` | Omnly accepted the request and returned a Log ID (`providerMessageId`). |
| `DELIVERED` / `READ` | A delivery receipt arrived from Omnly. |
| `FAILED` | Terminal. `error` says why, in words the organiser can read. |
| `CANCELLED` | No longer relevant, e.g. a reminder for an event that was moved or cancelled. |
| `SKIPPED_DISABLED` | The master switch was off at enqueue or when the row came due. |
| `SKIPPED_NO_CONSENT` | The buyer did not tick the box, the number replied STOP, or the organiser's number replied STOP. |

These rules hold the outbox together (`src/lib/whatsapp-outbox.ts` explains each one):

- **The unique `idempotencyKey` is the guard.** The key is
  `{TYPE}:{orderId|ticketId|eventId[:vN]}:{e164}`. A replayed payment webhook, a reconcile retry and
  a double click all land on the row that already exists.
- **The dispatcher claims with `FOR UPDATE SKIP LOCKED`.** Two dispatchers running at once never
  send the same row.
- **Only safe failures are retried.** A dropped connection, a 429 or a 5xx goes back to `QUEUED`
  with exponential backoff, up to 5 attempts. A 4xx or an error body becomes `FAILED` straight away.
  **A timeout is never retried.** The send may already have gone through, and Omnly takes no
  idempotency key, so a retry could deliver the message twice.
- **The flag and consent are each checked twice:** once at enqueue and again just before the send.
  Turning the flag off stops what is already queued, and a STOP that arrives after a reminder was
  queued is respected.
- **Nothing in the outbox throws to its caller.** Every failure ends up as a row status.

### Triggers

| Trigger | Where | What it queues |
|---|---|---|
| An order becomes PAID (Razorpay webhook or confirm, UPI verify, free, comp invite) | `deliverOrder()` → `scheduleOrderWhatsApp()` | One `TICKET_ISSUED` per held ticket, each with its own ticket button, plus 24 h reminders and one `ORGANIZER_NEW_ORDER` |
| Organiser changes the date, time or venue | `PATCH /api/events/[id]` → `onEventScheduleChanged()` | Queued reminders and updates are cancelled, then a fan-out job writes one `EVENT_UPDATED` per booking and fresh reminders |
| Organiser cancels the event | `PATCH /api/events/[id]` → `onEventCancelled()` | Queued messages are cancelled, then one `EVENT_CANCELLED` per booking |
| Daily `reconcile-orders` tick (05:30 IST) | `sweepWhatsApp()` | Sends whatever is due (reminders, retries), recovers interrupted sends, and catches up any order whose after-response enqueue never ran |
| Organiser presses **Resend ticket on WhatsApp** | `POST /api/orders/[id]/whatsapp` | A fresh `TICKET_ISSUED` per ticket still held, at most once per booking every 10 minutes |

The payment path changed by exactly one line: a synchronous call that writes rows and schedules
the send with `after()`. A payment webhook never waits on Omnly, and a WhatsApp failure can never
fail one.

### Consent

- **The attendee gets a message only when both of these hold:**
  - they ticked *"Send my tickets and event updates on WhatsApp"* **on that booking**
    (`Order.whatsappOptIn` and `whatsappOptInAt`; unticked by default, and only enabled once a
    phone is typed);
  - **that number has not replied STOP since.** The phone-level `NotificationPreference` is
    decided by whichever is newer, the tick or the STOP.

  An unticked booking still gets a `SKIPPED_NO_CONSENT` ticket row, so the organiser's badge can
  say "No consent". It gets no reminder rows.
- **The organiser** gets the new-booking alert on `Organization.notificationPhone`, which only an
  OWNER sets in Settings. If that number replies STOP, alerts pause, and Settings says so.
- **Marketing is out of scope.** Every template here is transactional.

### Delivery receipts and replies

- **`/api/webhooks/omnly/status?token=`** takes Omnly's `Mobile`, `Status`, `Log ID` and `Time`,
  with keys in any case or spacing:
  - Receipts only move a row forward: `SENT → DELIVERED → READ`, and `FAILED` only from `SENT`.
  - Every receipt is also stored as a `NotificationEvent` audit row.
  - A receipt that beats the dispatcher's own `SENT` write is adopted once that write lands.
  - It answers 200 even for an unknown Log ID; the body is kept for a human to look at.
- **`/api/webhooks/omnly/inbound?token=`** stores replies only when `WHATSAPP_INBOUND_ENABLED=true`.
  An exact `STOP`, `UNSUBSCRIBE` or `CANCEL MESSAGES` withdraws consent for that number. Nothing
  ever replies.
- **Both receivers authenticate with `OMNLY_WEBHOOK_TOKEN`**, compared in constant time. Omnly does
  not sign its callbacks. An unset or weak token makes both refuse **every** request.

### What people see

- **The checkout page:** the WhatsApp tick box, showing the number it will use.
- **`/dashboard/orders`:** a WhatsApp badge per booking (Queued, Sent, Delivered, Read, Failed or
  No consent), with "1/2" when a multi-ticket booking is mixed.
- **`/dashboard/orders/[id]`:**
  - the booking's badge and consent record (when it was ticked, and to which number);
  - the Resend button;
  - every message, with its IST time and failure reason.
- **`/dashboard/notifications`:** every WhatsApp message in the organisation, MANAGER and above,
  filterable by status, type and event.
- **`/dashboard/settings`:** the organiser's alert number, with a notice if it replied STOP.
- **`GET /api/admin/notifications`:** the same list across every organisation, behind
  `ADMIN_SECRET`, for the platform operator. It returns JSON only and has no UI.

No surface ever renders a stored payload, because a payload carries a ticket's bearer token.

### Files

| Area | Files |
|---|---|
| Omnly client | `src/lib/omnly/{config,client,phone,redact,webhook}.ts` |
| Templates | `src/lib/notification-templates.ts` |
| Outbox, triggers, Resend | `src/lib/whatsapp-outbox.ts`, `src/lib/whatsapp-consent.ts` |
| Receipts and replies | `src/lib/whatsapp-receipts.ts`, `src/app/api/webhooks/omnly/{status,inbound,_receive}` |
| Dashboard | `src/lib/whatsapp-{status,dashboard}.ts`, `src/components/dashboard/whatsapp-*.tsx`, `notification-filters.tsx`, `/dashboard/notifications` |
| Routes | `api/orders/[id]/whatsapp`, `api/admin/notifications`, `api/cron/dispatch-notifications` |
| Schema | migrations `20261207090000_whatsapp_omnly_outbox`, `20261207100000_order_whatsapp_consent` |

---

## 2. Environment variables

All are server-side. **None is `NEXT_PUBLIC_`**, and none ever reaches a client bundle. Each is
read through Zod in `src/lib/omnly/config.ts`. A malformed value is reported by variable name,
never by its contents.

| Variable | Required | Default | Notes |
|---|---|---|---|
| `WHATSAPP_NOTIFICATIONS_ENABLED` | — | `false` | The master switch. `true`/`1` turns it on; anything else is off. |
| `OMNLY_AUTHKEY` | to send | — | 8–512 characters with no whitespace. Only ever sent in the `Authorization` header and never logged; `redact.ts` strips it from every stored response and error. |
| `OMNLY_AUTH_MODE` | — | `raw` | `raw` sends `Basic <key>`; `base64` sends `Basic base64(<key>)`. Omnly's docs do not say which; see §5. |
| `OMNLY_BASE_URL` | — | `https://panel.omnly.in` | Must be https. Plain http is accepted only for localhost, where the mock listens. |
| `OMNLY_WEBHOOK_TOKEN` | for receipts | — | 32–256 URL-safe characters. Goes in both webhook URLs. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. |
| `WHATSAPP_INBOUND_ENABLED` | — | `false` | Turn on together with the master switch, so that a STOP is listened to. |
| `OMNLY_WID_BOOKING_CONFIRMED` | to send | — | Template id of `ef_booking_confirmed`. |
| `OMNLY_WID_EVENT_REMINDER` | to send | — | `ef_event_reminder` |
| `OMNLY_WID_EVENT_UPDATED` | to send | — | `ef_event_updated` |
| `OMNLY_WID_EVENT_CANCELLED` | to send | — | `ef_event_cancelled` |
| `OMNLY_WID_ORGANISER_NEW_BOOKING` | to send | — | `ef_organiser_new_booking` |
| `WHATSAPP_REMINDER_OFFSETS_HOURS` | — | `24` | `24`, `2` or `24,2`. Leave it at 24 while crons are daily (§5). |
| `NEXT_PUBLIC_APP_URL` | yes | — | Already set. **It must not be localhost:** delivery and Resend refuse to send a ticket link that points at localhost. It must also match the domain baked into the booking template's URL button. |

A type with no `OMNLY_WID_*` set fails each of its rows with `No Omnly template id configured for …`.
It never sends with the wrong template.

`.env.example` lists all of these with comments.

---

## 3. Templates and their variables

There is one message per ticket. A four-ticket booking sends four confirmations, each with its own
ticket button.

Every value goes through the same cleaner:

- Meta's template rules are applied: no newlines or tabs, at most four consecutive spaces, and a
  length cap.
- A blank value is replaced with a fallback such as "there" or "your event".
- Dates are `DD/MM/YYYY`, times `hh:mm AM IST`, and amounts `₹1,25,000.00` with Indian grouping (or
  `Free`). All are rendered in the event's own time zone.

### `ef_booking_confirmed` (`TICKET_ISSUED`)

```
Hi {{1}}, your booking for {{2}} is confirmed.
Date: {{3}}   Time: {{4}}   Venue: {{5}}
Tickets: {{6}}   Booking ID: {{7}}   Amount paid: {{8}}
[Button, URL, dynamic]  https://www.eventsforge.app/t/{{1}}
```

| Var | Value | Example |
|---|---|---|
| {{1}} | Buyer name | Asha Reddy |
| {{2}} | Event title | Necklace Road 10K |
| {{3}} | Start date | 19/12/2026 |
| {{4}} | Start time | 06:00 AM IST |
| {{5}} | Venue name, city — or `Online` | Necklace Road, Hyderabad |
| {{6}} | Tier (code), with "n of N" on multi-ticket bookings | Timed 10K (EF-W25GAQ-01), 1 of 2 |
| {{7}} | Booking reference | EF-W25GAQ |
| {{8}} | Order total | ₹2,998.00 · Free |
| button | `button_param_value` = this ticket's token | the `/t/<token>` wallet page |

### `ef_event_reminder` (`EVENT_REMINDER_24H`, and `_2H` if enabled)

| Var | Value |
|---|---|
| {{1}} | Buyer name |
| {{2}} | Event title |
| {{3}} | Start date |
| {{4}} | Start time |
| {{5}} | Venue |
| {{6}} | Booking reference |

### `ef_event_updated` (`EVENT_UPDATED`)

| Var | Value |
|---|---|
| {{1}} | Buyer name |
| {{2}} | Event title |
| {{3}} | Booking reference |
| {{4}} | What changed: "The organiser has changed the date and time." / "…the venue." / "…the date, time and venue." |
| {{5}} | New date and time, e.g. `19/12/2026, 06:00 AM IST` |
| {{6}} | Venue |

### `ef_event_cancelled` (`EVENT_CANCELLED`)

| Var | Value |
|---|---|
| {{1}} | Buyer name |
| {{2}} | Event title |
| {{3}} | Start date |
| {{4}} | Booking reference |
| {{5}} | Paid booking: "The organiser will process your refund as per their policy." Free booking: "No payment was taken for this booking." |

### `ef_organiser_new_booking` (`ORGANIZER_NEW_ORDER`)

| Var | Value |
|---|---|
| {{1}} | Event title |
| {{2}} | Tickets on this booking |
| {{3}} | Order total |
| {{4}} | Booking reference |
| {{5}} | Paid bookings for the event so far, counted when this one was queued |

The exact template bodies are in comments in `src/lib/notification-templates.ts`. **Submit those
texts to Meta exactly as written**: if a template is approved with variables in a different order,
every message goes out with its fields in the wrong places.

---

## 4. Runbook

Commands that read env use `--env-file=.env.local`. **`.env.local` points at production.** That is
right for the balance check and nothing else. Never run the test suites against it.

### A message failed

1. **Find the failure.**
   - `/dashboard/notifications` → Status: **Failed**. The Reason column holds Omnly's words, with
     the authkey redacted.
   - Across every organisation:
     ```bash
     curl -H "Authorization: Bearer $ADMIN_SECRET" \
       'https://www.eventsforge.app/api/admin/notifications?state=FAILED'
     ```
2. **Read the reason.**

   | Reason starts with | Cause | Fix |
   |---|---|---|
   | `No Omnly template id configured` | That type's `OMNLY_WID_*` is unset | Set it and redeploy, then Resend |
   | `NOT_CONFIGURED` | `OMNLY_AUTHKEY` is missing or malformed | Fix the env |
   | `REJECTED … HTTP 401/403` | Wrong key, or the wrong `OMNLY_AUTH_MODE` | See "Rotating the authkey" |
   | `REJECTED … HTTP 400` / `PROVIDER_ERROR` | Omnly refused this message: template not approved, not a WhatsApp number, balance … | Read the text; check the balance |
   | `TIMEOUT` | Omnly did not answer within 10 s; the message **may** have gone | Ask the buyer before resending |
   | `Interrupted mid-send` | The function died mid-request; the outcome is unknown | As above |
   | `SERVER_ERROR` / `NETWORK` after 5 attempts | Omnly was down for hours | Resend once it is back |

3. **Resend.** On the booking's page, press **Resend ticket on WhatsApp**:
   - It reaches the buyer only for tickets they still hold.
   - It works only if they ticked the box and have not replied STOP.
   - It is allowed once per booking every 10 minutes.

   Email resend is a separate button and is unaffected.

### Sending what is due without waiting for 05:30 IST

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" \
  https://www.eventsforge.app/api/cron/dispatch-notifications
```

The response holds counts only. Every booking and every event edit also dispatches whatever is
due, so on a busy day the queue drains without this.

### Checking the balance

```bash
npx tsx --conditions=react-server --env-file=.env.local scripts/omnly-balance.ts
```

It is read-only. Omnly's balance endpoint takes the authkey **in the URL**, so this exists only as
a terminal script and is never called from the app. The script never prints that URL.

### Testing one template against a real phone

```bash
WHATSAPP_NOTIFICATIONS_ENABLED=true npx tsx --conditions=react-server --env-file=.env.local \
  scripts/omnly-send-test.ts --to +91XXXXXXXXXX --type booking_confirmed --button <token> --i-confirm
```

**This sends one real, billed message.** The script refuses without `--i-confirm`, without the
flag set for that run, or without that type's wid. The types are `booking_confirmed`,
`event_reminder`, `event_updated`, `event_cancelled` and `organiser_new_booking`.

### Seeing what Omnly actually sends to the webhooks

```bash
DATABASE_URL=<the database to read> npx tsx scripts/omnly-webhook-samples.ts --source status --limit 10
```

Numbers are masked unless you pass `--full`. Use this after go-live to confirm the receipt and reply
field names, which Omnly does not document.

### Rotating the authkey

1. **Generate a new key** in the Omnly panel.
2. **Set `OMNLY_AUTHKEY`** in Vercel (Production) and redeploy. Vercel applies env changes only on
   a new deployment.
3. **Check the new key works:** run the balance check with the new key in `.env.local`.
4. **Resend anything that failed in between.** A send during the switch is refused with `401` and
   lands as `FAILED` (a 4xx is never retried): `/dashboard/notifications?state=FAILED` lists them.

Do it at a quiet hour. If you suspect the old key leaked, revoke it in the panel first and accept
the failures.

### Rotating the webhook token

1. **Set the new `OMNLY_WEBHOOK_TOKEN`** and redeploy.
2. **Paste both URLs back into Omnly** with the new token:
   - `https://www.eventsforge.app/api/webhooks/omnly/status?token=<new>`
   - `https://www.eventsforge.app/api/webhooks/omnly/inbound?token=<new>`

Receipts that arrive in between get a 401. They are cosmetic: the row simply stays `SENT`.

Use **`www`**, never the apex. The apex 308s to `www`, and a webhook sender that does not follow
redirects would never arrive.

### Turning sending on and off

- **On:** set `WHATSAPP_NOTIFICATIONS_ENABLED=true`, and normally `WHATSAPP_INBOUND_ENABLED=true`
  too, then redeploy. Only bookings made **from then on** get messages:
  - Rows written while the flag was off are already `SKIPPED_DISABLED`, and they are not revived.
  - Existing bookings have no per-booking consent anyway.
- **Off:** set it to `false` and redeploy. From the next dispatch on:
  - Every **due** row is recorded as `SKIPPED_DISABLED`, so nothing goes out in a burst when it is
    switched back on.
  - Reminders due later stay `QUEUED`. They are skipped when they come due if the flag is still off,
    and sent if it is back on.
- **Emergency stop:** turning it off is enough. Nothing sends while it reads off, whatever is in the
  queue.

### Trying the whole flow locally, against the mock

```bash
# terminal 1 — the mock, on loopback only
npx tsx scripts/omnly-mock-server.ts --port 3199 --authkey local-mock-key \
  --webhook "http://localhost:3000/api/webhooks/omnly/status?token=local-webhook-token-0123456789abcdef"

# terminal 2 — the app, pointed at it and at a local database
WHATSAPP_NOTIFICATIONS_ENABLED=true OMNLY_BASE_URL=http://127.0.0.1:3199 OMNLY_AUTHKEY=local-mock-key \
OMNLY_WEBHOOK_TOKEN=local-webhook-token-0123456789abcdef \
OMNLY_WID_BOOKING_CONFIRMED=101 OMNLY_WID_EVENT_REMINDER=102 OMNLY_WID_EVENT_UPDATED=103 \
OMNLY_WID_EVENT_CANCELLED=104 OMNLY_WID_ORGANISER_NEW_BOOKING=105 \
NEXT_PUBLIC_APP_URL=https://local.eventsforge.invalid \
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55987/<local db> npm run dev
```

`--fail-mobile <10 digits>` makes the mock refuse one number. Ctrl-C prints what it received.

The automated version of the same run is `tests/e2e/whatsapp-omnly-flow.spec.ts`; its header has
the command.

---

## 5. Known limitations

- **Reminders run on a daily cron.** Vercel Hobby allows one run a day, at 05:30 IST.
  - A reminder goes out at the first dispatch **at or after** its time, and no dispatch happens
    between ticks unless something triggers one (a booking, an edit, Resend or the manual curl).
  - So a "24 h" reminder for a 09:00 event usually arrives at 05:30 the same morning. One for an
    event already under way is cancelled, never sent.
  - This is why `2` is not a default offset.
  - Restoring Pro with an hourly tick is the real fix; nothing in the code would need to change.
- **Omnly's response schema is undocumented.** The client accepts `status: success` with a Log ID
  under any of a few spellings, and treats anything else as a failure. The first real send will
  confirm it; `omnly-webhook-samples.ts` shows what came back.
- **Raw or base64 auth is undocumented.** It defaults to `raw`. If the first real send answers 401,
  set `OMNLY_AUTH_MODE=base64`.
- **Receipt and reply field names are inferred** from the documented `Mobile` / `Status` /
  `Log ID` / `Time`. Every raw body is kept in `NotificationEvent`, so nothing is lost if they
  differ.
- **No way back after an organiser's STOP.** If the alert number replies STOP, alerts pause and
  Settings says so, but there is no "resume" control. Saving a different number works; reusing the
  same number needs a database edit.
- **"Reply STOP" works only with inbound on.** It needs `WHATSAPP_INBOUND_ENABLED=true` **and** the
  inbound URL registered in Omnly. Without both, a STOP is never seen.
- **The checkout tick box shows even while the flag is off.** A buyer can tick it and receive
  nothing; the row records `SKIPPED_DISABLED`. See the go-live checklist.
- **There is no per-event switch.** `WHATSAPP_NOTIFICATIONS_ENABLED` is site-wide.
- **Text templates only.** There is no ticket PDF (PDF rendering was never built), so the ticket
  arrives as a button to the wallet page, not as an attachment. The client supports `media` for
  later.
- **Marketing consent can be lost on a phone collision.** `recordMarketingConsent()` (an existing
  function, not part of this work) upserts by email and sets the phone. If another row already
  holds that phone (one created by a STOP, or a second email on the same number), the write hits
  the unique index. Marketing consent is then dropped silently; checkout itself is unaffected.
- **Fonts in local screenshots.** Google Fonts cannot be downloaded on the development machine, so
  the screenshots in `docs/screenshots/whatsapp-phase{5,6}/` use fallback fonts. Production is
  unaffected.

---

## 6. Go-live checklist

Each step is done by hand, in this order. **Nothing here has been deployed or applied.**

1. **Templates approved in Omnly.**
   - Submit the five texts from `src/lib/notification-templates.ts`, with variables in the order of
     §3.
   - Give `ef_booking_confirmed` a dynamic URL button `https://www.eventsforge.app/t/{{1}}`.
   - Wait for approval, then copy each template's wid.
2. **Env set on hosting** (Vercel, Production):
   - `OMNLY_AUTHKEY`, `OMNLY_WEBHOOK_TOKEN` (new, 32+ characters) and the five `OMNLY_WID_*`.
   - Leave `WHATSAPP_NOTIFICATIONS_ENABLED=false` and `WHATSAPP_INBOUND_ENABLED=false` for now.
3. **Migrations applied**, against production, in order:
   ```bash
   npx prisma migrate deploy   # applies 20261207090000_whatsapp_omnly_outbox, 20261207100000_order_whatsapp_consent
   node --env-file=.env.local scripts/verify-constraints.mjs
   ```
   Then merge and deploy the branch. **The migrations must land before the code**, because the new
   code reads the new columns.
4. **Webhooks configured in Omnly** (channel WhatsApp, JSON):
   - Status: `https://www.eventsforge.app/api/webhooks/omnly/status?token=<OMNLY_WEBHOOK_TOKEN>`
   - Inbound: `https://www.eventsforge.app/api/webhooks/omnly/inbound?token=<OMNLY_WEBHOOK_TOKEN>`
5. **Balance and one template, before the flag.**
   - Run `scripts/omnly-balance.ts`.
   - Run `scripts/omnly-send-test.ts --type booking_confirmed` to your own number.
   - The test shows whether the auth mode, the wid and the variable order are right. A 401 means
     setting `OMNLY_AUTH_MODE=base64`.
6. **Flag turned on, scoped as tightly as the code allows.**
   - The flag is site-wide and there is no per-event switch. What it reaches is narrow anyway:
     - No booking made before the migration has consent, and no organisation has an alert number
       until an OWNER saves one.
     - So turning it on reaches only **new** bookings whose buyer ticks the box, on any event, plus
       your own organisation's alerts once you set your number.
   - Pick a quiet hour, set your own number as the alert number in Settings, set both flags to
     `true` and redeploy.
7. **One test booking to your own number.**
   - Book a ticket on your test event with the box ticked.
   - Confirm on the phone that the confirmation arrives, the button opens the ticket, and the
     organiser alert arrives.
   - On `/dashboard/orders/[id]`, the badge should go Sent → Delivered → Read as you open it.
   - Run `scripts/omnly-webhook-samples.ts` to check the receipt fields.
   - Reply STOP from your phone, then press **Resend ticket on WhatsApp** on that booking. It
     should refuse with *"The buyer did not ask for WhatsApp on this booking, or has replied STOP."*
     (The order page does not yet show a buyer's STOP on its own.)
   - If anything is wrong, set `WHATSAPP_NOTIFICATIONS_ENABLED=false` and redeploy.
