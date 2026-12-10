import { z } from "zod";
import {
  queueKind,
  verifyAgainstManifest,
  verifyMealAgainstManifest,
  type CachedManifest,
  type QueuedCheckin,
  type ScanRefusal,
} from "@/lib/scanner-store";
import type { ScanMode } from "@/components/scan/scan-mode";

/**
 * The door's verdict, decided in one place.
 *
 * Every answer the scanner can give — admit, already in, wrong scanner mode, not on this list,
 * an order code that needs a choice — is decided here, by pure functions, from data the phone
 * already holds. `scanner-screen.tsx` renders what this module returns and performs the one
 * side effect it asks for (recording an `admit`); it does not decide anything itself.
 *
 * Two functions, because a verdict has two moments:
 *
 * - {@link resolveScan} — **before** the network. Manifest, this phone's own queue, the mode.
 *   Works identically offline; it never needs a connection to answer.
 * - {@link resolveServerAnswer} — **after** `record()` / `lookupCode()` reports what the server
 *   said (or that it said nothing in time). The server can only ever *downgrade* a local
 *   `admit`, never upgrade a refusal: `resolveScan` refusing is final.
 *
 * ── Nothing here checks anybody in ────────────────────────────────────────
 *
 * An `admit` verdict is a decision to *record*, not a record. The latch is still the server's
 * conditional UPDATE in `src/lib/checkin.ts`, reached through the queue's record-then-send. And
 * `order_match` never resolves to `admit` on its own, however few tickets the order holds: an
 * order code identifies a *purchase*, and a purchase is not a person.
 *
 * ── The refusal reasons stay distinct ────────────────────────────────────
 *
 * `not_found` carries the `ScanRefusal` it came from rather than flattening it. `UNKNOWN`
 * ("this phone's list does not have it — refresh, do not turn them away"), `BAD_SIGNATURE`
 * (a forgery) and `WRONG_KEY` (re-download) tell an operator three different things, and each
 * split was paid for by a real door (see `scanner-store.ts`). `wrong_mode` and `revoked` are
 * kinds of their own for the same reason: neither is "not found".
 */

// ─────────────────────────────────────────────────────────────────────────────
// Timing policy
// ─────────────────────────────────────────────────────────────────────────────

/** An identical code seen again inside this window is the same presentation, not a new scan. */
export const SCAN_DEBOUNCE_MS = 1500;

/** How long a green verdict stays before the scanner resumes on its own. */
export const ADMIT_RESUME_MS = 2000;

// ─────────────────────────────────────────────────────────────────────────────
// The verdict union
// ─────────────────────────────────────────────────────────────────────────────

const scanModeSchema = z.enum(["entry", "food"]);

/** What `record()` should send. Manual entry sends the code, never a rebuilt QR payload. */
const sendSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("qr"), qr: z.string().min(1) }),
  z.object({ mode: z.literal("code"), code: z.string().min(1) }),
]);

/**
 * Where an "already used" answer came from. Shown to the operator, because "recorded on this
 * phone, not yet synced" and "the server says Priya admitted them at 19:42" warrant different
 * levels of confidence when the person in front of them disagrees.
 */
const evidenceSchema = z.object({
  source: z.enum(["this_phone", "manifest", "server"]),
  at: z.string().nullable(),
  by: z.string(),
  /** This phone's record has not reached the server yet. Always false for other sources. */
  unsynced: z.boolean(),
});

const suggestionSchema = z.object({ code: z.string(), name: z.string() });

const orderTicketSchema = z.object({
  id: z.string(),
  code: z.string(),
  name: z.string(),
  tierName: z.string(),
  /** `in` = this phone already recorded it; `revoked` = refunded/voided since the list was cut. */
  status: z.enum(["ready", "in", "revoked"]),
  evidence: evidenceSchema.nullable(),
});

export const NOT_FOUND_REASONS = [
  "MALFORMED",
  "WRONG_KEY",
  "UNKNOWN",
  "BAD_SIGNATURE",
  /** Typed code, not on this phone's list, and the server has no such code for this event. */
  "NOT_ON_SERVER",
  /** Typed code, not on this phone's list, and the server did not answer in time. */
  "LOOKUP_FAILED",
] as const;

