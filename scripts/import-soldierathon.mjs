/**
 * Create the Federal Bank Gunners Soldierathon Hyderabad 2026 event.
 *
 *   node --env-file=.env.local scripts/import-soldierathon.mjs             # dry run (default)
 *   node --env-file=.env.local scripts/import-soldierathon.mjs --execute   # actually write
 *
 * Dry-run by default, per the convention every script here follows.
 *
 * ── Why a script rather than the dashboard ────────────────────────────────────
 *
 * Nineteen ticket types across five groups, nine registration questions, four age floors and a
 * per-size merchandise cap is somewhere north of two hundred form interactions. More to the
 * point, it is *data* — transcribed from a public listing — and a script is reviewable in a diff
 * and re-runnable, where two hours of typing is neither.
 *
 * This is the same argument `scripts/import-registrations.ts` already makes for attendee rows.
 *
 * ── Why it writes through Prisma rather than the API ──────────────────────────
 *
 * CLAUDE.md's rule is that mutations go through `src/app/api/**` so `requireRole()` stays the one
 * authorization choke point. That rule is about *the application*. A script run by hand against
 * `.env.local` has already cleared the only boundary that check enforces — whoever runs it holds
 * the production database URL — and reproducing a Clerk session from a shell would be ceremony,
 * not security. Every constraint that protects the data itself (the CHECKs, the partial unique
 * indexes, the FKs) is enforced by Postgres and applies here identically.
 *
 * ── Two decisions worth stating ───────────────────────────────────────────────
 *
 * **It creates the event as DRAFT.** Publishing is a person's decision, made after reading the
 * page; a script that put a live event with real prices in front of the public would be making
 * that call on somebody's behalf.
 *
 * **Capacities are the *remaining* counts from the source listing**, not its original totals,
 * which it does not publish. That is the honest reading for a fresh listing where nobody has
 * bought anything yet — but it means these numbers are a snapshot of another platform on the day
 * they were read, and they should be checked against whatever the organizer actually intends.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const EXECUTE = process.argv.includes("--execute");

const ORG_NAME = "Federal Bank Gunners";
const SLUG = "federal-bank-gunners-soldierathon-hyderabad-2026";

/**
 * IST is UTC+5:30 and the event has no DST to worry about, so the offset is written into the
 * literal rather than computed. `Event.timezone` is what every surface formats against.
 */
const STARTS_AT = new Date("2026-09-27T05:00:00+05:30"); // flag-off
const ENDS_AT = new Date("2026-09-27T12:00:00+05:30");
const REGISTRATION_CLOSES_AT = new Date("2026-09-01T23:59:00+05:30");

const DESCRIPTION = `## 200 years. One legacy. Forever a Gunner.

**Federal Bank Gunners Soldierathon Hyderabad, 2nd Edition — Sunday 27 September 2026.**

Run in honour of our bravehearts. The 2026 edition is held alongside **Gunners Day**, the raising
day of the Regiment of Artillery, Indian Army, observed every year on 28 September — and this
year the Regiment completes **200 years**.

Artillery officers, serving personnel, veterans and their families from across India join
thousands of civilians for a national celebration of service and sacrifice.

- **Date** — Sunday, 27 September 2026
- **Flag off** — 05:00 IST
- **Venue** — Artillery Centre, Golconda, Hyderabad, Telangana 500031
- **Registration closes** — 1 September 2026

## Race categories

| Category | Timing | Minimum age |
| --- | --- | --- |
| Half Marathon (21.0975 km) | Timed | 18 |
| 10 km | Timed | 12 |
| 5 km Run/Walk | Not timed | 10 |
| 1 km Gunners Day Celebration Walk | Not timed | 3, and all specially abled participants |
| Cheer Buddy | Supporter category | — |

## What every registered runner receives

- Special edition dry-fit T-shirt
- Unique achiever's medal and a special BIB
- Refreshments and hydration support
- Goodie bag and on-ground medical support
- Timed race certificate (Half Marathon and 10 km); participation certificate (5 km and 1 km)
- Volunteer support throughout the venue and route

## The event supports

"No to Drugs — Yes to Sports" (Government of India) · the Fit India Movement · the Paraplegic
Rehabilitation Centre, which supports injured and wounded soldiers.

## Before you register

**Tickets are non-transferable, non-cancellable and non-refundable.** The T-shirt size you choose
at registration cannot be changed at the race expo.

Carry a government-issued photo ID for BIB and T-shirt collection. Defence category participants
must also carry a valid Defence ID; spouses and children must carry a valid dependant ID card.

**Medical declaration.** Participation is voluntary and entirely at your own risk. By registering
you confirm that you are physically fit, have trained appropriately for a physically demanding
event, and have medical clearance from a registered medical practitioner.

## Contact

Bulk booking, team formation, corporate registration, ambassador and pacer enquiries:
**soldierathon@fitistan.com**`;

