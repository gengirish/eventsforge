/**
 * Import external registrations (a Google Form CSV export) as free tickets.
 *
 *   npx dotenv -e .env.local -- tsx scripts/import-registrations.ts \
 *     --csv "Event RSVP (Responses) - Form Responses 1.csv" --event outskill-hyderabad
 *                                                                        # dry run (default)
 *   ... --execute                                                        # actually write
 *
 * Dry-run by default, per the convention every script here follows: this mints real tickets
 * and emails real people.
 *
 * ── Why it goes through createPendingOrder() + markOrderPaid() ────────────────
 *
 * The obvious shortcut is to INSERT `Ticket` rows directly. That is wrong, and the damage is
 * silent. A ticket is downstream of an `Order` and a `Hold`: `quantitySold` is moved only by
 * `consumeHold()`, and `Ticket.code` is derived from `Order.reference` under a unique index.
 * A direct insert produces tickets the inventory ledger does not know about — the tier reads as
 * having seats it has already given away, and `TicketType_quantity_check` will eventually abort
 * an unrelated write on behalf of this one.
 *
 * So each registrant goes through the same spine a Razorpay purchase uses, on the ₹0 path.
 * BLUEPRINT §4.7 and CLAUDE.md are explicit that a free order is indistinguishable from a paid
 * one to every later query, export and check-in — which is exactly the property an import
 * wants. The QR is signed, `/t/[token]` works, the scanner manifest picks it up, and a refund
 * would even work. Nothing here is import-specific except the idempotency key.
 *
 * ── Idempotency ──────────────────────────────────────────────────────────────
 *
 * A half-finished run must be safe to repeat, or the recovery from one bad row is "email 22
 * people two tickets each". Every row gets a stable key (form timestamp + sign-in email,
 * hashed) written to `Order.formSnapshot.import.key`, and a row whose key already exists is
 * skipped. Re-running after any failure resumes rather than duplicates.
 */

import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { prisma } from "../src/lib/prisma";
import { createPendingOrder, markOrderPaid } from "../src/lib/checkout";
import { normalizeE164 } from "../src/lib/registration-forms";

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): Args {
  const args: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const EXECUTE = args.execute === true;
const SEND_EMAIL = args["no-email"] !== true;

function str(key: string, fallback?: string): string | undefined {
  const v = args[key];
  return typeof v === "string" ? v : fallback;
}

// ─────────────────────────────────────────────────────────────────────────────
// CSV — RFC 4180, because the real export has commas inside quoted fields
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A hand-rolled parser rather than a dependency: the whole grammar is quotes, doubled quotes
 * and separators. `cut -d,` gets this wrong on the very first file we were handed — one phone
 * number is quoted and contains a comma — and a mis-split row would import a person under
 * somebody else's email.
 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  // Strip a UTF-8 BOM; Google Sheets exports one and it would poison the first header name.
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < src.length; i++) {
    const c = src[i];

    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
      continue;
    }

    if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\r") {
      // handled by the \n branch
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

