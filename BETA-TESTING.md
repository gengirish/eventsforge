# EventsForge — Beta Testing Plan

**For the beta testing team.** You do not need to know the codebase. You do need to read §1,
because two of the rules there protect real money.

- **Live site:** https://eventsforge.intelliforge.tech
- **Round:** Beta 1
- **Report bugs to:** gen.girish@gmail.com

---

## 1. Read this first — the rules that matter

**1. Payments are LIVE. Real money moves.** This is not a sandbox. Razorpay is in live mode,
so every purchase charges a real card or UPI account. Only buy tickets on events whose title
begins with `TEST —`, and keep amounts at ₹1. If you accidentally pay for something real,
say so immediately — refunds are now issued from the organizer dashboard
(`/dashboard/orders/<order>`), and the money takes minutes to days to reach you because
Razorpay settles refunds asynchronously. Tell us either way, so it is not missed.

**2. Your ticket link is a bearer credential.** `/t/<token>` needs no login — anyone holding
the URL holds the ticket. Do not paste one into a shared channel, a screenshot with the
address bar visible, or a bug report. Quote the **order reference** (`EF-XXXXXX`) instead;
that is safe to share and is what we search by.

**3. There is no door scanner yet.** The QR codes are real and signed, but the scanning app
does not exist. Do not plan a test that involves checking someone in at a venue — see §6.

**4. Refunds are not self-serve.** If a test purchase needs reversing, it happens manually.
Budget for that; do not test "cancel my order" flows expecting them to work.

**5. Free events cost nothing and exercise almost everything.** Where a scenario does not
specifically need a payment, use a ₹0 tier. The path is identical after checkout — the same
order, the same minting, the same email — so a free test finds the same bugs for ₹0.

---

## 2. What is worth testing, and what is not built

Testing an unbuilt feature produces a bug report we already know about, so here is the honest
boundary.

### Ready — please test hard

| Area | What to exercise |
|---|---|
| Discovery | Landing page, category filter, event cards |
| Event page | `/e/<slug>`, tier selection, quantity, sold-out and sales-window states |
| Checkout | Free and ₹1 paid, registration questions, validation errors |
| Payment | Razorpay UPI / card / netbanking, and **abandoning** the payment |
| Ticket | The emailed link, the QR, refresh behaviour, screenshot-and-reopen |
| Organizer console | Create org, create event, tiers, publish/unpublish, registration fields |
| Settings | Org profile, fee configuration, payout fields |
| Door scanner | `/scan/<eventId>` with the event PIN — camera scan, rescan, **airplane mode**, camera denial → manual code entry |
| Refunds | Full, partial and money-only from `/dashboard/orders/<id>`; a refunded ticket must read red at the door |
| Ticket transfer | Hand a ticket on from `/t/<token>` or the order page; claim it, then check the **old link is dead** and the new QR scans |
| Delivery resend | The Ticket delivery card on an order, and the per-row button on `/dashboard/orders` |
| WhatsApp forward | **Send to my WhatsApp** on `/t/<token>`, and **Forward myself** on the order's Ticket delivery card — does the message arrive with the link intact, and does the link work from the chat? |
| Order search | Search by reference / name / email; filter by status, event and ticket-email state |

### Not built — do not file bugs

- **City / category browse pages.** The city chips on the landing page are intentionally not
  links.
- **PDF tickets.** Only the web ticket page exists.
- **WhatsApp messages sent *by us*.** Nothing is delivered automatically over WhatsApp — that
  needs a hub key and a per-number opt-in, and neither is configured. The **forward buttons are
  live** and do work: they open *your* WhatsApp with the message written, and you press send.
- **Attendee accounts.** By design — attendees never sign up. The link *is* the account.
- **Attendee-requested refunds.** An organizer can issue one; there is no "request a refund"
  button for the buyer.
- **Ticket resale.** Transfer hands a ticket to a named person for free. There is no pricing,
  no escrow, and none is planned.

### Known and already logged

Report these only if the behaviour differs from what is written here.

- Three scheduled jobs (`reconcile-orders`, `event-reminder`, `post-event`) are scheduled but
  have no handler yet; they fail silently and affect nothing you can see.
- Platform fee is **₹0 for the launch month**, so a ₹400 ticket charges exactly ₹400.
- **A refund on an externally-imported order cannot return money.** Those orders were settled
  outside Razorpay, so the app now refuses with an explicit warning rather than voiding the
  ticket and paying nobody. Expect the warning; it is the feature.
- **A transfer claimed after door staff downloaded the manifest shows the previous holder's
  name** until the scanner next has signal. The ticket still scans green. Not a bug — see
  PRODUCTION-HARDENING §1.7.

---

## 3. Test scenarios

Work through these in order. Each says what "correct" looks like, so a deviation is a bug.

### A. Free ticket, happy path
1. Open the site, find a `TEST —` event with a ₹0 tier.
2. Choose 1 ticket → **Get tickets** → fill name and email → **Confirm and pay**.
3. **Expect:** no payment window; a confirmation reading *"You're going."*, your email
   address, and an order reference.
4. **Expect within ~1 minute:** an email with a *View ticket & QR* button.
5. Open the link on a phone. **Expect:** event name, date in IST, your name, ticket code, and
   a QR on a white panel.

### B. Paid ₹1 ticket
Same as A on a ₹1 tier. At step 3 the Razorpay window opens.
- **Expect:** the amount is exactly ₹1.00, and the merchant name is recognisable.
- After paying, the confirmation appears and the email follows.
- **Report:** any wait longer than about 30 seconds between paying and the confirmation.

