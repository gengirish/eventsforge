# Product Feature Guide

**EventsForge** — ticketing and registrations for events in India.

> **Live**: [www.eventsforge.app](https://www.eventsforge.app) · **In-app help**: [/help](https://www.eventsforge.app/help)

This is the guided walkthrough: every feature that exists, in the order you meet it, with the
route it lives on. It describes the product as **built**, not as planned — §22 lists what is
deliberately absent so you can stop looking.

Where a topic has an in-app help article, it is linked. Those answer *"how do I do this one
thing"*; this document answers *"what is there"*.

---

## Table of Contents

1. [Getting Started](#1-getting-started)
2. [Dashboard](#2-dashboard)
3. [Events](#3-events)
4. [Ticket Types & Capacity](#4-ticket-types--capacity)
5. [Registration Forms](#5-registration-forms)
6. [Promo Codes](#6-promo-codes)
7. [The Event Page](#7-the-event-page)
8. [Checkout](#8-checkout)
9. [Payment — Razorpay](#9-payment--razorpay)
10. [Payment — Direct UPI](#10-payment--direct-upi)
11. [Tickets & Delivery](#11-tickets--delivery)
12. [The Ticket Page](#12-the-ticket-page)
13. [WhatsApp Forwarding](#13-whatsapp-forwarding)
14. [Ticket Transfer](#14-ticket-transfer)
15. [The Door Scanner](#15-the-door-scanner)
16. [Meal Coupons](#16-meal-coupons)
17. [Refunds](#17-refunds)
18. [Orders, Leads & Exports](#18-orders-leads--exports)
19. [Branding](#19-branding)
20. [Organization Settings](#20-organization-settings)
21. [Notifications](#21-notifications)
22. [Not Built](#22-not-built)

---

## 1. Getting Started

**Route**: `/sign-in`, `/dashboard`

Organizers have accounts. **Attendees never do** — a ticket is a link, and that is deliberate
(see §12).

### Sign In

Authentication is Clerk. The provider is mounted only around `/dashboard`, `/sign-in` and
`/sign-up`, so public pages ship none of it.

### Create Your Organization

First sign-in lands on a bootstrap form. Enter a name; the slug is derived from it and becomes
your public address at `/o/<slug>`.

Everything you create afterwards belongs to that organization. There is no way to see another
organization's rows — every query is scoped by `orgId` taken from your session, never from the
request. → [Help: create your organization](https://www.eventsforge.app/help/organizers/create-your-organization)

### Roles

| Role | Can do |
|---|---|
| **OWNER** | Everything, including refunds, fees and payout details |
| **MANAGER** | Events, tiers, orders, resends, transfers |
| **SCANNER** | Check-in only |

Roles are ranked, so OWNER satisfies any check a MANAGER passes.

---

## 2. Dashboard

**Route**: `/dashboard`

Your events, newest first, with their status and sales. Everything else hangs off here:
`/dashboard/events/new`, `/dashboard/orders`, `/dashboard/settings`, `/dashboard/billing`.

---

## 3. Events

**Route**: `/dashboard/events/new`, `/dashboard/events/[id]`

### Create an Event

- **Title** — becomes the public page heading and the slug
- **Summary** and **Description** — description accepts multi-line text
- **Category** and **City** — used by discovery and the event card
- **Starts / Ends** — entered in the event's own timezone, stored UTC
- **Timezone** — a real column; every screen renders in the *event's* zone, never the viewer's
- **Venue** and **Venue address** — or mark it **Online**
- **Google Maps pin** — paste a Maps link or `17.385, 78.486`
- **Banner** — upload, or paste a URL
- **Payment mode** — IntelliForge Razorpay, your own Razorpay account, or direct UPI (§9, §10)

### The Google Maps Pin

A typed venue name is a *search string*: Google resolves "Artillery Centre" to whatever it
decides that means, which need not be the gate your attendees should walk to. A pin is exact,
and directions prefer it whenever it is set.

Paste the link from the browser address bar. **A phone's Share button gives a
`maps.app.goo.gl` short link, which carries no coordinates at all** — open it once, then copy
the full address. The form tells you if you paste one, and echoes back the numbers it read so
you can check them before saving.

### Publish

Publishing makes `/e/<slug>` live. An event with no ticket types cannot be published, and one
selling on the direct-UPI rail cannot be published until the organization has a collection UPI
id (§20). → [Help: create and publish an event](https://www.eventsforge.app/help/organizers/create-and-publish-an-event)

A **DRAFT** or **CANCELLED** slug returns 404 — indistinguishable from a slug that was never
used, so an unannounced event cannot be found by guessing.

---

## 4. Ticket Types & Capacity

**Route**: `/dashboard/events/[id]`

Per tier:

- **Name** and **Description** — the description renders on the public tier card
- **Price** — in rupees; ₹0 makes it free and skips payment entirely
- **Quantity** — total capacity
- **Min / Max per order**
- **Sales start / end** — optional window
- **Hidden** — keeps a tier off the public page
- **Includes a meal** — mints a meal coupon per ticket (§16)

Capacity cannot be reduced below what is already sold or held; the refusal quotes the real
numbers. Tiers are **archived, never deleted**, because deleting one would orphan tickets
already issued. → [Help: ticket types and capacity](https://www.eventsforge.app/help/organizers/ticket-types-and-capacity)

---

## 5. Registration Forms

**Route**: `/dashboard/events/[id]`

Ask attendees anything beyond name and email. Field types: text, textarea, email, phone, number,
select, multiselect, checkbox, date.

- **Scope** — *per order* (asked once) or *per ticket* (asked for each attendee)
- **Applies to** — all tiers, or named ones
- **Required** — enforced on the server, not only in the browser

Fields are **archived, never deleted**, and the whole field list is **snapshotted onto the order**
at checkout. Exports render from that snapshot, so changing a question tomorrow never rewrites
what somebody answered yesterday.

---

## 6. Promo Codes

**Route**: `/dashboard/events/[id]`

Percentage or flat-amount discounts, optionally capped by number of uses and scoped to one event.
Redeemed when the order is created, not when it is paid.

A code that takes the total to ₹0 skips the payment step entirely rather than sending the buyer
to a gateway for nothing.

---

## 7. The Event Page

**Route**: `/e/<slug>`

The public page and the top of the funnel. Shows the banner, description, when and where, a map
and a keyless **Get directions** link, the organizer's mark, and the buyable tiers with live
availability.

Sold out, not yet on sale, sales closed and event ended each read differently — a buyer should
never have to guess which one applies.

---

## 8. Checkout

**Route**: `/e/<slug>` → **Get tickets**

1. Choose a tier and quantity
2. Enter name, email, optional phone
3. Answer the event's registration questions
4. Optionally tick **tell me about future events** (§21) — unticked by default, and never a
   condition of getting the ticket
5. Confirm

Seats are **held** while you pay, and released automatically if you abandon. The total is
calculated server-side; nothing the browser sends decides a price.

### After Paying

The confirmation shows your **order reference**, a direct **link to your ticket**, and a
**Send my ticket to WhatsApp** button (§13). The email is sent as well — the on-screen link
exists so a slow or spam-filtered email is not your only route to the ticket.
→ [Help: buying a ticket](https://www.eventsforge.app/help/attendees/buying-a-ticket)

---

## 9. Payment — Razorpay

**Route**: set per event; buyer sees the Razorpay modal

UPI, cards, netbanking and wallets through Razorpay. The payment is confirmed by two independent
paths — the webhook and the buyer's own browser — and either may win; you never see the
difference. A dismissed or failed payment issues no ticket and returns the seats.

There are two Razorpay rails, and the difference is whose account the money lands in:

- **IntelliForge Razorpay** — buyers pay into IntelliForge's merchant account, and you are paid out
  afterwards in a settlement recorded on `/dashboard/billing`. **The only rail with a platform
  fee.** The rate is set by the platform (some organizations have their own); the Billing page
  shows yours, read-only. Paused for new events 04/12/2026, available again from 06/12/2026.
- **Your Razorpay account** — you connect your own Razorpay account and buyers pay straight into
  it. No platform fee. Built, but not yet available: IntelliForge's Razorpay partner app is not
  set up, so it shows as "not available yet".
→ [Help: getting paid through Razorpay](https://www.eventsforge.app/help/organizers/getting-paid-through-razorpay)

---

## 10. Payment — Direct UPI

**Route**: `/dashboard/orders/[id]` to verify

Money goes **buyer → organizer directly**. It never touches an IntelliForge account, and there is
no webhook, no signature and no API to ask — so a **human approves every payment**.

1. Buyer sees your UPI id and a QR, and pays from their own app
2. Buyer types the **12-digit UTR** their app gave them
3. The order reads **recorded, not confirmed** — no ticket yet
4. You check your bank app and **Verify** from the order page
5. The ticket mints and the email goes out

**Typing a UTR never produces a ticket on its own.** That is the whole safety property of this
rail. → [Help: verifying a UPI payment](https://www.eventsforge.app/help/organizers/verifying-a-upi-payment) ·
[Help: paying by UPI](https://www.eventsforge.app/help/attendees/paying-by-upi-and-what-the-utr-is)

A UTR can settle only one order. If you reject a claim, the reference is freed so the buyer can
submit a corrected one.

Holds run longer on this rail than on the gateway — there are two humans in the loop — and are
bounded by when the event *ends*.

---

## 11. Tickets & Delivery

One email per **current holder**, not per ticket and not per order: a family of four buying
together gets one message with four links.

Each email carries the ticket link and the **QR baked as an image**, with the event, date and
`attendee · tier · code` captioned into the pixels — so a screenshot that has left its page still
identifies itself.

### Resend

**Route**: `/dashboard/orders/[id]`, and a per-row button on `/dashboard/orders`

Sends again to every current holder and reports the addresses it actually reached.
→ [Help: sending and resending tickets](https://www.eventsforge.app/help/organizers/sending-and-resending-tickets)

---

## 12. The Ticket Page

**Route**: `/t/<token>`

The attendee's ticket, and for them *the whole product*. The token in the URL is the only
credential — there is no account and no password. Anyone holding the link holds the ticket, so
it is unguessable, and it changes if the ticket is handed on.

Shows the QR, the event details, a map and directions, the ticket code for manual entry, and
whether it has been checked in. It works offline once opened.
→ [Help: where your ticket is](https://www.eventsforge.app/help/attendees/where-your-ticket-is)

### The payment receipt

**Route**: `/receipt/<token>`

An itemised, printable receipt for a paid order: tickets, discount, booking fee, GST, total, payment
reference, and anything refunded since. The link is in the buyer's ticket email and has its own
token, so whoever a ticket is handed on to never sees what the buyer paid. It is a payment receipt,
**not a GST tax invoice**.
→ [Help: buying a ticket](https://www.eventsforge.app/help/attendees/buying-a-ticket)

---

## 13. WhatsApp Forwarding

**Route**: `/t/<token>`, the checkout confirmation, and `/dashboard/orders/[id]`

**Send to my WhatsApp** opens *your own* WhatsApp with the message already written — the event,
the date, the venue, the attendee and the link. You pick the chat and press send.

Nothing is sent by us, which is why it needs no configuration and works today. Picking yourself
puts the ticket in your own chat list, which is far easier to find at a gate than an email.

Organizers get the same thing per order, so you can forward a buyer their ticket from your phone.

> **Not the same as automated WhatsApp.** Messages sent *by the platform* need a hub key and an
> approved Meta template, and are not configured — see §22.

---

## 14. Ticket Transfer

**Route**: `/t/<token>`, or `/dashboard/orders/[id]`

A holder who cannot attend passes their admission on.

1. Enter the new person's email — **nothing changes yet**
2. They get a claim link and answer the per-ticket questions themselves
3. On claim, the ticket becomes theirs and the old link stops working

Until they claim, the original holder's ticket keeps working and they can still walk in. The QR
survives the hand-over, so a scanner that downloaded its list beforehand still recognises the
ticket. → [Help: transferring a ticket](https://www.eventsforge.app/help/organizers/transferring-a-ticket) ·
[Help: passing your ticket on](https://www.eventsforge.app/help/attendees/passing-your-ticket-on)

**A ticket can be handed on once.** A → B is allowed; B → C is refused. A withdrawn or expired
offer does not use up that one transfer, so a mistyped address is recoverable.

Offers expire after 7 days, or when the event ends, whichever is sooner.

---

## 15. The Door Scanner

**Route**: `/scan/<eventId>` — the address is on the **Door PIN** card at `/dashboard/events/[id]`

A phone-based scanner for venue staff. **They do not need an account** — the event's door PIN is
the credential.

### Setting Up

1. Set a **door PIN** (4–8 digits) on the event page
2. Copy the **scanner address** from the same card and send it to staff
3. Staff open it, enter the PIN, and download the attendee list

The PIN is stored one-way and can never be shown again — set a new one if it is lost. The
*address* is not a secret and admits nobody on its own.
→ [Help: setting the door PIN](https://www.eventsforge.app/help/organizers/setting-the-door-pin) ·
[Help: install the scanner and sign in](https://www.eventsforge.app/help/door/install-the-scanner-and-sign-in)

### Scanning

Point the camera at a ticket QR. If the camera will not focus, type the ticket code instead.

**It works fully offline.** The list is downloaded up front and verification happens on the
phone, so a basement with no signal is fine. Scans queue and sync when signal returns.
→ [Help: download the list and scan offline](https://www.eventsforge.app/help/door/download-the-list-and-scan-offline)

### Verdicts

Green admits. Every refusal says *which* problem it is — already scanned (with the time and who
scanned it), refunded, wrong event, wrong scanner mode, or a signature that does not check out.
Those are different conversations at a door, so they are never collapsed into one message.
→ [Help: what each verdict means](https://www.eventsforge.app/help/door/what-each-verdict-means)

A ticket can be checked in **once**. The second scan tells you when and by whom.

---

## 16. Meal Coupons

**Route**: tier setting on `/dashboard/events/[id]`; redeemed at `/scan/<eventId>` in **Food** mode

Tick **Includes a meal** on a tier and every ticket sold on it gets a **separate meal coupon QR**,
delivered in the same email as the ticket.

> **This is the meal feature — a separate free "Food Coupon" ticket type is not.** A second tier
> mints an ordinary *entry* ticket: the door admits it and the food counter rejects it. The flag
> is read when the ticket is minted, so set it **before** anyone buys; it does not apply
> retroactively.

At the counter, switch the scanner to **Food** mode. Entry and Food are visually unmistakable,
and scanning the wrong code says *wrong mode* — never *forged*, because an operator pressing the
wrong button must not accuse an attendee.

A coupon redeems once, and a second scan names the time and the operator.
→ [Help: entry vs food mode](https://www.eventsforge.app/help/door/entry-vs-food-mode)

---

## 17. Refunds

**Route**: `/dashboard/orders/[id]` (OWNER)

Full, partial, or money-only (tickets stay valid — for a goodwill adjustment). The platform fee
comes back in full on any refund. A refunded ticket reads **red** at the door immediately.
→ [Help: refunds](https://www.eventsforge.app/help/organizers/refunds)

### Refunding a Direct-UPI Payment

That money never passed through a gateway, so **there is nothing to reverse** — you send it back
yourself. The app refuses a gateway refund and says so; that refusal is the feature.

1. Request the refund and accept the warning
2. Send the buyer the **UPI id link** — they submit where the money should go
3. Pay it from your own app
4. Record the transfer reference against the refund

The buyer's link is **submit-once**: whoever holds it cannot re-point a destination already
given. Correcting one is an organizer action, so it leaves a trace.
→ [Help: refunding a direct UPI payment](https://www.eventsforge.app/help/organizers/refunding-a-direct-upi-payment) ·
[Help: getting a refund](https://www.eventsforge.app/help/attendees/getting-a-refund)

> An offline refund stays at status **FAILED** even after you have paid it. That means "the
> gateway cannot do this", not "the buyer got nothing" — the payout is tracked separately on the
> same row.

---

## 18. Orders, Leads & Exports

**Route**: `/dashboard/orders`, `/dashboard/orders/[id]`

### Overview

Leads, paid, refunded, revenue and conversion, scoped by event. Plus two queues worth watching:
UPI payments awaiting your verification, and **stuck money** — paid orders with no ticket.

**Leads are people who started checkout and never finished.** They already exist as rows; nothing
extra is captured.

### Search & Filter

By reference, buyer name or email; by order status, event, and ticket-email state. Filtering runs
in the database, and the list states its own truncation rather than implying it is complete.
→ [Help: reading the orders list](https://www.eventsforge.app/help/organizers/reading-the-orders-list)

### Export

CSV of leads or of paid orders, including a **marketing consent** column so an export used for
promotion shows who agreed and who did not.

### One Order

Buyer, money breakdown, tickets and their check-in state, delivery state with a resend, transfer
controls, refunds, and UPI verification where it applies.

---

## 19. Branding

**Route**: `/dashboard/settings`

Upload a **logo**, set an **accent colour** (`#rrggbb`), and upload a **banner** per event. These
render on your event pages, your organizer page and your attendees' ticket pages.

The colour is used for accents only and never behind body text, so a pale or dark choice cannot
make the page unreadable. The form warns you if a colour will not meet contrast.
→ [Help: branding and organization settings](https://www.eventsforge.app/help/organizers/branding-and-organization-settings)

> Uploads need Vercel Blob configured. Without it the upload button says so and the paste-a-URL
> field beside it still works.

---

## 20. Organization Settings

**Route**: `/dashboard/settings` (OWNER)

- **Profile** — name, about, website, support email and phone
- **Platform fee** — bps and a flat per-ticket amount, and whether the **buyer or the organizer**
  bears it. Currently **₹0 for the launch promotion**
- **Payout details** — where *we* pay *you*: bank name, last 4, IFSC, or a payout UPI id
- **Collection UPI id** — where *buyers* pay you on the direct rail

> **Payout and collection UPI ids are two different fields on purpose.** Payout is private.
> Collection is printed on a public checkout page for every buyer to see. Do not put a personal
> id in the collection field expecting it to stay private.

Every order snapshots the fee it was charged, so changing a rate never rewrites history.
→ [Help: choosing how buyers pay](https://www.eventsforge.app/help/organizers/choosing-how-buyers-pay) ·
[Help: getting paid to your UPI id](https://www.eventsforge.app/help/organizers/getting-paid-to-your-upi-id)

---

## 21. Notifications

Email is the delivery channel, through AgentMail. Every send is logged with its outcome, so a
failure is visible on the order rather than silent.

**Marketing consent is separate from ticket delivery.** The checkout box is unticked by default,
and opting out of marketing never stops a ticket arriving. The consent date is kept even after
someone opts out — that record is what shows they once agreed.

---

## 22. Not Built

Documented so you stop looking, and so a bug report is not filed against a decision.

| | |
|---|---|
| **City / category browse pages** | The city chips are not links |
| **PDF tickets** | The web ticket page is the ticket |
| **WhatsApp sent *by us*** | Needs a hub key and an approved Meta template; neither is configured. The **forward buttons** in §13 are live and need neither |
| **Attendee accounts** | By design — the link is the account |
| **Attendee-requested refunds** | An organizer issues one; there is no buyer-facing request button |
| **Ticket resale** | Transfer is free and to a named person. No pricing, no escrow |
| **Automated payouts** | Settlement is a human paying an invoice |

Three scheduled jobs (`reconcile-orders`, `event-reminder`, `post-event`) are scheduled but have
no handler. `reconcile-orders` is the one that matters: it is the sweep that would catch a
payment received against an order that can no longer mint. Until it exists, the **stuck money**
row in §18 is how you find those by hand.

---

## Where to go next

- **Testing it** → [BETA-TESTING.md](../BETA-TESTING.md)
- **Why it is built this way** → [BLUEPRINT.md](../BLUEPRINT.md)
- **What must be true before real money at scale** → [PRODUCTION-HARDENING.md](../PRODUCTION-HARDENING.md)
- **Working on the code** → [CLAUDE.md](../CLAUDE.md)
