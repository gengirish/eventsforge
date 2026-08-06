---
name: invite
description: Send one event invite at a time from a registration CSV — mints a real ticket, signs its QR, and emails the wallet link. Use when importing Google Form or external registrations into an EventsForge event, one person or in bulk.
argument-hint: "[next|all|<name or email>] [--event <slug>] [--dry]"
---

# Invite

Turns a row of a registration CSV into a real ticket: QR signed, `/t/[token]` live,
scanner manifest updated, email sent. Wraps `scripts/import-registrations.ts`.

**Default behaviour is one person at a time.** `--limit 1` walks forward through the CSV,
skipping anyone already imported, so running it repeatedly never double-issues.

## Run it

```bash
NEXT_PUBLIC_APP_URL="https://eventsforge.intelliforge.tech" \
npx dotenv -e .env.local -- tsx scripts/import-registrations.ts \
  --csv "<file>.csv" --event "<slug|id>" \
  --settled-externally "razorpay-intelliforge" \
  --limit 1 --execute
```

- **Dry run**: drop `--execute`. Always do this first — it prints who is next, who is already
  in, who declined, and every blocker.
- **Everyone remaining**: drop `--limit 1`.
- **Mint without emailing**: add `--no-email`.

Arguments map as: `next` → `--limit 1`; `all` → no limit; `--dry` → omit `--execute`.

## The five things that go wrong

**1. `NEXT_PUBLIC_APP_URL` must be the production origin, on the command line.**
`.env.local` sets it to `http://localhost:3000`. Delivery refuses to email a link nobody can
open, so without the prefix every ticket mints fine and silently lands in
`Order.deliveryError` with no email sent. The script now blocks on this, but only when emails
are enabled. This already happened once — a valid ticket, no email, discovered only by
checking the database.

**2. Never import a paid cohort as free.**
`--settled-externally "<where the money landed>"` routes through
`markOrderPaid({reason:'MANUAL'})`, so the order carries the tier's real price and records
where payment actually happened. Without it, the script refuses a priced tier outright —
that refusal is the guard. Importing 21 people onto a ₹0 tier would book real revenue as a
giveaway and understate the tier's takings permanently.

Use the free path (`--limit`/no flag, ₹0 tier) **only** when the tickets genuinely are free.

**3. Never insert `Ticket` rows directly.**
Tickets are downstream of an `Order` and a `Hold`. `quantitySold` moves only through
`consumeHold()`, and `Ticket.code` derives from `Order.reference` under a unique index. A
direct insert creates tickets the inventory ledger does not know about, and
`TicketType_quantity_check` will later abort an unrelated write because of it.

**4. The CSV is PII.** Names, emails, phone numbers. `/*.csv` is gitignored — keep it that
way, and do not paste rows into commit messages or issues.

**5. Required registration fields will block the run.** Imported rows carry no answers, so
any required `RegistrationField` fails validation with `FORM_INVALID`. The dry run names
them. Make them optional or extend the column mapping.

## Verify after each send

The script prints the order reference. Confirm it actually landed:

```
order    PAID, correct price, paymentMethod set
ticket   ISSUED
email    NotificationLog row SENT, deliveryError null
ledger   quantitySold incremented by exactly the number sent
```

A `deliveryError` mentioning localhost means trap 1. A ticket that exists with no
notification row means delivery failed after minting — the ticket is still valid at
`/t/[token]`, and `fulfillOrder(orderId)` is safe to re-run with the right origin.

## Column handling

Auto-detected, overridable with `--name-col`, `--email-col`, `--contact-email-col`,
`--phone-col`, `--attending-col`, `--timestamp-col`.

- **Contact email wins over sign-in email.** That column exists precisely because the sign-in
  address is often shared or wrong.
- **Declines are skipped** — anything whose attendance answer does not start with "Yes".
  Change with `--attending-match`.
- **Phones normalise to E.164** through the same helper checkout uses.

## Idempotency — identity is the person, not the submission

A row is skipped when **that person already holds a live ticket** for the event. The check is
`Ticket.attendeeEmail` where `status = 'ISSUED'`, plus every address any previous import
recorded (`Order.formSnapshot.import.emails`), matched against *both* addresses on the row.

That matters because the obvious key — hashing the form timestamp — identifies a *submission*.
It breaks two ways, and both happened here: a hand-appended row carries an invented timestamp,
so re-exporting the same registration looks new; and anyone submitting the form twice gets two
tickets. Matching only the address the ticket was sent to breaks a third way, when a re-export
omits the contact column and presents just the sign-in address.

Also deduplicated **within a run**, so an export listing the same person twice mints one ticket.

Because the test is "holds an ISSUED ticket", a **refunded** ticket does not block a re-invite —
which is what you want when someone is being re-issued after a mistake.

A run that dies halfway is safe to repeat. That matters: the alternative recovery is emailing
people a second ticket.

## Door check

Once tickets exist, staff scan at `/scan/<eventId>` with the event's door PIN. The PIN is
set on the dashboard event page and is stored as a one-way hash — it cannot be recovered, only
replaced, so it is shown once at the moment it is set. If nobody can produce the PIN, set a
new one.