### C. Abandon a payment
Start a ₹1 purchase, reach the Razorpay window, then **close it without paying**.
- **Expect:** a message that the payment was cancelled and your seats are held briefly.
- **Expect:** no email, no ticket, no charge.
- Re-check the event page: the seat count should return within ~10 minutes.

### D. Registration questions
Use a `TEST —` event that asks extra questions.
- Leave a required question blank → **expect** the browser to refuse to submit.
- Answer everything → **expect** the answers to reach us (we will confirm from our side).
- Buy 2 tickets on an event with a per-attendee question → **expect** to be asked once per
  attendee, not once overall.

### E. Ticket page behaviour
With a ticket open:
- Refresh it. **Expect:** it still works — it is not single-use.
- Screenshot the QR, turn on aeroplane mode, open the screenshot. **Expect:** the QR is still
  readable. This matters because venue wifi is usually bad.
- Try a made-up token, e.g. `/t/aaaaaaaa`. **Expect:** a "could not find that ticket" page,
  not an error.
- Tap **Send to my WhatsApp** and send it to yourself. **Expect:** WhatsApp opens with the event,
  the date, your name and tier, and the ticket link already written — then the link opens the same
  ticket from the chat. Please say which phone and WhatsApp version, since this is a real client
  parsing a real link and no test here can prove it works.
- Open a ticket that has been **refunded or cancelled**. **Expect:** no forward button at all — a
  dead link should not end up in somebody's chat.

### F. Organizer console
1. Sign in at `/dashboard` and create an organization.
2. Create an event, add two tiers (one free, one paid), publish it.
3. Try to publish an event with **no** tiers. **Expect:** a refusal explaining why.
4. Reduce a tier's capacity below what is already sold. **Expect:** a refusal quoting the real
   numbers.
5. Open the public page in a private window. **Expect:** it matches what you entered.

### G. Try to break it
Genuinely useful, and where beta rounds earn their keep.
- Very long event titles, emoji, right-to-left text, HTML like `<script>alert(1)</script>`.
- Buy more tickets than a tier allows per order, or more than remain.
- Two people buying the last ticket at the same time. **Expect:** exactly one succeeds and the
  other is told it is gone.
- Open checkout, wait 15 minutes, then submit. **Expect:** a clear failure, not a silent one.
- Reload during payment; press back mid-checkout; double-click **Confirm and pay**.
  **Expect:** never two charges and never two tickets for one payment.

---

## 4. Devices and browsers

Prioritise **mobile**, because that is how nearly all real traffic arrives — usually a
WhatsApp link opened on a mid-range Android.

| Priority | Environment |
|---|---|
| 1 | Android phone, Chrome |
| 2 | iPhone, Safari |
| 3 | Desktop Chrome or Edge |
| 4 | Desktop Safari or Firefox |

Please also try: a phone in **dark mode** (the site is dark by design), a **slow connection**
(throttle to 3G), and **one very small screen** if you have one.

---

## 5. How to report a bug

Send to **gen.girish@gmail.com** with this shape. The first three lines are the ones that
make a report actionable.

```
WHAT I DID       — the steps, numbered
WHAT I EXPECTED  — one line
WHAT HAPPENED    — one line
ORDER REFERENCE  — EF-XXXXXX, if a purchase was involved
WHEN             — date and time, with your timezone
DEVICE           — e.g. Samsung A54, Chrome, Android 14
SCREENSHOT       — crop out any /t/ link before attaching
```

**Severity, so we triage in the right order:**

- **S1 — money or access is wrong.** Charged twice, charged the wrong amount, paid and got no
  ticket, someone else's data visible, a ticket that will not open.
- **S2 — a task cannot be completed.** Checkout will not submit, an event will not publish.
- **S3 — wrong or confusing.** Bad copy, wrong date, misleading error.
- **S4 — cosmetic.** Layout, spacing, colour.

**Report S1 immediately by phone or message, not email.** Anything touching real money is
worth interrupting for.

---

## 6. What we are specifically unsure about

Beta rounds are most valuable where the team already suspects weakness. Extra attention here:

1. **The gap between paying and the confirmation.** Two independent paths race to confirm a
   payment. It is correct for either to win, but *you* should never see a difference. Tell us
   if it ever feels stuck, or if the page says something different from the email.
2. **The email itself.** Does it land in spam? Is the sender recognisable? Is the button
   obviously tappable on a phone? Does it render sensibly in Gmail, Outlook and Apple Mail?
   This is the only artefact a buyer keeps, and it has had the least real-world exposure.
3. **Dark-mode legibility in daylight.** The whole product is dark. Take a ticket outdoors in
   the sun and tell us whether the QR still scans and the text is still readable — this was a
   known trade-off when the brand was adopted, and we want it tested rather than assumed.
4. **Timezone display.** Everything should read in IST regardless of your device's timezone.
   If you can, set your phone to another timezone and check an event page and a ticket.
5. **The date an organizer types versus the date an attendee sees.** We have already had one
   event where these disagreed. Create an event, then check the public page, the email and the
   ticket all agree.

---

## 7. Timeline and logistics

| | |
|---|---|
| **Round length** | 1 week from kickoff |
| **Daily** | Report as you find; do not batch S1 or S2 |
| **Mid-round check-in** | Day 3, 30 minutes, what is blocked |
| **End of round** | Findings triaged and prioritised |

**Test data is periodically wiped.** Anything with a `TEST —` title, and its orders and
tickets, may be deleted between sessions. If a bug depends on a specific order, include the
reference so it can be found before cleanup.

**A closing note on scope.** This build sells tickets and delivers them. It does not yet scan
them at a door or refund them in-product. Those are the next two pieces of work, and a beta
round that proves the first half solid is exactly what makes it safe to build the second.
