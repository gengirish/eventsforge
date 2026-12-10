import type { ScanVerdict } from "@/lib/scan-resolve";
import { SCAN_MODE_COPY } from "@/components/scan/scan-mode";
import { atTime, relativeAgo } from "@/components/scan/scanner-status";

/**
 * What a verdict card says, as a pure function of the verdict. **Copy only** — which card to show
 * was decided by `resolveScan()` (hard rule 5); this decides the words, and every wording rule
 * here has a test in `tests/unit/verdict-copy.test.ts`.
 *
 * Three rules carry the weight:
 *
 * - **A colour never stands alone.** Every card has an icon and a word (DESIGN.md §4, door
 *   scanner), so a volunteer with red-green colour blindness, or a phone in sunlight, still reads
 *   the verdict.
 * - **"Not on this list" is not "Do not admit".** `UNKNOWN` means "not in the copy of the list on
 *   THIS PHONE", which on 2026-08-08 was entirely a stale cache — the door read "Do not admit" to
 *   96% of an event. It gets its own word and a Re-download action, and never blames the holder.
 * - **Green says whether it is recorded.** Admitted is not the same as synced, and on a dead
 *   network the difference is real, so it is stated rather than implied.
 */

export type VerdictTone = "admit" | "repeat" | "refuse" | "info";

/** A verdict the full-screen card shows. `order_match` opens the order picker sheet instead. */
export type CardVerdict = Exclude<ScanVerdict, { kind: "order_match" }>;

export type VerdictView = {
  tone: VerdictTone;
  /** The one word (or two) the card is about. Rendered large, uppercase by CSS only. */
  word: string;
  /** The attendee, when the verdict knows who it is. */
  name: string | null;
  /** Small labels under the name: tier, code. `mono` for a code. */
  chips: { label: string; mono?: boolean }[];
  /** Label/value rows (the amber card's evidence box). */
  rows: { label: string; value: string }[];
  /** Sentences under the name. */
  lines: string[];
  /** A boxed paragraph — the red card's "Before turning them away". */
  box: { title: string; body: string } | null;
  /** The code the operator typed or scanned, shown in mono, when it is the subject. */
  input: string | null;
  /** "Did you mean" — only ever for a typed code, at most three. */
  suggestions: { code: string; name: string }[];
  /** One line of state, e.g. "Saved on this phone · not yet synced". */
  status: string | null;
  /**
   * Offer "Search by name" — only where the code itself found nobody, which is exactly when the
   * person in front of you may still be on the list under a code nobody can read.
   */
  searchable: boolean;
  /** The one fix the card can offer in place. */
  action: { kind: "redownload"; label: string } | { kind: "switch_mode"; to: "entry" | "food"; label: string } | null;
};

/** The slice of the cached list the copy needs: its age and size, for the stale-list sentences. */
export type CopyManifest = {
  cachedAt: string;
  tickets: readonly { code: string }[];
  meals?: readonly unknown[];
};

export type VerdictContext = {
  manifest: CopyManifest | null;
  /** The event's name, from the sign-in (PROPOSAL-progress §B). Null on an older server. */
  eventTitle: string | null;
  now: number;
};

/**
 * How old the cached list is, in words an operator can act on — usually the explanation for an
 * `UNKNOWN`: a list taken before the last tickets sold cannot contain them.
 */
export function manifestAgeLabel(
  manifest: CopyManifest | null,
  mode: "entry" | "food" = "entry",
  now: number = Date.now()
): string {
  if (!manifest) return "This phone has no list downloaded.";
  const mins = Math.max(0, Math.floor((now - new Date(manifest.cachedAt).getTime()) / 60000));
  // Counts the thing this mode scans. "412 tickets" is no answer to a counter wondering why a
  // coupon is not on the list.
  const n = mode === "food" ? (manifest.meals?.length ?? 0) : manifest.tickets.length;
  const noun = mode === "food" ? (n === 1 ? "meal coupon" : "meal coupons") : n === 1 ? "ticket" : "tickets";
  if (mins < 60) return `This phone's list has ${n} ${noun}, downloaded ${mins} min ago.`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `This phone's list has ${n} ${noun}, downloaded ${hours} h ago.`;
  const days = Math.floor(hours / 24);
  return `This phone's list has ${n} ${noun} and is ${days} day${days === 1 ? "" : "s"} old.`;
}

/**
 * "Ticket 2 of 3 on this order", from the list on this phone. A ticket code is its order
 * reference plus `-NN`; a code without that shape (an imported guest code) has no order to count.
 */
export function orderPosition(
  code: string,
  tickets: readonly { code: string }[]
): { index: number; count: number } | null {
  const match = /^(.*)-(\d{2})$/.exec(code.toUpperCase());
  if (!match) return null;
  const prefix = `${match[1]}-`;
  const siblings = tickets
    .map((t) => t.code.toUpperCase())
    .filter((c) => c.startsWith(prefix) && /^\d{2}$/.test(c.slice(prefix.length)))
    .sort();
  const index = siblings.indexOf(code.toUpperCase());
  return index === -1 ? null : { index: index + 1, count: siblings.length };
}