export const scanVerdictSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("admit"),
    mode: scanModeSchema,
    ticketId: z.string(),
    /** Present in food mode — the redemption subject. */
    couponId: z.string().nullable(),
    code: z.string(),
    name: z.string(),
    tierName: z.string(),
    send: sendSchema,
    /** True until the server has confirmed. Green either way — green means "let them in". */
    pending: z.boolean(),
    /**
     * The server's 409 was this phone's own earlier lookup, which timed out on the phone but
     * committed on the server — the person was shown "Couldn't check" and never let in.
     */
    recovered: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("already_in"),
    mode: z.literal("entry"),
    code: z.string(),
    name: z.string(),
    evidence: evidenceSchema,
  }),
  z.object({
    kind: z.literal("food_coupon_used"),
    mode: z.literal("food"),
    code: z.string(),
    name: z.string(),
    evidence: evidenceSchema,
  }),
  z.object({
    kind: z.literal("order_match"),
    mode: z.literal("entry"),
    /** `EF-XXXXXX` */
    reference: z.string(),
    tickets: z.array(orderTicketSchema).min(1),
  }),
  z.object({
    kind: z.literal("not_found"),
    mode: scanModeSchema,
    reason: z.enum(NOT_FOUND_REASONS),
    /** The normalised code, for typed input. `null` for a camera scan — a payload is not a code. */
    input: z.string().nullable(),
    inputKind: z.enum(["qr", "ticket", "order", "meal", "unrecognised"]),
    /** Codes one keystroke away from what was typed. "Did you mean" — never auto-applied. */
    suggestions: z.array(suggestionSchema),
    /**
     * Whether asking the server is worth it. True for a typed ticket-shaped (or unrecognised) code
     * in entry mode — the list may be stale, and an odd-shaped legacy code still deserves the
     * lookup it got before. False for an order reference, which is never a ticket code on the
     * server either, and always false in food mode, which has no server fallback by design (a
     * bare string POSTed to redeem turns a typo into a redemption). The lookup can never admit
     * anyone on its own: it is abandoned, not queued, when unanswered.
     */
    serverLookup: z.boolean(),
  }),
  z.object({
    kind: z.literal("wrong_event"),
    mode: scanModeSchema,
    code: z.string().nullable(),
    name: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("wrong_mode"),
    /** The mode the phone is in. */
    mode: scanModeSchema,
    /** What was actually presented. Always the other mode. */
    scanned: scanModeSchema,
  }),
  z.object({
    kind: z.literal("revoked"),
    mode: scanModeSchema,
    code: z.string().nullable(),
    name: z.string().nullable(),
  }),
  z.object({ kind: z.literal("no_list"), mode: scanModeSchema }),
]);

export type ScanVerdict = z.infer<typeof scanVerdictSchema>;
export type ScanVerdictKind = ScanVerdict["kind"];
export type AdmitVerdict = Extract<ScanVerdict, { kind: "admit" }>;
export type NotFoundVerdict = Extract<ScanVerdict, { kind: "not_found" }>;
export type OrderMatchVerdict = Extract<ScanVerdict, { kind: "order_match" }>;
export type ScanEvidence = z.infer<typeof evidenceSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Inputs
// ─────────────────────────────────────────────────────────────────────────────

export type ScanInput =
  | { source: "qr"; payload: string }
  | { source: "typed"; text: string };

/**
 * Everything the resolver may consult. A plain snapshot, so the function stays pure: the caller
 * reads the manifest and this phone's queue (`listQueue(eventId)`) and hands them over.
 */
export type ScanStore = {
  manifest: CachedManifest | null;
  queue: readonly QueuedCheckin[];
  /** The signed-in operator's name, for "admitted by" when this phone's record has none. */
  operator?: string | null;
};

// ─────────────────────────────────────────────────────────────────────────────
// Normalisation
// ─────────────────────────────────────────────────────────────────────────────

export type NormalizedCode = {
  /**
   * - `order`  — `EF-XXXXXX`
   * - `ticket` — `EF-XXXXXX-NN`
   * - `meal`   — `EF-XXXXXX-NN-M`
   * - `unrecognised` — none of the above; `code` is the cleaned text, unprefixed.
   */
  kind: "order" | "ticket" | "meal" | "unrecognised";
  code: string;
  /** Upper-cased with whitespace removed and nothing else changed. Matched first, verbatim. */
  cleaned: string;
};

const DASHES = /[‐-―−﹘﹣－]/g;
const REFERENCE_LENGTH = 6;

