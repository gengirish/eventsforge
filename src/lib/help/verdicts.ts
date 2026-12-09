import type { ScanRefusal } from "@/lib/scanner-store";

/**
 * The scanner's refusals, written for the person holding the phone.
 *
 * **Keyed by `ScanRefusal`**, so adding or renaming a refusal in `src/lib/scanner-store.ts` is
 * a type error *here* — the help content cannot silently fall behind the scanner it documents.
 * That is the one thing a prose article could never guarantee about itself, and it is why this
 * lives in TypeScript rather than in the `.mdx` body.
 *
 * The wording is derived from the doc comment above `ScanRefusal` (scanner-store.ts:315), which
 * is the source of truth for *why* each one is distinct. Keep the two in sync in one commit.
 *
 * `blame` exists because two of these read very differently at a door. `BAD_SIGNATURE` is an
 * accusation and `WRONG_KEY` is an errand — and a door operator who cannot tell them apart
 * turns their own stale cache into a turned-away attendee, in front of a queue, with staff who
 * will believe the screen.
 */
export const SCAN_REFUSAL_HELP: Record<
  ScanRefusal,
  {
    /** What the scanner shows. */
    readonly heading: string;
    readonly whatHappened: string;
    readonly whatToDo: string;
    /** True only where the *holder* has actually done something wrong. */
    readonly blame: boolean;
  }
> = {
  MALFORMED: {
    heading: "Do not admit — not one of ours",
    whatHappened:
      "The code scanned is not an EventsForge payload at all — a parcel label, a product barcode, a QR from another app.",
    whatToDo:
      "Check they are showing you the right screen. A ticket QR sits on a white plate with the event name printed under it.",
    blame: false,
  },
  WRONG_KEY: {
    heading: "Can't verify",
    whatHappened:
      "The code was signed with a key this phone's copy of the list does not know about. Usually the list on this device is out of date — but until it verifies, nothing about the ticket has been checked.",
    whatToDo:
      "Tap Re-download list on the card, then scan again. Do not admit anyone on this card, and do not accuse them either: if it still will not verify, tap Search by name, or send them to the organizer.",
    blame: false,
  },
  UNKNOWN: {
    heading: "Not on this list",
    whatHappened:
      "The code is not in the copy of the attendee list stored on this device. Usually the ticket was issued after the list was downloaded.",
    whatToDo:
      "Check the card's \"Did you mean\" suggestions for a typo, then re-download the list and scan again. If it still does not appear, check with the organizer — they can see the order.",
    blame: false,
  },
  BAD_SIGNATURE: {
    heading: "Do not admit — signature does not match",
    whatHappened:
      "The ticket id is on the list but the signature does not match it. That combination cannot happen by accident.",
    whatToDo:
      "Do not admit on this code. Send them to the organizer, who can look up the real order and issue a working link.",
    blame: true,
  },
  REVOKED: {
    heading: "Do not admit — refunded or cancelled",
    whatHappened: "The ticket has been refunded or its order was cancelled.",
    whatToDo:
      "Do not admit on this code. If they believe it is a mistake, the organizer can check the order and refund history.",
    blame: false,
  },
  WRONG_TYPE: {
    heading: "Wrong mode",
    whatHappened:
      "A real code of the other kind — an entry ticket scanned at a food counter, or a meal coupon scanned at a door. Nothing was recorded.",
    whatToDo:
      "Tap Switch to … on the card, then scan again. This is the scanner being in the wrong mode, never a problem with the code.",
    blame: false,
  },
};

/**
 * `ALREADY_REDEEMED` deliberately sits outside the record above.
 *
 * It is not a member of `ScanRefusal` — it only exists on `OfflineMealVerdict`, and it carries
 * `at` and `by` so a counter can settle an argument with "collected at 19:42 by Priya" instead
 * of "Error", which is what makes someone hand over a second dinner to end the conversation.
 * Keeping it separate here mirrors the type, rather than flattening a distinction the scanner
 * makes on purpose.
 */
export const ALREADY_REDEEMED_HELP = {
  heading: "Already collected",
  whatHappened:
    "This meal coupon has been redeemed. The screen names when it happened and which operator recorded it.",
  whatToDo:
    "Read the time and the name back to them. If the coupon was genuinely not collected, the organizer is the one who can sort it out.",
  blame: false,
} as const;

/** The entry-side equivalent, shown when a ticket has already been checked in. */
export const ALREADY_CHECKED_IN_HELP = {
  heading: "Already in",
  whatHappened:
    "This ticket has been checked in. The card shows the first check-in time, who scanned it, and where that record came from: \"This phone\" (with \"not yet synced\" if it has not reached the server yet), \"Event list · synced\" (another phone, learned at the last sync), or \"Server\".",
  whatToDo:
    "Read the time and the name back to them. A ticket admits one person once — a second green would be the replay this refusal exists to stop.",
  blame: false,
} as const;