/** "09:44 · 12 min ago", or whichever half is known. */
function whenText(at: string | null, now: number): string | null {
  const clock = atTime(at);
  const ago = relativeAgo(at ?? undefined, now);
  if (clock && ago) return `${clock} · ${ago}`;
  return clock ?? ago;
}

function evidenceSource(e: { source: "this_phone" | "manifest" | "server"; unsynced: boolean }): string {
  if (e.source === "this_phone") return e.unsynced ? "This phone · not yet synced" : "This phone";
  if (e.source === "manifest") return "Event list · synced";
  return "Server";
}

export function verdictView(v: CardVerdict, ctx: VerdictContext): VerdictView {
  const base: VerdictView = {
    tone: "refuse",
    word: "",
    name: null,
    chips: [],
    rows: [],
    lines: [],
    box: null,
    input: null,
    suggestions: [],
    status: null,
    searchable: false,
    action: null,
  };
  const food = v.mode === "food";
  const noun = food ? "coupon" : "ticket";
  const eventName = ctx.eventTitle ? `“${ctx.eventTitle}”` : "this event";

  switch (v.kind) {
    case "admit": {
      const position = food ? null : orderPosition(v.code, ctx.manifest?.tickets ?? []);
      return {
        ...base,
        tone: "admit",
        // Green in both modes, never the same words: "Admit" on a meal scan is a sentence
        // somebody acts on.
        word: food ? "Give meal" : "Admit",
        name: v.name,
        chips: [{ label: v.tierName }, { label: v.code, mono: true }],
        lines: [
          ...(v.recovered
            ? ["This phone's earlier try went through after all — they were not let in then. Let them in now."]
            : []),
          ...(position ? [`Ticket ${position.index} of ${position.count} on this order`] : []),
        ],
        status: v.pending ? "Saved on this phone · not yet synced" : null,
      };
    }

    case "already_in":
    case "food_coupon_used": {
      const when = whenText(v.evidence.at, ctx.now);
      return {
        ...base,
        tone: "repeat",
        word: v.kind === "food_coupon_used" ? "Already collected" : "Already in",
        name: v.name,
        chips: [{ label: v.code, mono: true }],
        // The whole reason this is not a generic error: a volunteer settles the dispute on the
        // spot with a time and a name. At a food counter it is the entire replay defence.
        rows: [
          ...(when ? [{ label: v.kind === "food_coupon_used" ? "Collected" : "First check-in", value: when }] : []),
          { label: v.kind === "food_coupon_used" ? "Given by" : "Scanned by", value: v.evidence.by },
          { label: "Recorded on", value: evidenceSource(v.evidence) },
        ],
        lines: [
          v.kind === "food_coupon_used"
            ? "One meal per coupon. If this is wrong, ask an organizer."
            : "Ask for ID if the name doesn't match the person in front of you.",
        ],
      };
    }

    case "wrong_mode":
      // Neither green nor red: a real code, the wrong scanner. Worded as an instruction to the
      // operator — this card stops a mis-set phone from becoming a turned-away attendee.
      return {
        ...base,
        tone: "info",
        word: "Wrong mode",
        lines: [
          v.scanned === "food"
            ? "That is a meal coupon, not an entry ticket."
            : "That is an entry ticket, not a meal coupon.",
          "Nothing was recorded.",
        ],
        action: {
          kind: "switch_mode",
          to: v.scanned,
          label: `Switch to ${SCAN_MODE_COPY[v.scanned].label}`,
        },
      };

    case "no_list":
      return {
        ...base,
        tone: "refuse",
        word: "No list",
        lines: ["This phone has no attendee list, so it cannot check anyone."],
        box: { title: "Before turning them away", body: "Download the list while you have signal, then scan again." },
        action: { kind: "redownload", label: "Download list" },
      };

    case "revoked":
      return {
        ...base,
        tone: "refuse",
        word: food ? "No meal" : "Do not admit",
        name: v.name,
        chips: v.code ? [{ label: v.code, mono: true }] : [],
        // REFUNDED reaches a food counter through the ticket, not the coupon; saying so is the
        // difference between an operator who can explain it and one who cannot.
        lines: [
          food ? "The ticket this meal belongs to was refunded or cancelled." : "This ticket was refunded or cancelled.",
        ],
      };

    case "wrong_event":
      return {
        ...base,
        tone: "refuse",
        word: food ? "No meal" : "Do not admit",
        name: v.name,
        chips: v.code ? [{ label: v.code, mono: true }] : [],
        lines: [`This ${noun} is for a different event.`],
        box: { title: "Before turning them away", body: `Check the ${noun} is for ${eventName} and today's date.` },
      };

    case "not_found": {
      const age = manifestAgeLabel(ctx.manifest, v.mode, ctx.now);
      const suggestions = v.suggestions.slice(0, 3);
      switch (v.reason) {
        case "UNKNOWN": {
          const what =
            v.inputKind === "qr"
              ? `This QR is not on this phone's list.`
              : v.inputKind === "order"
                ? `No order matches this code on this phone's list.`
                : food
                  ? `No meal coupon matches this code on this phone's list.`
                  : `No ticket matches this code on this phone's list.`;
          return {
            ...base,
            tone: "refuse",
            word: "Not on this list",
            input: v.inputKind === "qr" ? null : v.input,
            lines: [what],
            box: {
              title: "Before turning them away",
              body: `${age} Check the ${noun} is for ${eventName} and today's date, then re-download the list and try again.`,
            },
            suggestions,
            searchable: true,
            action: { kind: "redownload", label: "Re-download list" },
          };
        }
        case "LOOKUP_FAILED":
          return {
            ...base,
            tone: "refuse",
            word: "Couldn't check",
            input: v.input,
            // Not "nobody was checked in": the phone gave up waiting, but a request it abandoned
            // may still have reached the server and committed.
            lines: ["Not on this phone's list, and the server did not answer in time. Scan again when there is signal."],
            box: { title: "Before turning them away", body: `${age} Re-download the list when signal returns, then try again.` },
            suggestions,
            searchable: true,
            action: { kind: "redownload", label: "Re-download list" },
          };
        case "NOT_ON_SERVER":
          return {
            ...base,
            tone: "refuse",
            word: "Do not admit",
            input: v.input,
            lines: [`No ticket matches this code for ${eventName} — not on this phone and not on the server.`],
            box: { title: "Before turning them away", body: `Check the ticket is for ${eventName} and today's date.` },
            suggestions,
            searchable: true,
          };
        case "WRONG_KEY":
          // The key-version check runs BEFORE the ticket lookup, the revoked check and the HMAC —
          // so anything with a foreign first segment lands here: a genuine ticket under a newer
          // key, but equally `v2.<real id>.junk` typed into a QR generator by someone whose ticket
          // was refunded. So: not an accusation ("Do not admit" would turn a stale phone into a
          // turned-away attendee), and never "probably fine" either — nothing has been checked.
          // The way through is a re-download and a rescan, or a name search, which goes through
          // the ordinary checks.
          return {
            ...base,
            tone: "refuse",
            word: "Can't verify",
            lines: [`This phone can't check this ${noun}: it was signed with a key this list doesn't have.`],
            box: {
              title: "What to do",
              body: `Re-download the list and scan again. Until it verifies, don't let anyone in on this code — search for them by name, or send them to the organizer.`,
            },
            searchable: true,
            action: { kind: "redownload", label: "Re-download list" },
          };
        case "BAD_SIGNATURE":
          // The one refusal that is an accusation: a real id with a signature that cannot match by
          // accident. Sent to the organizer, who can look up the real order.
          return {
            ...base,
            tone: "refuse",
            word: food ? "No meal" : "Do not admit",
            lines: [`This ${noun}'s signature does not match.`],
            box: { title: "What to do", body: "Send them to the organizer, who can look up the real order." },
          };
        case "MALFORMED":
          return {
            ...base,
            tone: "refuse",
            word: food ? "No meal" : "Do not admit",
            input: v.inputKind === "qr" ? null : v.input,
            lines: ["This code is not one of ours."],
            suggestions,
          };
      }
    }
  }
}