/**
 * Turn what a volunteer typed into the code it names.
 *
 * Trim, upper-case, strip *every* space (people type `EF 7QF YQQ`), unify look-alike dashes, and
 * add a missing `EF-`. Then, **positionally**:
 *
 * - In the `-NN` ticket suffix, `O→0` and `I`/`L→1`. That suffix is digits only, so the mapping
 *   can never produce a different valid code.
 * - In the six-character reference, nothing is rewritten. The reference alphabet has no `0`,
 *   `1`, `I` or `O` at all (`checkout.ts`), so a swap there cannot find a match — a misread there
 *   is left for the "did you mean" suggestions to catch, which show the candidate to a human
 *   rather than silently admitting on a guess.
 *
 * Only adds matches, never removes them: {@link resolveScan} tries `cleaned` verbatim before
 * the normalised form, so a code that does not follow the usual shape still matches exactly.
 */
export function normalizeScanInput(text: string): NormalizedCode {
  const cleaned = text.normalize("NFKC").toUpperCase().replace(DASHES, "-").replace(/\s+/g, "");

  let rest = cleaned;
  if (rest.startsWith("EF-")) {
    rest = rest.slice(3);
  } else if (rest.startsWith("EF")) {
    // `EF7QFYQQ-01` lost only its dash. But `EFAB23` may be a whole reference that happens to
    // start with E and F, which the alphabet allows. Decided on length: strip `EF` only when what
    // remains still has a six-character reference in front.
    const firstSegment = rest.split("-")[0] ?? "";
    const compact = firstSegment.length === REFERENCE_LENGTH + 2 || firstSegment.length === REFERENCE_LENGTH + 4;
    if (compact) rest = rest.slice(2);
  }

  const parts = rest.split("-").filter((p) => p.length > 0);
  // `7QFYQQ01` — the suffix typed without its dash.
  if (parts.length === 1 && parts[0].length === REFERENCE_LENGTH + 2) {
    parts.splice(0, 1, parts[0].slice(0, REFERENCE_LENGTH), parts[0].slice(REFERENCE_LENGTH));
  }

  const [reference, suffix, meal, ...extra] = parts;
  if (!reference || reference.length !== REFERENCE_LENGTH || extra.length > 0) {
    return { kind: "unrecognised", code: cleaned, cleaned };
  }
  if (suffix === undefined) {
    return { kind: "order", code: `EF-${reference}`, cleaned };
  }

  const digits = suffix.replace(/O/g, "0").replace(/[IL]/g, "1");
  if (!/^\d{1,2}$/.test(digits)) return { kind: "unrecognised", code: cleaned, cleaned };
  const nn = digits.padStart(2, "0");

  if (meal === undefined) return { kind: "ticket", code: `EF-${reference}-${nn}`, cleaned };
  if (meal === "M") return { kind: "meal", code: `EF-${reference}-${nn}-M`, cleaned };
  return { kind: "unrecognised", code: cleaned, cleaned };
}

// ─────────────────────────────────────────────────────────────────────────────
// Local evidence — this phone's own queue
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The earliest live record on this phone for a ticket. A code typed while the list did not know
 * the ticket was stored with `ticketId = code`, so both keys are asked. `failed` entries are not
 * evidence: nobody was admitted on them.
 */
function localCheckin(
  queue: readonly QueuedCheckin[],
  ticketId: string,
  code?: string
): QueuedCheckin | null {
  const hits = queue
    .filter(
      (q) =>
        queueKind(q) === "checkin" &&
        q.status !== "failed" &&
        (q.ticketId === ticketId || (code !== undefined && q.ticketId === code))
    )
    .sort((a, b) => a.scannedAt.localeCompare(b.scannedAt));
  return hits[0] ?? null;
}

function localRedemption(queue: readonly QueuedCheckin[], couponId: string): QueuedCheckin | null {
  const hits = queue
    .filter((q) => queueKind(q) === "meal" && q.status !== "failed" && q.couponId === couponId)
    .sort((a, b) => a.scannedAt.localeCompare(b.scannedAt));
  return hits[0] ?? null;
}

/**
 * What the server has already said about a ticket from this phone, if it refused it. A drain that
 * gets a 403 marks the entry `failed` with a `rejectedReason`; the revocation itself only reaches
 * the manifest on the next delta. Without this, a rescan in between read green again — the phone
 * had been told and forgot (review 2026-12-09). Only a refusal counts: a `failed` entry with no
 * reason is a lookup the phone abandoned, which says nothing about the ticket.
 */