/** Case- and whitespace-insensitive header lookup; Google Forms headers carry stray spaces. */
function findColumn(headers: string[], candidates: string[]): number {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const normalized = headers.map(norm);
  for (const candidate of candidates) {
    const idx = normalized.indexOf(norm(candidate));
    if (idx !== -1) return idx;
  }
  for (const candidate of candidates) {
    const idx = normalized.findIndex((h) => h.includes(norm(candidate)));
    if (idx !== -1) return idx;
  }
  return -1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Row shaping
// ─────────────────────────────────────────────────────────────────────────────

type Row = {
  lineNo: number;
  key: string;
  name: string;
  email: string;
  /**
   * Every address on the row — sign-in and contact — lowercased. Identity is checked against
   * *all* of them, not just the resolved one: a person who supplies a contact address on one
   * submission and omits it on the next resolves to two different `email` values, and matching
   * only the resolved address would hand them a second ticket.
   */
  emails: string[];
  phone: string | null;
  note: string;
  attending: boolean;
  problems: string[];
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function toPhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    // Bare 10-digit Indian mobiles are what this form collects; normalizeE164 is the same
    // helper checkout uses, so imported numbers match organically-collected ones exactly.
    return normalizeE164(trimmed);
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  const csvPath = str("csv");
  const eventRef = str("event");
  if (!csvPath || !eventRef) {
    console.error(
      "usage: --csv <file> --event <slug|id> [--tier <id|name>] [--execute] [--no-email]\n" +
        "       [--name-col X] [--email-col X] [--contact-email-col X] [--phone-col X]\n" +
        "       [--attending-col X] [--attending-match Yes]"
    );
    process.exit(1);
  }

  const rows = parseCsv(readFileSync(csvPath, "utf8"));
  if (rows.length < 2) {
    console.error("The CSV has no data rows.");
    process.exit(1);
  }

  const headers = rows[0];
  const idx = {
    timestamp: findColumn(headers, [str("timestamp-col") ?? "Timestamp"]),
    name: findColumn(headers, [str("name-col") ?? "Full Name", "Name"]),
    email: findColumn(headers, [str("email-col") ?? "Email Address", "Email"]),
    contact: findColumn(headers, [
      str("contact-email-col") ?? "Contact Email (if different from sign in email id)",
      "Contact Email",
    ]),
    phone: findColumn(headers, [str("phone-col") ?? "Phone Number", "Phone"]),
    attending: findColumn(headers, [
      str("attending-col") ?? "Will you be attending the event?",
      "attending",
    ]),
    note: findColumn(headers, ["Outskill Program Name and Cohort Number", "Program"]),
  };

  if (idx.name === -1 || idx.email === -1) {
    console.error("Could not find a name and email column. Headers were:");
    headers.forEach((h, i) => console.error(`  [${i}] ${h}`));
    process.exit(1);
  }

  const attendingMatch = (str("attending-match") ?? "yes").toLowerCase();

  const parsed: Row[] = rows.slice(1).map((cells, i) => {
    const at = (n: number) => (n === -1 ? "" : (cells[n] ?? "").trim());
    const signin = at(idx.email);
    const contact = at(idx.contact);
    // The contact column exists precisely because the sign-in address is often a shared or
    // wrong one. Prefer it when supplied — it is where the person expects their ticket.
    const email = (contact || signin).toLowerCase();
    const name = at(idx.name);
    const attendingRaw = at(idx.attending);

    const problems: string[] = [];
    if (!name) problems.push("no name");
    if (!email) problems.push("no email");
    else if (!EMAIL_RE.test(email)) problems.push(`invalid email "${email}"`);

    return {
      lineNo: i + 2,
      // Timestamp + sign-in address identifies one form submission. Hashed only to keep the
      // stored key opaque and fixed-length.
      key: crypto
        .createHash("sha256")
        .update(`${at(idx.timestamp)}|${signin.toLowerCase()}`)
        .digest("hex")
        .slice(0, 32),
      name,
      email,
      emails: [...new Set([signin, contact].map((e) => e.trim().toLowerCase()).filter(Boolean))],
      phone: toPhone(at(idx.phone)),
      note: at(idx.note),
      // Absent column => treat everyone as attending. Present => must match.
      attending: idx.attending === -1 || attendingRaw.toLowerCase().startsWith(attendingMatch),
      problems,
    };
  });

  // ── The event and its free tier ────────────────────────────────────────────
  const event = await prisma.event.findFirst({
    where: { OR: [{ slug: eventRef }, { id: eventRef }] },
    select: {
      id: true,
      slug: true,
      title: true,
      status: true,
      orgId: true,
      fields: { where: { archivedAt: null }, select: { label: true, required: true } },
      ticketTypes: {
        where: { archivedAt: null },
        select: {
          id: true,
          name: true,
          pricePaise: true,
          quantityTotal: true,
          quantityHeld: true,
          quantitySold: true,
        },
      },
    },
  });

  if (!event) {
    console.error(`No event matches "${eventRef}".`);
    process.exit(1);
  }

  // ── Free import, or an externally-settled one? ─────────────────────────────
  //
  // `--settled-externally "<note>"` is for registrants who already paid somewhere this system
  // does not own — another Razorpay account, a bank transfer, cash. They are NOT free, and
  // importing them onto a ₹0 tier would book real revenue as a giveaway and leave the tier's
  // takings understated for ever.
  //
  // Instead they go through `reason: 'MANUAL'`, the same path `POST /api/admin/mark-paid`
  // uses: the order carries the tier's real price, gets a synthesized `manual_…` reference,
  // and `Order.paymentMethod` records where the money actually landed. Everything downstream —
  // the ticket, the QR, the manifest, the settlement — then reflects a sale rather than a
  // comp. It is deliberately opt-in: without this flag the script refuses a priced tier, so a
  // paid cohort can never be silently imported as free.
  const settledExternally = str("settled-externally");
  const tierRef = str("tier");
  const freeTiers = event.ticketTypes.filter((t) => t.pricePaise === 0);
  const tier = tierRef
    ? event.ticketTypes.find((t) => t.id === tierRef || t.name === tierRef)
    : settledExternally
      ? // A priced import has one obvious target only when the event has one tier; anything
        // else has to be named, because guessing would attach 21 people to the wrong price.
        event.ticketTypes.length === 1
        ? event.ticketTypes[0]
        : undefined
      : freeTiers[0];

  // ── Selection: everyone attending, or specific people by name ──────────────
  //
  // `--only "koushik,krishna rao"` targets named rows. Naming someone is itself the override,
  // so a matched row is imported **even if they answered "not attending"** — an organizer
  // asking for a specific person by name has more current information than a form answer from
  // last week. The override is reported loudly rather than applied quietly, because silently
  // ticketing someone who declined is exactly the kind of thing nobody notices until they
  // don't turn up.
  const onlyRaw = str("only");
  const onlyTerms = onlyRaw
    ? onlyRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : null;

  const matchesOnly = (r: Row) =>
    onlyTerms !== null && onlyTerms.some((t) => `${r.name} ${r.email}`.toLowerCase().includes(t));

  // A term that matches nobody is a typo, and the failure mode is importing silently fewer
  // people than asked for. Refuse instead.
  if (onlyTerms) {
    const unmatched = onlyTerms.filter(
      (t) => !parsed.some((r) => `${r.name} ${r.email}`.toLowerCase().includes(t))
    );
    if (unmatched.length) {
      console.error(`--only matched nobody for: ${unmatched.join(", ")}`);
      console.error("Names in the file:");
      for (const r of parsed) console.error(`  ${r.name} <${r.email}>`);
      process.exit(1);
    }
  }

  const attending = onlyTerms
    ? parsed.filter((r) => matchesOnly(r) && r.problems.length === 0)
    : parsed.filter((r) => r.attending && r.problems.length === 0);
  // ── Identity is the person, not the form submission ────────────────────────
  //
  // This keyed on `hash(timestamp + sign-in email)` at first, which is exact but brittle: it
  // identifies a *submission*, not a *person*. Two things break it and both happened here.
  // Rows appended by hand carry an invented timestamp, so a later re-export of the same
  // registration looks new. And anyone who submits the form twice gets two tickets.
  //
  // So the question asked is now the one that matters: **does this person already hold a live
  // ticket for this event?** `Ticket.attendeeEmail` where `status = 'ISSUED'` answers it, and
  // is also right about refunds — a REFUNDED ticket does not block a re-invite, which is what
  // you want when someone is re-issued after a mistake.
  //
  // The submission key is still written and still checked; it costs one set lookup and catches
  // a re-run whose email column was edited between exports.
  const issuedTickets = await prisma.ticket.findMany({
    where: { eventId: event.id, status: "ISSUED" },
    select: { attendeeEmail: true },
  });
  const ticketedEmails = new Set(
    issuedTickets
      .map((t) => t.attendeeEmail?.trim().toLowerCase())
      .filter((e): e is string => Boolean(e))
  );

  // Scoped to orders that still hold a live ticket — **not** every order on the event.
  //
  // Without that scope this query silently defeats the `status: "ISSUED"` filter above. A
  // refunded order keeps its import stamp, so folding its key and addresses in unconditionally
  // puts the person straight back into the identity set and the re-invite the comment above
  // promises is refused. That is exactly what happened: a real attendee's ticket was refunded by
  // a gateway call that could never succeed, and she could not be re-issued because the row that
  // voided her was still vouching for her.
  //
  // An order with one refunded and one live ticket still blocks, which is right — that person
  // does still hold a live ticket.
  const importedOrders = await prisma.order.findMany({
    where: { eventId: event.id, tickets: { some: { status: "ISSUED" } } },
    select: { formSnapshot: true },
  });
  type ImportStamp = { import?: { key?: string; emails?: string[] } };
  const importedKeys = new Set<string>();
  for (const o of importedOrders) {
    const stamp = (o.formSnapshot as ImportStamp | null)?.import;
    if (stamp?.key) importedKeys.add(stamp.key);
    // Fold every address a previous import saw into the identity set, so a person is
    // recognised through whichever of their addresses this export happens to carry.
    for (const e of stamp?.emails ?? []) ticketedEmails.add(e.trim().toLowerCase());
  }

  const alreadyHas = (r: Row) =>
    importedKeys.has(r.key) || r.emails.some((e) => ticketedEmails.has(e));

  const existingKeys = new Set(attending.filter(alreadyHas).map((r) => r.key));

  // Deduplicate *within this run* as well. A fresh export listing the same person twice would
  // otherwise mint two tickets in one pass, because neither row is in the database when the
  // batch starts.
  const seenInRun = new Set<string>();
  const pendingRows = attending.filter((r) => {
    if (alreadyHas(r)) return false;
    if (r.emails.some((e) => seenInRun.has(e))) return false;
    r.emails.forEach((e) => seenInRun.add(e));
    return true;
  });

  // `--limit N` exists so the first real run can be one person — ideally your own address —
  // rather than 21 strangers. The cap is applied after the already-imported filter, so
  // repeating `--limit 1` walks forward through the list instead of retrying the same row.
  const limitRaw = str("limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : null;
  if (limitRaw && (!Number.isInteger(limit) || limit! < 1)) {
    console.error(`--limit must be a positive whole number, got "${limitRaw}"`);
    process.exit(1);
  }
  const toCreate = limit === null ? pendingRows : pendingRows.slice(0, limit);

  const available = tier
    ? tier.quantityTotal - tier.quantityHeld - tier.quantitySold
    : 0;

  // ── Report ─────────────────────────────────────────────────────────────────
  console.log(`\nEvent    : ${event.title}  (${event.slug})  [${event.status}]`);
  console.log(`Tier     : ${tier ? `${tier.name} — ${available} of ${tier.quantityTotal} free` : "NONE FOUND"}`);
  console.log(`CSV      : ${csvPath}`);
  console.log(`\n  rows in file        ${parsed.length}`);
  console.log(`  not attending       ${parsed.filter((r) => !r.attending).length}`);
  console.log(`  unusable rows       ${parsed.filter((r) => r.attending && r.problems.length).length}`);
  console.log(`  already ticketed    ${existingKeys.size}`);
  // Rows dropped because an earlier row in this same file already claimed the address.
  const dupesInRun = attending.length - existingKeys.size - pendingRows.length;
  if (dupesInRun > 0) {
    console.log(`  duplicate in file   ${dupesInRun}   (same person listed more than once)`);
  }
  console.log(`  eligible to import  ${pendingRows.length}`);
  if (limit !== null && pendingRows.length > toCreate.length) {
    console.log(`  would create        ${toCreate.length}   (--limit ${limit}; ${pendingRows.length - toCreate.length} held back)`);
  } else {
    console.log(`  would create        ${toCreate.length}`);
  }

  for (const r of parsed.filter((r) => r.attending && r.problems.length)) {
    console.log(`    line ${r.lineNo}: ${r.problems.join(", ")}`);
  }

  // Anyone selected by name who had declined. Called out separately and prefixed OVERRIDE so
  // it cannot be mistaken for an ordinary import line.
  const overridden = toCreate.filter((r) => !r.attending);
  for (const r of overridden) {
    console.log(`    OVERRIDE line ${r.lineNo}: ${r.name} answered "not attending" — importing anyway (named via --only)`);
  }

  if (!onlyTerms) {
    for (const r of parsed.filter((r) => !r.attending)) {
      console.log(`    line ${r.lineNo}: declined — ${r.name || r.email}`);
    }
  }

  // ── Refusals that would waste a run ────────────────────────────────────────
  const blockers: string[] = [];
  if (event.status !== "PUBLISHED") {
    blockers.push(`Event is ${event.status}; createPendingOrder() only accepts PUBLISHED.`);
  }
  if (!tier) {
    blockers.push(
      settledExternally
        ? "Could not pick a tier: this event has more than one. Name it with --tier."
        : "No ₹0 ticket type on this event. Create one, pass --tier, or use --settled-externally if these people already paid."
    );
  } else if (tier.pricePaise !== 0 && !settledExternally) {
    blockers.push(
      `Tier "${tier.name}" costs ₹${tier.pricePaise / 100}. Importing onto it as free would book ` +
        "real revenue as a giveaway. If these registrants already paid elsewhere, re-run with " +
        `--settled-externally "<where the money landed>".`
    );
  } else if (toCreate.length > available) {
    blockers.push(`Need ${toCreate.length} seats, tier has ${available}. Raise quantityTotal.`);
  }
  const requiredFields = event.fields.filter((f) => f.required);
  if (requiredFields.length > 0) {
    blockers.push(
      `Event has required registration fields (${requiredFields
        .map((f) => f.label)
        .join(", ")}). Imported rows carry no answers and would fail FORM_INVALID. ` +
        "Make them optional, or extend this script to map CSV columns onto them."
    );
  }
  if (!process.env.TICKET_SIGNING_SECRET) {
    blockers.push("TICKET_SIGNING_SECRET is unset — tickets would mint with no QR code.");
  }

  // `.env.local` sets NEXT_PUBLIC_APP_URL to localhost for development, which is correct there
  // and useless here: `deliverOrder()` refuses to email a ticket link nobody can open, so every
  // row would mint fine and then land in `Order.deliveryError`. Caught the hard way on the
  // first real import — the ticket was valid, the email simply never went. Not a blocker when
  // --no-email is set, because then nothing was going to be sent anyway.
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
  if (SEND_EMAIL && (!appUrl || /localhost|127\.0\.0\.1/.test(appUrl))) {
    blockers.push(
      `NEXT_PUBLIC_APP_URL is "${appUrl || "unset"}", so ticket emails would be refused as ` +
        "unopenable links. Prefix the command with the public origin " +
        '(NEXT_PUBLIC_APP_URL="https://…" npx dotenv …), or pass --no-email to mint without sending.'
    );
  }

  if (blockers.length) {
    console.log("\nBLOCKERS");
    for (const b of blockers) console.log(`  - ${b}`);
  }

  if (!EXECUTE) {
    console.log(
      `\nDRY RUN — nothing was written. Re-run with --execute to create ${toCreate.length} ticket(s).` +
        (SEND_EMAIL ? "" : "  (--no-email: tickets will be minted but not emailed)")
    );
    if (toCreate.length) {
      console.log("\n  first few:");
      for (const r of toCreate.slice(0, 5)) {
        console.log(`    ${r.name}  <${r.email}>  ${r.phone ?? "no phone"}`);
      }
    }
    return;
  }

  if (blockers.length) {
    console.error("\nRefusing to run with blockers outstanding.");
    process.exit(1);
  }

  // ── Execute ────────────────────────────────────────────────────────────────
  let created = 0;
  const failures: string[] = [];

  for (const row of toCreate) {
    const pending = await createPendingOrder({
      eventId: event.id,
      buyer: { name: row.name, email: row.email, phone: row.phone },
      items: [{ ticketTypeId: tier!.id, quantity: 1 }],
      attendees: [{ name: row.name, email: row.email, phone: row.phone }],
    });

    if (!pending.ok) {
      failures.push(`line ${row.lineNo} (${row.email}): ${pending.reason} — ${pending.message}`);
      continue;
    }

    // Stamp the idempotency key before the order becomes PAID, so a crash between here and
    // markOrderPaid() still leaves the row recognisably imported rather than inviting a
    // duplicate on the next run.
    const current = await prisma.order.findUnique({
      where: { id: pending.order.id },
      select: { formSnapshot: true },
    });
    await prisma.order.update({
      where: { id: pending.order.id },
      data: {
        formSnapshot: {
          ...((current?.formSnapshot as object | null) ?? {}),
          import: {
            source: "google-form",
            key: row.key,
            // **Every** address the row carried, not just the one the ticket went to. The
            // ticket records where mail was sent; this records who the person is. Without it,
            // a re-export that omits the contact column presents only the sign-in address,
            // matches nothing, and mints a second ticket.
            emails: row.emails,
            note: row.note,
            csv: csvPath,
          },
        } as never,
      },
    });

    // FREE only ever applies to a genuinely ₹0 cart — markOrderPaid() refuses `reason: 'FREE'`
    // on an order with a balance, which is the guard that stops a priced import slipping
    // through as a comp.
    const paid = await markOrderPaid({
      orderId: pending.order.id,
      reason: settledExternally ? "MANUAL" : "FREE",
      ...(settledExternally
        ? {
            payment: { method: settledExternally },
            manual: { note: `Imported from ${csvPath}: ${settledExternally}` },
          }
        : {}),
      fulfill: SEND_EMAIL,
    });

    if (!paid.ok) {
      failures.push(`line ${row.lineNo} (${row.email}): ${paid.reason} — ${paid.message}`);
      continue;
    }

    created++;
    console.log(`  ✓ ${row.name} <${row.email}>  ${pending.order.reference}`);
  }

  console.log(`\nCreated ${created} ticket(s).`);
  if (failures.length) {
    console.log(`${failures.length} failed:`);
    for (const f of failures) console.log(`  - ${f}`);
    console.log("Re-running is safe: successful rows are skipped by their import key.");
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