/** How an order-picker batch went, for the card that closes it. */
export type VerdictBatch = { reference: string; admitted: number; total: number };

/**
 * One line saying how a batch went. Honest in the mixed case: the card shows the first refusal,
 * so the operator must also be told that the others on the order did go through.
 */
export function batchLine(batch: VerdictBatch | null, tone: VerdictTone): string | null {
  if (!batch) return null;
  if (batch.admitted === batch.total) return `All ${batch.total} on ${batch.reference} checked in.`;
  if (tone === "admit") return `${batch.admitted} of ${batch.total} on ${batch.reference} checked in.`;
  return `${batch.admitted} of ${batch.total} on ${batch.reference} checked in — not this one.`;
}

/**
 * What a screen reader says when a card appears — the word first, because that is the decision,
 * then who, then the one sentence that explains it. Short on purpose: an assertive announcement
 * interrupts, and a volunteer with a queue needs the verdict, not the whole card read aloud.
 * Codes are left out (read character by character they are noise); the card still shows them.
 */
export function verdictAnnouncement(view: VerdictView, batch: VerdictBatch | null = null): string {
  const parts = [view.word];
  if (view.name) parts.push(view.name);
  if (view.rows.length > 0) {
    // Amber: "First check-in 19:12 · 3 min ago, scanned by Gate 2" settles it by ear too.
    const when = view.rows.find((r) => r.label === "First check-in" || r.label === "Collected");
    const by = view.rows.find((r) => r.label === "Scanned by" || r.label === "Given by");
    const evidence = [when ? `${when.label} ${when.value}` : null, by ? `${by.label.toLowerCase()} ${by.value}` : null]
      .filter(Boolean)
      .join(", ");
    if (evidence) parts.push(evidence);
  } else if (view.lines[0]) {
    parts.push(view.lines[0]);
  }
  const b = batchLine(batch, view.tone);
  if (b) parts.push(b);
  if (view.status) parts.push(view.status);
  return parts.map((p) => p.replace(/[.\s]+$/, "")).join(". ") + ".";
}