function serverRefusal(
  queue: readonly QueuedCheckin[],
  ticketId: string
): NonNullable<QueuedCheckin["rejectedReason"]> | null {
  for (const q of queue) {
    if (q.status === "failed" && q.rejectedReason && q.ticketId === ticketId) return q.rejectedReason;
  }
  return null;
}

/**
 * Refused for this ticket, from either source: the downloaded list's revocations, or a refusal the
 * server gave this phone. The one test every path asks — QR, typed, order picker, meals, search.
 */
export function refusedOnPhone(
  manifest: Pick<CachedManifest, "revoked">,
  queue: readonly QueuedCheckin[],
  ticketId: string
): "REVOKED" | "WRONG_EVENT" | "BAD_SIGNATURE" | null {
  if (manifest.revoked.includes(ticketId)) return "REVOKED";
  const r = serverRefusal(queue, ticketId);
  if (r === "REFUNDED") return "REVOKED";
  return r;
}

function refusedVerdict(
  why: "REVOKED" | "WRONG_EVENT" | "BAD_SIGNATURE",
  mode: ScanMode,
  code: string,
  name: string | null
): ScanVerdict {
  if (why === "REVOKED") return { kind: "revoked", mode, code, name };
  if (why === "WRONG_EVENT") return { kind: "wrong_event", mode, code, name };
  return {
    kind: "not_found",
    mode,
    reason: "BAD_SIGNATURE",
    input: null,
    inputKind: "qr",
    suggestions: [],
    serverLookup: false,
  };
}

/** Same rule as `localDuplicateEvidence()` in `checkin-sync.ts`, expressed as evidence. */
function phoneEvidence(seen: QueuedCheckin, operator?: string | null): ScanEvidence {
  return {
    source: "this_phone",
    at: seen.alreadyCheckedInAt ?? seen.scannedAt,
    by: seen.by || operator || "this scanner",
    unsynced: seen.status === "pending",
  };
}

/**
 * Why a ticket is already in: this phone's own record, the server's (folded in from the manifest
 * and its delta — docs/scanner/PROPOSAL-progress.md §A), or neither.
 *
 * Both can exist. The earlier one answers "when did this person first get in", so it wins; a tie
 * goes to the phone, whose record also knows whether it has reached the server yet. That keeps
 * "Recorded on this phone · not yet synced" on screen for a phone's own unsent scan, and shows
 * "19:42 by Gate 3" for a ticket another gate let in first, even while this phone is offline.
 *
 * Evidence only. An amber card admits nobody and records nothing (hard rule 5).
 */
function ticketEvidence(
  manifest: CachedManifest,
  queue: readonly QueuedCheckin[],
  ticketId: string,
  code: string,
  operator?: string | null
): ScanEvidence | null {
  const seen = localCheckin(queue, ticketId, code);
  const phone = seen ? phoneEvidence(seen, operator) : null;
  const record = (manifest.checkedIn ?? []).find((r) => r.ticketId === ticketId);
  const server: ScanEvidence | null = record
    ? { source: "manifest", at: record.at, by: record.by, unsynced: false }
    : null;
  if (phone && server) {
    return server.at !== null && phone.at !== null && server.at < phone.at ? server : phone;
  }
  return phone ?? server;
}

// ─────────────────────────────────────────────────────────────────────────────
// "Did you mean"
// ─────────────────────────────────────────────────────────────────────────────

/** One substitution, insertion, deletion or adjacent swap. Equal strings are not "one away". */
export function isOneEditAway(a: string, b: string): boolean {
  if (a === b) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;

  if (la === lb) {
    const diffs: number[] = [];
    for (let i = 0; i < la; i += 1) {
      if (a[i] !== b[i]) {
        diffs.push(i);
        if (diffs.length > 2) return false;
      }
    }
    if (diffs.length === 1) return true;
    // Adjacent transposition: `7QFYQQ` ↔ `7QFQYQ`.
    const [i, j] = diffs;
    return j === i + 1 && a[i] === b[j] && a[j] === b[i];
  }

  const [short, long] = la < lb ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i += 1;
      j += 1;
    } else {
      if (skipped) return false;
      skipped = true;
      j += 1;
    }
  }
  return true;
}

const MAX_SUGGESTIONS = 3;

function suggest(
  typed: string,
  candidates: readonly { code: string; name: string }[]
): { code: string; name: string }[] {
  const out: { code: string; name: string }[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.code)) continue;
    if (isOneEditAway(typed, c.code.toUpperCase())) {
      seen.add(c.code);
      out.push({ code: c.code, name: c.name });
      if (out.length >= MAX_SUGGESTIONS) break;
    }
  }
  return out;
}