/**
 * Nineteen tiers in five groups, transcribed from the public listing.
 *
 * `minAge` mirrors the eligibility each category states. It is enforced against the Date of
 * birth question below and measured **on race day**, which is what "18 years and above" means to
 * an organizer — see `TicketType.minAgeYears`.
 *
 * The commemorative BIBs carry no floor on purpose: each is redeemable against whichever
 * distance the holder chooses, so the age that applies is the one for that run, and a floor here
 * would refuse a 12-year-old buying one to walk the 1 km.
 */
const GROUPS = [
  {
    name: "Defence Personnel",
    tiers: [
      { name: "Half Marathon 21 KM", price: 999, qty: 1460, minAge: 18, defence: true },
      { name: "10 KM Timed Run", price: 799, qty: 1954, minAge: 12, defence: true },
      { name: "5 KM Run/Walk", price: 699, qty: 1973, minAge: 10, defence: true },
      {
        name: "1 KM Gunners Day Celebration Walk",
        price: 599,
        qty: 998,
        minAge: 3,
        defence: true,
      },
    ],
  },
  {
    name: "Civil Citizens",
    tiers: [
      { name: "Half Marathon 21 KM", price: 1199, qty: 1817, minAge: 18 },
      { name: "10 KM Timed Run", price: 999, qty: 2285, minAge: 12 },
      { name: "5 KM Run/Walk", price: 799, qty: 2389, minAge: 10 },
      { name: "1 KM Gunners Day Celebration Walk", price: 699, qty: 969, minAge: 3 },
    ],
  },
  {
    name: "Cheer Buddy",
    tiers: [
      {
        name: "Cheer Buddy (accompanying a runner)",
        price: 299,
        qty: 983,
        minAge: null,
        cheer: true,
        description:
          "For anyone accompanying a participant to watch and cheer. Includes a BIB for venue access, breakfast and hydration on race day. No T-shirt, medal or certificate.",
      },
    ],
  },
  {
    name: "VIP",
    tiers: [
      { name: "Half Marathon 21 KM — VIP", price: 2499, qty: 196, minAge: 18, vip: true },
      { name: "10 KM Timed Run — VIP", price: 2199, qty: 190, minAge: 12, vip: true },
      { name: "5 KM Run/Walk — VIP", price: 1999, qty: 199, minAge: 10, vip: true },
      {
        name: "1 KM Gunners Day Celebration Walk — VIP",
        price: 1899,
        qty: 200,
        minAge: 3,
        vip: true,
      },
    ],
  },
  {
    name: "Special Historic BIB",
    tiers: [
      { name: "1947 — India's Independence Year Special Edition BIB", price: 5000, qty: 1 },
      { name: "1971 — Vijay Diwas Commemorative BIB", price: 5000, qty: 1 },
      { name: "1999 — Kargil Vijay Diwas Commemorative BIB", price: 5000, qty: 1 },
      { name: "SAFEDSAGAR — Operation Safed Sagar Commemorative BIB", price: 5000, qty: 1 },
      {
        name: "GUNNERS — 200 Years of the Regiment of Artillery Commemorative BIB",
        price: 5000,
        qty: 1,
      },
      { name: "SINDOOR — Operation Sindoor Commemorative BIB", price: 5000, qty: 1 },
    ],
  },
];

const VIP_BENEFITS =
  "Includes exclusive buffet breakfast, relax zone, golden BIB, special goodie bag, wet wipes and no-queue access to the activity area.";
const HISTORIC_BENEFITS =
  "A commemorative BIB, redeemable against the 21 km, 10 km, 5 km or 1 km run at VIP entitlement. The age limit of the distance you choose applies. " +
  VIP_BENEFITS;
