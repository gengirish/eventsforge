---
name: otp-whatsapp-tenant-integration
description: >-
  Wires EventsForge into the hosted IntelliForge OTP API and WhatsApp hub as
  tenant `events` — provisioning the tenant key, the whatsapp-hub.ts client,
  opt-in, approved templates, and optionally WhatsApp OTP login with a Clerk
  session mint. Use when implementing src/lib/whatsapp-hub.ts, filling the
  deliverWhatsApp() seam in notifications.ts, adding phone login, or debugging
  tenant_mismatch, Meta error 100, template errors, undelivered messages, or
  bare 500s from an OTP route.
---

# OTP / WhatsApp Tenant Integration (EventsForge)

EventsForge holds **no Meta secrets**. It is tenant `events` of two Fly services owned by
the `intelliforge-otp` monorepo, reached server-side with a bearer key:

| Service | Host | Purpose |
|---|---|---|
| `intelliforge-otp-api` | `intelliforge-otp-api.fly.dev` | `POST /v1/otp/request`, `POST /v1/otp/verify` |
| `intelliforge-whatsapp-hub` | `intelliforge-whatsapp-hub.fly.dev` | opt-in, template/text sends, inbound forwarding |

Delivery goes out from **one shared WhatsApp business number** (the hub's WABA);
`tenant_id` exists for auth, attribution and rate limits.

Full upstream source of truth (other repo, read it for the OTP-login track and the
diagnosis ladder):
`c:\Users\gengi\Documents\intelliforge-otp\.agents\skills\otp-whatsapp-tenant-integration\SKILL.md`

## Email is the ticket channel. WhatsApp is secondary.

**This is a product rule, not a preference — do not invert it.**

- The ticket itself (PDF, links) goes by **email via AgentMail**. That path is built and
  working. WhatsApp cannot carry the PDF and, outside Meta's 24h customer-initiated
  window, cannot carry free-form text either — it can only carry an approved template with
  a short body and a link. It is a **notice**, never the ticket.
- `src/lib/ticket-delivery.ts` currently hardcodes `whatsappOptIn: false` with a comment
  saying WhatsApp stays off until the hub is wired and there is an opt-in column on
  `Order`. Both of those are still true. **Leave it false** until both exist.
- ⚠️ **The trap when you do enable it.** `notify()` returns
  `delivered: outcomes.some((o) => o.ok)`, and `deliverOrder()` treats `!result.delivered`
  as the failure signal. So a run where **email fails and WhatsApp succeeds** marks the
  order delivered and sets `deliveredAt` — the buyer gets a WhatsApp notice and never gets
  their ticket, and nobody looks again. If you add WhatsApp to `TICKET_ISSUED`, the
  success test for that type must be **"the email channel succeeded"**, not
  "some channel succeeded".

## Step 1 — provision tenant `events`

Run this **from the `intelliforge-otp` repo**, not here. Keys are DB-backed rows in
`tenant_api_keys` (stored SHA-256 hashed), resolved DB-first with the legacy
`OTP_API_KEYS` / `WHATSAPP_API_KEYS` env strings as fallback — so this needs **no secret
editing and no redeploy of the Fly apps**:

```bash
cd c:/Users/gengi/Documents/intelliforge-otp
node --env-file=.env.scripts scripts/onboard-tenant.mjs events
# add --otp-only if EventsForge will do login but not direct hub sends
```

It generates an `if_live_` key (or pass `--key=`), upserts it into each service DB, and
prints the env block. **The plaintext key is printed once** — capture it.

⚠️ Onboard into the DB the running app actually reads. otp-api and the hub use
**separate** databases; `.env.scripts` in that repo holds both (`OTP_DATABASE_URL`,
`HUB_DATABASE_URL`). A key that only exists in a stale DB `401`s live.

## Step 2 — set the env in Vercel, then redeploy

```
WHATSAPP_HUB_URL=https://intelliforge-whatsapp-hub.fly.dev
WHATSAPP_HUB_API_KEY=if_live_…
WHATSAPP_TENANT_ID=events
# OTP-login track only (same key):
OTP_SERVICE_URL=https://intelliforge-otp-api.fly.dev
OTP_API_KEY=if_live_…
OTP_TENANT_ID=events
```

**Documenting these in `.env.example` does nothing for the deployed app.** Set them per
environment in Vercel and redeploy — this is the single most common cause of production
500s.

## Step 3 — `src/lib/whatsapp-hub.ts`

Lift `c:\Users\gengi\Documents\intelliforge-bootcamp\src\lib\whatsapp-hub.ts` (92 lines,
plain `fetch`, zero deps) and change the tenant default to `"events"`. Do **not** try to
`npm i @intelliforge/whatsapp-client` — it is a pnpm workspace package whose `main` points
at raw `.ts` and does not resolve from outside that monorepo.

Never throw at import time; the app must boot with the integration unset:

```ts
function getHubConfig() {
  const baseUrl = process.env.WHATSAPP_HUB_URL?.replace(/\/$/, "");
  const apiKey = process.env.WHATSAPP_HUB_API_KEY;
  const tenantId = process.env.WHATSAPP_TENANT_ID ?? "events";
  if (!baseUrl || !apiKey) return null;      // null, not throw
  return { baseUrl, apiKey, tenantId };
}
export function isWhatsAppHubConfigured(): boolean {
  return getHubConfig() !== null;
}
```

Requests carry both headers — `Authorization: Bearer if_live_…` and `X-Tenant-Id: events`.

Then replace the body of `deliverWhatsApp()` in `src/lib/notifications.ts`, keeping the
`createLog` → send → `finishLog` ordering exactly as it is and keeping it non-throwing.

## Step 4 — opt-in is not optional, and nothing creates it for you

Opt-in is keyed **per `(tenant_id, phone_e164)`** in the hub's `whatsapp_contacts` table
and is enforced on every send. **Nothing auto-creates it** — not an inbound message, not a
first send. Tenant `events` starts with **zero** opted-in contacts, so every send fails
until you call `POST /v1/contacts/opt-in`.

Call it at the moment the buyer ticks the consent box in checkout — that is also when the
`Order` opt-in column referenced in `ticket-delivery.ts` should be written. The existing
`NotifyRecipient.whatsappOptIn` flag is the local mirror of that state; the hub keeps its
own and disagreement between them shows up as a send failure, not a validation error.

(This does **not** apply to the OTP-login track — the OTP worker opts the recipient in
automatically before each send and sends under its own hub tenant.)

## Step 5 — approved templates

Outside Meta's 24h customer-initiated window only **approved templates** send, so
`message.short` cannot simply go to `/v1/messages/text`. You need one approved template
per notification type you intend to send (ticket-issued notice, refund-issued). Create and
poll them from the `intelliforge-otp` repo:

```bash
pnpm --filter @intelliforge/whatsapp-service template list
pnpm --filter @intelliforge/whatsapp-service template status <name>
```

Record status in that repo's `docs/status-tracker/waba-api.md` — per its cursor rule, do
not create new markdown files for WABA tracking.

## Optional — WhatsApp OTP login

EventsForge has no consumer for this today, and there is a design constraint to respect
first: attendees deliberately have **no auth** (unguessable, revocable ticket tokens) and
the door scanner deliberately uses an **offline PIN**. OTP login fits **organizer sign-in**
as an alternative to Clerk's hosted UI, and does not belong on `/t/[token]` or `/scan`
without revisiting `BLUEPRINT.md` §2.

If you build it, port these four files from bootcamp rather than writing fresh —
`src/lib/otp.ts`, `src/lib/otp-clerk.ts`, and the `request`/`verify` routes under
`src/app/api/auth/otp/` — changing the tenant default to `events`.

**The Clerk phone trap:** do not key the Clerk user by phone number. On the IntelliForge
instance that fails twice, and the second is not a dashboard toggle:

```
phone_number is not a valid parameter for this request.              ← attribute disabled
Phone numbers from this country (India) are currently not supported. ← country block
```

Key off a derived email on a domain you own (`<digits>@phone.intelliforge.tech`), keep the
real number in `publicMetadata`, and pass `skipPasswordRequirement: true`. Mint a sign-in
token the client redeems with `signIn.create({ strategy: "ticket", ticket })`. Derived
addresses cannot receive mail — **never point notifications at the Clerk identity.**

## Route error contract

Applies to any route fronting these services. In order:

1. **Validate the caller's input first**, before touching server config — a bad request is
   a 400 whether or not keys are set.
2. **Missing config → 503** with a structured, parseable body.
3. **Upstream failure → 502**, wrapped in try/catch.
4. **Always `req.json().catch(() => null)`** — a malformed body is a 400, never a 500.

The failure this prevents: a missing key threw inside the client, escaped an unguarded
route, and Next returned **500 with an empty body**. The UI did `await res.json()` on that
body, which threw, landing in its network-error branch — so a server misconfiguration was
reported to users as *"Network error. Check your connection."*

Inbound webhooks reject tenant mismatches with `403` and swallow malformed forwards with a
`200` — never 500 back at the hub, or it retries forever.

## Gotchas

| Symptom | Cause → fix |
|---|---|
| bodyless `500` from a route | Key unset in Vercel → the client throws. Set it + redeploy, and harden the route per the error contract. |
| `tenant_mismatch` (403) | `WHATSAPP_TENANT_ID` / `X-Tenant-Id` ≠ the tenant the key maps to. Confirm with `GET <hub>/v1/messages`, which returns `{"tenantId":…}`. A *blank* header falls back to the key's tenant; a *wrong* one is a hard 403. |
| hub rejects a send for a valid number | No opt-in row for `(events, phone)` — see step 4. |
| Meta error `100` on a template | Hub `WHATSAPP_PHONE_NUMBER_ID` holds the display number instead of the numeric Phone Number ID, **or** an authentication template was sent body-only (it needs the code echoed into the button). |
| template not found / language error | Template must be **APPROVED**, correct category, language matching what the code sends (`en`). |
| OTP `request` returns 200 but no code arrives | Delivery is async in the worker — `fly logs --app intelliforge-otp-worker`, look for `delivery_sent` vs `delivery_failed`. |

**Constraints:** E.164 only, `+91` by default; the recipient must have WhatsApp (no SMS
fallback); OTP rate limits are a 30s cooldown and 5/hour, so handle `429` with
`retryInSeconds` rather than retrying blindly.

⚠️ The hub's `WHATSAPP_ACCESS_TOKEN` is a system-user token **expiring 2026-09-13**. Every
WhatsApp path across all IntelliForge products stops that day unless it is rotated.

## Testing

**Never test the happy path.** A valid phone sends a real WhatsApp message on the shared
business number and burns rate limit. Cover validation and rejection only, gate on
dependency presence rather than faking green, and assert that a rejected OTP verification
never returns a session token.