/** `EF-7QFYQQ-03` → `EF-7QFYQQ`. Null for a code that is not reference-shaped. */
function referenceOf(code: string): string | null {
  const m = /^(EF-[^-]+)-/.exec(code.toUpperCase());
  return m ? m[1] : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// resolveScan
// ─────────────────────────────────────────────────────────────────────────────

function refusal(
  reason: ScanRefusal,
  mode: ScanMode,
  input: { code: string | null; inputKind: NotFoundVerdict["inputKind"] }
): ScanVerdict {
  if (reason === "WRONG_TYPE") {
    return { kind: "wrong_mode", mode, scanned: mode === "entry" ? "food" : "entry" };
  }
  if (reason === "REVOKED") return { kind: "revoked", mode, code: input.code, name: null };
  return {
    kind: "not_found",
    mode,
    reason,
    input: input.code,
    inputKind: input.inputKind,
    suggestions: [],
    serverLookup: false,
  };
}

/**
 * Decide what a scan means, from what is on this phone.
 *
 * Pure and synchronous: same inputs, same verdict, no network, no clock. The caller performs
 * at most one side effect afterwards — recording an `admit`, or (for `not_found` with
 * `serverLookup`) asking the server — and passes the outcome to {@link resolveServerAnswer}.
 */
export function resolveScan(input: ScanInput, store: ScanStore, mode: ScanMode): ScanVerdict {
  const { manifest, queue, operator } = store;
  if (!manifest) return { kind: "no_list", mode };

  if (input.source === "qr") {
    return mode === "food"
      ? resolveMealQr(input.payload, manifest, queue, operator)
      : resolveTicketQr(input.payload, manifest, queue, operator);
  }

  const normalized = normalizeScanInput(input.text);
  return mode === "food"
    ? resolveTypedMeal(normalized, manifest, queue, operator)
    : resolveTypedTicket(normalized, manifest, queue, operator);
}

function resolveTicketQr(
  payload: string,
  manifest: CachedManifest,
  queue: readonly QueuedCheckin[],
  operator?: string | null
): ScanVerdict {
  const result = verifyAgainstManifest(payload, manifest);
  if (!result.ok) return refusal(result.reason, "entry", { code: null, inputKind: "qr" });

  const { ticket } = result;
  const refused = refusedOnPhone(manifest, queue, ticket.id);
  if (refused) return refusedVerdict(refused, "entry", ticket.code, ticket.name);
  const evidence = ticketEvidence(manifest, queue, ticket.id, ticket.code, operator);
  if (evidence) {
    return { kind: "already_in", mode: "entry", code: ticket.code, name: ticket.name, evidence };
  }
  return {
    kind: "admit",
    mode: "entry",
    ticketId: ticket.id,
    couponId: null,
    code: ticket.code,
    name: ticket.name,
    tierName: ticket.tierName,
    send: { mode: "qr", qr: payload },
    pending: true,
  };
}

function resolveMealQr(
  payload: string,
  manifest: CachedManifest,
  queue: readonly QueuedCheckin[],
  operator?: string | null
): ScanVerdict {
  const result = verifyMealAgainstManifest(payload, manifest);
  if (result.ok) {
    const refused = refusedOnPhone(manifest, queue, result.coupon.ticketId);
    if (refused) return refusedVerdict(refused, "food", result.coupon.code, result.coupon.name);
    return serveCoupon(result.coupon, { mode: "qr", qr: payload }, queue, operator);
  }
  if (result.reason === "ALREADY_REDEEMED") {
    return {
      kind: "food_coupon_used",
      mode: "food",
      code: result.coupon.code,
      name: result.coupon.name,
      evidence: { source: "manifest", at: result.at, by: result.by, unsynced: false },
    };
  }
  return refusal(result.reason, "food", { code: null, inputKind: "qr" });
}

function serveCoupon(
  coupon: NonNullable<CachedManifest["meals"]>[number],
  send: AdmitVerdict["send"],
  queue: readonly QueuedCheckin[],
  operator?: string | null
): ScanVerdict {
  const seen = localRedemption(queue, coupon.couponId);
  if (seen) {
    return {
      kind: "food_coupon_used",
      mode: "food",
      code: coupon.code,
      name: coupon.name,
      evidence: phoneEvidence(seen, operator),
    };
  }
  return {
    kind: "admit",
    mode: "food",
    ticketId: coupon.ticketId,
    couponId: coupon.couponId,
    code: coupon.code,
    name: coupon.name,
    tierName: "Meal",
    send,
    pending: true,
  };
}

function resolveTypedTicket(
  n: NormalizedCode,
  manifest: CachedManifest,
  queue: readonly QueuedCheckin[],
  operator?: string | null
): ScanVerdict {
  const byCode = (code: string) => manifest.tickets.find((t) => t.code.toUpperCase() === code);
  const ticket = byCode(n.cleaned) ?? byCode(n.code);

  if (ticket) {
    // Revocation is checked for typed codes too. A QR goes through `verifyAgainstManifest`,
    // which checks it; a typed code used to skip straight to the queue and read green offline
    // for a ticket the delta had already revoked.
    const refused = refusedOnPhone(manifest, queue, ticket.id);
    if (refused) return refusedVerdict(refused, "entry", ticket.code, ticket.name);
    const evidence = ticketEvidence(manifest, queue, ticket.id, ticket.code, operator);
    if (evidence) {
      return { kind: "already_in", mode: "entry", code: ticket.code, name: ticket.name, evidence };
    }
    return {
      kind: "admit",
      mode: "entry",
      ticketId: ticket.id,
      couponId: null,
      code: ticket.code,
      name: ticket.name,
      tierName: ticket.tierName,
      send: { mode: "code", code: ticket.code },
      pending: true,
    };
  }

  // A meal coupon's code typed at the door: the right code, the wrong scanner.
  const meals = manifest.meals ?? [];
  if (meals.some((m) => m.code.toUpperCase() === n.cleaned || m.code.toUpperCase() === n.code)) {
    return { kind: "wrong_mode", mode: "entry", scanned: "food" };
  }

  // An order reference. Every ticket code is `{reference}-NN`, so the order's tickets are on
  // this phone already — F2: this used to go to the server and come back "not one of ours".
  if (n.kind === "order") {
    const prefix = `${n.code}-`;
    const siblings = manifest.tickets
      .filter((t) => t.code.toUpperCase().startsWith(prefix))
      .sort((a, b) => a.code.localeCompare(b.code));
    if (siblings.length > 0) {
      return {
        kind: "order_match",
        mode: "entry",
        reference: n.code,
        tickets: siblings.map((t) => {
          if (refusedOnPhone(manifest, queue, t.id)) {
            return { id: t.id, code: t.code, name: t.name, tierName: t.tierName, status: "revoked" as const, evidence: null };
          }
          const evidence = ticketEvidence(manifest, queue, t.id, t.code, operator);
          return {
            id: t.id,
            code: t.code,
            name: t.name,
            tierName: t.tierName,
            status: evidence ? ("in" as const) : ("ready" as const),
            evidence,
          };
        }),
      };
    }
  }

  // Typed on this phone before, while the list did not know it either: stored under the code.
  if (n.kind === "ticket" || n.kind === "unrecognised") {
    const seen = localCheckin(queue, n.code, n.cleaned);
    if (seen) {
      return {
        kind: "already_in",
        mode: "entry",
        code: n.code,
        name: seen.name || n.code,
        evidence: phoneEvidence(seen, operator),
      };
    }
  }

  const references = new Map<string, string>();
  for (const t of manifest.tickets) {
    const ref = referenceOf(t.code);
    if (ref && !references.has(ref)) references.set(ref, t.name);
  }

  return {
    kind: "not_found",
    mode: "entry",
    reason: "UNKNOWN",
    input: n.code,
    inputKind: n.kind,
    suggestions:
      n.kind === "order"
        ? suggest(n.code, [...references].map(([code, name]) => ({ code, name })))
        : suggest(n.code, manifest.tickets),
    serverLookup: n.kind === "ticket" || n.kind === "unrecognised",
  };
}

function resolveTypedMeal(
  n: NormalizedCode,
  manifest: CachedManifest,
  queue: readonly QueuedCheckin[],
  operator?: string | null
): ScanVerdict {
  const meals = manifest.meals ?? [];
  const byCode = (code: string) => meals.find((m) => m.code.toUpperCase() === code);
  const coupon = byCode(n.cleaned) ?? byCode(n.code);

  if (coupon) {
    const refused = refusedOnPhone(manifest, queue, coupon.ticketId);
    if (refused) return refusedVerdict(refused, "food", coupon.code, coupon.name);
    const redeemed = (manifest.redeemedMeals ?? []).find((r) => r.couponId === coupon.couponId);
    if (redeemed) {
      return {
        kind: "food_coupon_used",
        mode: "food",
        code: coupon.code,
        name: coupon.name,
        evidence: { source: "manifest", at: redeemed.at, by: redeemed.by, unsynced: false },
      };
    }
    return serveCoupon(coupon, { mode: "code", code: coupon.code }, queue, operator);
  }

  // A ticket code typed at the food counter. Caught explicitly, because "no such coupon" sends
  // an operator hunting for a printing problem that does not exist.
  if (manifest.tickets.some((t) => t.code.toUpperCase() === n.cleaned || t.code.toUpperCase() === n.code)) {
    return { kind: "wrong_mode", mode: "food", scanned: "entry" };
  }

  return {
    kind: "not_found",
    mode: "food",
    reason: "UNKNOWN",
    input: n.code,
    inputKind: n.kind,
    suggestions: n.kind === "order" ? [] : suggest(n.code, meals),
    // No server fallback for coupons, by design — see `serverLookup` on the schema.
    serverLookup: false,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// resolveServerAnswer
// ─────────────────────────────────────────────────────────────────────────────

/** Structurally `ServerVerdict` from `checkin-sync.ts`, restated so this module imports no UI. */
export type ServerAnswer =
  | { kind: "confirmed"; checkedInAt: string }
  | { kind: "duplicate"; alreadyCheckedInAt: string | null; by: string }
  | { kind: "rejected"; reason: "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE"; message: string }
  | { kind: "queued"; error?: string; transport?: boolean; stop?: boolean };

/**
 * Fold the server's answer to a recorded `admit` into the verdict to show.
 *
 * `queued` keeps it green and `pending` — the record is on this phone and will drain; green
 * means "let them in", not "the server agrees". Everything else the server says wins.
 */
export function resolveServerAnswer(local: AdmitVerdict, answer: ServerAnswer): ScanVerdict {
  const { mode, code, name } = local;
  switch (answer.kind) {
    case "confirmed":
      return { ...local, pending: false };
    case "queued":
      return { ...local, pending: true };
    case "duplicate": {
      const evidence: ScanEvidence = {
        source: "server",
        at: answer.alreadyCheckedInAt,
        by: answer.by,
        unsynced: false,
      };
      return mode === "food"
        ? { kind: "food_coupon_used", mode: "food", code, name, evidence }
        : { kind: "already_in", mode: "entry", code, name, evidence };
    }
    case "rejected":
      if (answer.reason === "WRONG_EVENT") return { kind: "wrong_event", mode, code, name };
      if (answer.reason === "REFUNDED") return { kind: "revoked", mode, code, name };
      return {
        kind: "not_found",
        mode,
        reason: "BAD_SIGNATURE",
        input: local.send.mode === "code" ? code : null,
        inputKind: local.send.mode === "code" ? (mode === "food" ? "meal" : "ticket") : "qr",
        suggestions: [],
        serverLookup: false,
      };
  }
}

/**
 * Fold the server's answer to a typed-code **lookup** — a ticket code this phone's list does not
 * have — into the verdict to show.
 *
 * `answered: false` means the lookup entry was abandoned (marked failed), so nobody was checked
 * in and nothing will drain later; the verdict says so rather than going green on nothing.
 */
export function resolveLookupAnswer(
  local: NotFoundVerdict,
  outcome: { answer: ServerAnswer; answered: boolean },
  /** This phone's queue before this scan, and its operator label — to recognise its own 409. */
  context: { queue?: readonly QueuedCheckin[]; operator?: string | null } = {}
): ScanVerdict {
  const code = local.input ?? "";
  if (!outcome.answered) return { ...local, reason: "LOOKUP_FAILED", serverLookup: false };

  const { answer } = outcome;
  switch (answer.kind) {
    case "confirmed":
      return {
        kind: "admit",
        mode: "entry",
        ticketId: code,
        couponId: null,
        code,
        name: code,
        tierName: "Checked in",
        send: { mode: "code", code },
        pending: false,
      };
    case "duplicate":
      if (ownAbandonedLookup(code, answer, context)) {
        return {
          kind: "admit",
          mode: "entry",
          ticketId: code,
          couponId: null,
          code,
          name: code,
          tierName: "Checked in",
          send: { mode: "code", code },
          pending: false,
          recovered: true,
        };
      }
      return {
        kind: "already_in",
        mode: "entry",
        code,
        name: code,
        evidence: { source: "server", at: answer.alreadyCheckedInAt, by: answer.by, unsynced: false },
      };
    case "rejected":
      if (answer.reason === "WRONG_EVENT") return { kind: "wrong_event", mode: "entry", code, name: null };
      if (answer.reason === "REFUNDED") return { kind: "revoked", mode: "entry", code, name: null };
      return { ...local, reason: "NOT_ON_SERVER", serverLookup: false };
    case "queued":
      return { ...local, reason: "LOOKUP_FAILED", serverLookup: false };
  }
}

/**
 * Is this 409 the echo of this phone's own abandoned lookup? A lookup gives up after a few seconds
 * and marks its entry `failed` (no `rejectedReason`), but the request it abandoned may still reach
 * the server and commit. The volunteer was told "Couldn't check"; the retry then gets a 409 naming
 * this very phone — and an amber "Already in" would turn away someone who never got in
 * (review 2026-12-09).
 *
 * All three must hold: an abandoned lookup for this exact code on this phone, the 409 naming this
 * phone's operator label, and a check-in time within RECOVER_WINDOW_MS of that attempt (loose,
 * because the phone's clock and the server's are not the same clock). With no operator label the
 * answer stays amber — the label is the evidence.
 */
const RECOVER_WINDOW_MS = 10 * 60_000;

function ownAbandonedLookup(
  code: string,
  answer: Extract<ServerAnswer, { kind: "duplicate" }>,
  context: { queue?: readonly QueuedCheckin[]; operator?: string | null }
): boolean {
  const operator = context.operator?.trim();
  if (!operator || answer.by?.trim() !== operator) return false;
  const at = answer.alreadyCheckedInAt ? Date.parse(answer.alreadyCheckedInAt) : NaN;
  if (Number.isNaN(at)) return false;
  return (context.queue ?? []).some(
    (q) =>
      queueKind(q) === "checkin" &&
      q.status === "failed" &&
      !q.rejectedReason &&
      q.ticketId.toUpperCase() === code.toUpperCase() &&
      Math.abs(Date.parse(q.scannedAt) - at) <= RECOVER_WINDOW_MS
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Persistence and debounce
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How long a verdict stays on screen. Only a green `admit` clears itself; **every other verdict
 * stays until a human taps it** (F1: a red or amber card that vanishes after a few seconds is a
 * card the operator may never have read, and the queue keeps moving).
 */
export function verdictPersistence(
  verdict: ScanVerdict,
  options: { admitResumeMs?: number } = {}
): { autoDismissMs: number | null } {
  if (verdict.kind === "admit") return { autoDismissMs: options.admitResumeMs ?? ADMIT_RESUME_MS };
  return { autoDismissMs: null };
}

/**
 * Swallows the same code presented again within the window.
 *
 * **The window slides.** Every sighting refreshes it, so a QR held in front of the camera for ten
 * seconds is one scan, not one every 1.5 s — which, now that the phone's own queue answers a
 * rescan with "already in", would flip a green verdict to amber under the attendee's nose. The
 * code has to leave the frame for the whole window before it counts again.
 *
 * A different code is never swallowed, however soon it arrives. `reset()` is for explicit
 * operator intent — changing mode, "Scan again" — where a repeat is exactly what is wanted.
 */
export function createScanDebouncer(windowMs: number = SCAN_DEBOUNCE_MS) {
  let last: { key: string; at: number } | null = null;
  return {
    /** True if this sighting is a new scan and should be resolved. Always records the sighting. */
    accept(key: string, now: number): boolean {
      const repeat = last !== null && last.key === key && now - last.at < windowMs;
      last = { key, at: now };
      return !repeat;
    },
    /**
     * A sighting the caller is ignoring (a verdict is on screen). Keeps the *same* code
     * suppressed — the ticket just admitted, still held up — without recording a *different*
     * one, which would otherwise swallow the next person's QR the moment the card clears.
     */
    touch(key: string, now: number): void {
      if (last !== null && last.key === key) last = { key, at: now };
    },
    reset(): void {
      last = null;
    },
  };
}

export type ScanDebouncer = ReturnType<typeof createScanDebouncer>;

/** The debounce key. Typed input is keyed on the code it normalises to, so `ef-7qfyqq-01` ≡ `EF-7QFYQQ-01`. */
export function scanKey(input: ScanInput): string {
  return input.source === "qr" ? `qr:${input.payload.trim()}` : `typed:${normalizeScanInput(input.text).code}`;
}