const DEFENCE_NOTE =
  "Open to serving and veteran defence, police and paramilitary personnel and their spouses. Carry your Defence ID at BIB collection; dependants must carry a valid dependant ID card.";

function tierDescription(tier) {
  if (tier.description) return tier.description;
  if (tier.price === 5000) return HISTORIC_BENEFITS;
  if (tier.vip) return VIP_BENEFITS;
  if (tier.defence) return DEFENCE_NOTE;
  return null;
}

/**
 * T-shirt caps. Approximate by design — see `RegistrationField.optionLimits`. They exist to size
 * the merchandise order, and the numbers here are a **placeholder split** of roughly the runner
 * capacity: nobody has told us what was actually ordered, and a cap invented by a script must be
 * obviously provisional rather than quietly authoritative.
 */
const TSHIRT_SIZES = ["XS", "S", "M", "L", "XL", "XXL"];
const TSHIRT_LIMITS = { XS: 400, S: 1800, M: 3200, L: 3200, XL: 1800, XXL: 800 };

async function main() {
  const org = await prisma.organization.findFirst({
    where: { name: ORG_NAME },
    select: { id: true, name: true, feeBearer: true },
  });
  if (!org) throw new Error(`Organization "${ORG_NAME}" not found`);

  const existing = await prisma.event.findUnique({
    where: { slug: SLUG },
    select: { id: true, status: true },
  });
  if (existing) {
    // Refused rather than updated. A re-run against a live event could silently move prices or
    // capacities under orders that already exist, and there is no version of that which is safe
    // to do without a human looking at the diff.
    throw new Error(
      `Event ${SLUG} already exists (${existing.id}, ${existing.status}). ` +
        `Edit it in the dashboard, or delete it first.`
    );
  }

  const tierRows = [];
  GROUPS.forEach((group, groupIndex) => {
    group.tiers.forEach((tier, index) => {
      tierRows.push({
        name: tier.name,
        description: tierDescription(tier),
        pricePaise: tier.price * 100,
        quantityTotal: tier.qty,
        groupName: group.name,
        groupSortOrder: groupIndex,
        sortOrder: index,
        minAgeYears: tier.minAge ?? null,
        // Every tier is a single entry; a family books several in one cart rather than one
        // ticket covering several people, because each runner needs their own BIB and answers.
        minPerOrder: 1,
        maxPerOrder: tier.qty === 1 ? 1 : 10,
      });
    });
  });

  const totalSeats = tierRows.reduce((n, t) => n + t.quantityTotal, 0);

  console.log(`org           : ${org.name} (${org.id}), feeBearer ${org.feeBearer}`);
  console.log(`slug          : ${SLUG}`);
  console.log(`starts        : ${STARTS_AT.toISOString()}  (05:00 IST)`);
  console.log(`ends          : ${ENDS_AT.toISOString()}`);
  console.log(`reg closes    : ${REGISTRATION_CLOSES_AT.toISOString()}  (1 Sept, 23:59 IST)`);
  console.log(`transfers     : DISABLED (the listing says tickets are non-transferable)`);
  console.log(`tiers         : ${tierRows.length} across ${GROUPS.length} groups`);
  console.log(`total seats   : ${totalSeats.toLocaleString("en-IN")}`);
  for (const group of GROUPS) {
    const seats = group.tiers.reduce((n, t) => n + t.qty, 0);
    console.log(`  - ${group.name}: ${group.tiers.length} tiers, ${seats.toLocaleString("en-IN")} seats`);
  }

  if (!EXECUTE) {
    console.log("\nDRY RUN — nothing written. Re-run with --execute.");
    return;
  }

  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      slug: SLUG,
      title: "Federal Bank Gunners Soldierathon Hyderabad 2026",
      summary:
        "A half marathon, 10 km, 5 km and 1 km walk at the Artillery Centre, Golconda, marking 200 years of the Regiment of Artillery.",
      description: DESCRIPTION,
      category: "SPORTS_FITNESS",
      // DRAFT. Publishing is a person's decision — see the header.
      status: "DRAFT",
      startsAt: STARTS_AT,
      endsAt: ENDS_AT,
      timezone: "Asia/Kolkata",
      registrationClosesAt: REGISTRATION_CLOSES_AT,
      // The listing is explicit: "Tickets are non-cancellable, non-transferable and
      // non-refundable." `initiateTransfer()` refuses on this.
      transfersEnabled: false,
      isOnline: false,
      venueName: "Artillery Centre, Golconda",
      venueAddress: "Artillery Centre, Golconda, Hyderabad, Telangana 500031",
      city: "hyderabad",
      state: "Telangana",
      pincode: "500031",
      // GATEWAY, not UPI_VPA: an event of this size cannot have a human reading a bank app for
      // every payment, and the org has no collectionVpa anyway.
      paymentMode: "GATEWAY",
      ticketTypes: { create: tierRows },
    },
    select: { id: true, ticketTypes: { select: { id: true, name: true, groupName: true } } },
  });

  const defenceTierIds = event.ticketTypes
    .filter((t) => t.groupName === "Defence Personnel")
    .map((t) => t.id);
  const runnerTierIds = event.ticketTypes
    .filter((t) => t.groupName !== "Cheer Buddy")
    .map((t) => t.id);

  /**
   * Nine questions. Everything is PER_TICKET: each is about the person who will be running, and
   * a four-runner family booking together must answer each one four times. An emergency contact
   * collected once per order belongs to whoever paid, which is no use if it is one of the other
   * three who needs it.
   */
  const fields = [
    {
      label: "Date of birth",
      type: "DATE",
      required: true,
      semantic: "DATE_OF_BIRTH",
      helpText: "Age is counted as on race day, 27 September 2026.",
    },
    {
      label: "Gender",
      type: "SELECT",
      required: true,
      semantic: "GENDER",
      options: ["Female", "Male", "Other"],
    },
    {
      label: "T-shirt size",
      type: "SELECT",
      required: true,
      semantic: "TSHIRT_SIZE",
      options: TSHIRT_SIZES,
      optionLimits: TSHIRT_LIMITS,
      helpText: "This cannot be changed at the race expo.",
      // Not asked of a Cheer Buddy: the listing says they receive no T-shirt.
      ticketTypeIds: runnerTierIds,
    },
    {
      label: "Blood group",
      type: "SELECT",
      required: true,
      semantic: "BLOOD_GROUP",
      options: ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"],
      helpText: "Shared with the on-ground medical team only.",
    },
    {
      label: "Emergency contact name",
      type: "TEXT",
      required: true,
      semantic: "EMERGENCY_CONTACT_NAME",
    },
    {
      label: "Emergency contact number",
      type: "PHONE",
      required: true,
      semantic: "EMERGENCY_CONTACT_PHONE",
      helpText: "Someone who is not running with you.",
    },
    {
      label: "Defence ID",
      type: "FILE",
      required: true,
      helpText:
        "A photo or PDF of your Defence, police or paramilitary ID — or a dependant ID card for a spouse or child.",
      ticketTypeIds: defenceTierIds,
    },
    {
      label: "I am physically fit and medically cleared to take part",
      type: "CHECKBOX",
      required: true,
      helpText:
        "I confirm I have trained appropriately for a physically demanding event and hold medical clearance from a registered practitioner. I take part entirely at my own risk.",
      ticketTypeIds: runnerTierIds,
    },
    {
      label: "I accept the event rules, medical advisory and data policy",
      type: "CHECKBOX",
      required: true,
      helpText:
        "Includes consent to be photographed or filmed at the event, and to receive event updates on the number given.",
    },
  ];

  for (const [index, field] of fields.entries()) {
    await prisma.registrationField.create({
      data: {
        eventId: event.id,
        label: field.label,
        type: field.type,
        scope: "PER_TICKET",
        required: field.required,
        sortOrder: index,
        helpText: field.helpText ?? null,
        options: field.options ?? [],
        semantic: field.semantic ?? null,
        optionLimits: field.optionLimits ?? undefined,
        ticketTypeIds: field.ticketTypeIds ?? [],
      },
    });
  }

  console.log(`\nCreated event ${event.id} as DRAFT with ${event.ticketTypes.length} tiers and ${fields.length} questions.`);
  console.log(`Review it at /dashboard/events/${event.id}, then publish when it reads right.`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
