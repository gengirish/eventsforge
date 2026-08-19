import crypto from "node:crypto";

/**
 * Ticket QR signing. BLUEPRINT.md §4.3, CLAUDE.md "Check-in".
 *
 * The payload is **signed, not encrypted**, and carries no PII:
 *
 *     {keyVersion}.{ticketId}.{HMAC-SHA256(keyVersion.ticketId)}
 *
 * A scanner at the door reads it, verifies the HMAC offline against a cached secret, and only
 * then hits the check-in endpoint. That is the whole reason it is signed rather than random:
 * a random token would require a round trip to establish that the code is even ours, and venue
 * wifi is reliably bad. An unsigned or wrongly-signed code is rejected without a network call.
 *
 * It carries no name, no email, no order reference — a QR photographed off someone's phone or
 * screen-shared in a group chat leaks nothing but an opaque id that is useless without the
 * secret. The bearer credential for the *wallet page* is `Ticket.token`, which is separate and
 * never appears in the QR.
 *
 * ── Why the version prefix ────────────────────────────────────────────────────
 *
 * Rotating `TICKET_SIGNING_SECRET` invalidates every QR ever issued — including the ones
 * already printed, screenshotted, and sitting in an attendee's photo roll for an event that is
 * tomorrow. That is an unacceptable operation to have no path through, so the payload names the
 * key that signed it and verification accepts any key still configured.
 *
 * `TICKET_SIGNING_SECRET` therefore accepts two shapes:
 *
 *     "abc123..."                    → one key, version "v1" (the plain form; what prod holds)
 *     "v2:newsecret,v1:oldsecret"    → a rotation in progress
 *
 * The **first** entry always signs; every entry verifies. A rotation is: prepend the new key,
 * deploy, wait for the last old QR to have been scanned, drop the old key. No flag day.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Keys
// ─────────────────────────────────────────────────────────────────────────────

export type SigningKey = { version: string; secret: string };

/** Version labels are part of the signed string, so they must not contain the separator. */
const VERSION_PATTERN = /^[A-Za-z0-9_-]+$/;
const DEFAULT_VERSION = "v1";

/**
 * Parsed from the environment on every call rather than cached at module load.
 *
 * Deliberate: the config helpers elsewhere in this codebase do the same, and a module-level
 * cache means a test that sets the variable after import silently reads the old value — which
 * is exactly how a signing test ends up asserting nothing.
 */
export function getSigningKeys(): SigningKey[] {
  const raw = process.env.TICKET_SIGNING_SECRET?.trim();
  if (!raw) return [];

  // Plain form: no `version:` prefix anywhere. Treat the whole string as the v1 secret so the
  // documented single-value configuration keeps working untouched.
  if (!raw.includes(":")) {
    return [{ version: DEFAULT_VERSION, secret: raw }];
  }

  const keys: SigningKey[] = [];
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const sep = entry.indexOf(":");
    if (sep <= 0) continue;

    const version = entry.slice(0, sep).trim();
    const secret = entry.slice(sep + 1).trim();
    if (!secret || !VERSION_PATTERN.test(version)) continue;
    if (keys.some((k) => k.version === version)) continue; // first wins
    keys.push({ version, secret });
  }
  return keys;
}

/** True when a QR can actually be signed. Checked before minting or rendering one. */
export function isTicketSigningConfigured(): boolean {
  return getSigningKeys().length > 0;
}

const SEPARATOR = ".";

// ─────────────────────────────────────────────────────────────────────────────
// Subjects — what the MAC actually covers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * There is **one signer in this codebase**, and it signs a *subject*, not a ticket id.
 *
 * A ticket QR and a meal-coupon QR are the same construction over different subjects:
 *
 *     ticket   {keyVersion}.{ticketId}.{HMAC(keyVersion.ticketId)}
 *     meal     {keyVersion}.meal:{couponId}.{HMAC(keyVersion.meal:couponId)}
 *
 * ── Why `meal:` is INSIDE the MAC ────────────────────────────────────────────
 *
 * If the namespace sat outside the signed portion — say `meal:` prepended to a payload signed
 * over the bare id — then stripping five characters would turn a meal coupon into a valid
 * ticket QR, and adding them would turn a ticket into a valid coupon. One dinner would become
 * one admission. The prefix is part of the string fed to HMAC, so a payload signed as a coupon
 * verifies as *nothing else*: change the subject by one byte and the digest no longer matches.
 *
 * ── Why one function and not two ─────────────────────────────────────────────
 *
 * CLAUDE.md lists the handful of things in this repo that have exactly one definition, and
 * `manifestHmacFor()` is on that list because a second copy of a *truncated* digest already
 * refused every genuine ticket at a real door. A second copy of the HMAC itself would be worse:
 * a drift in the string fed to `update()` is invisible until a counter rejects live coupons, and
 * both halves of it would look correct in isolation. So `digest()` below is the only place a
 * `createHmac` for a QR exists, and every namespace reaches it through `signSubject()`.
 */

/** The one namespace that is not the default. Exported so no caller re-types the literal. */
export const MEAL_SUBJECT_PREFIX = "meal:";

export type QrSubjectKind = "ticket" | "meal";

/**
 * Namespaced kinds and their prefixes. `ticket` is deliberately absent: its subject is the bare
 * id, which is what keeps every QR issued before meal coupons existed byte-identical.
 */
const NAMESPACES: ReadonlyArray<{ kind: Exclude<QrSubjectKind, "ticket">; prefix: string }> = [
  { kind: "meal", prefix: MEAL_SUBJECT_PREFIX },
];

/**
 * Ids that may be signed.
 *
 * Two characters are forbidden and each closes a real hole:
 *
 * - `.` is the payload separator. An id containing one produces a four-part payload that
 *   `verifySignedSubject()` reads as MALFORMED — a QR that could never be scanned.
 * - `:` is the namespace terminator. Signing a *ticket* whose id happened to be `meal:abc`
 *   would emit bytes indistinguishable from a genuine coupon for `abc`. Refusing at signing
 *   time means the confusion cannot be created, rather than merely detected later.
 *
 * Every id in this system is a cuid or the app-side `c{base36}{hex}` from `checkout.ts`, so this
 * rejects nothing real. It returns `false` rather than throwing because its callers are the
 * degrade-to-null kind.
 */
export function isSignableId(id: string): boolean {
  return typeof id === "string" && id.length > 0 && !id.includes(SEPARATOR) && !id.includes(":");
}

/** The exact string the MAC covers, for a given namespace. */
export function subjectFor(kind: QrSubjectKind, id: string): string {
  const ns = NAMESPACES.find((n) => n.kind === kind);
  return ns ? `${ns.prefix}${id}` : id;
}

/**
 * Split a verified subject back into its namespace and id.
 *
 * Only ever called on a subject whose signature already verified — the namespace is inside the
 * MAC, so reading it off an unverified string would be reading attacker-controlled bytes.
 */
export function classifySubject(subject: string): { kind: QrSubjectKind; id: string } {
  for (const ns of NAMESPACES) {
    if (subject.startsWith(ns.prefix)) {
      return { kind: ns.kind, id: subject.slice(ns.prefix.length) };
    }
  }
  return { kind: "ticket", id: subject };
}

// ─────────────────────────────────────────────────────────────────────────────
// Sign / verify
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The signed string includes the version *and* the namespace, so a payload cannot be
 * re-labelled as having been signed by a different key, or as being a different kind of thing,
 * and replayed against either.
 */
function digest(key: SigningKey, subject: string): string {
  return crypto
    .createHmac("sha256", key.secret)
    .update(`${key.version}${SEPARATOR}${subject}`, "utf8")
    .digest("base64url");
}

/** Constant-time, and never throws on a malformed candidate. */
function digestsMatch(expected: string, candidate: string): boolean {
  if (typeof candidate !== "string" || candidate.length !== expected.length) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Sign an arbitrary subject. **The single producer of a QR payload in this codebase.**
 *
 * `null` rather than a throw, for the reason `signTicketQr()` gives below. Callers that own a
 * namespace (`signTicketQr`, `signMealCouponQr`) wrap this; nothing else should call it
 * directly, because a caller that composes its own subject string has just become a second
 * definition of the namespace rules.
 */
export function signSubject(subject: string): string | null {
  if (!subject) return null;
  const [key] = getSigningKeys();
  if (!key) return null;
  return `${key.version}${SEPARATOR}${subject}${SEPARATOR}${digest(key, subject)}`;
}

export type SubjectVerifyResult =
  | { ok: true; subject: string; keyVersion: string }
  | { ok: false; reason: "NOT_CONFIGURED" | "MALFORMED" | "UNKNOWN_KEY_VERSION" | "BAD_SIGNATURE" };

/**
 * Verify a scanned payload and recover its subject — signature first, meaning second.
 *
 * The namespace is *not* inspected here. A caller asks "is this mine?" only after the MAC has
 * proved the bytes are ours, which is what keeps `WRONG_TYPE` an honest statement about a
 * genuine credential rather than a claim about an unverified string.
 */
export function verifySignedSubject(payload: string): SubjectVerifyResult {
  const keys = getSigningKeys();
  if (keys.length === 0) return { ok: false, reason: "NOT_CONFIGURED" };
  if (typeof payload !== "string") return { ok: false, reason: "MALFORMED" };

  const parts = payload.trim().split(SEPARATOR);
  if (parts.length !== 3) return { ok: false, reason: "MALFORMED" };

  const [version, subject, signature] = parts;
  if (!version || !subject || !signature) return { ok: false, reason: "MALFORMED" };

  const key = keys.find((k) => k.version === version);
  if (!key) return { ok: false, reason: "UNKNOWN_KEY_VERSION" };

  if (!digestsMatch(digest(key, subject), signature)) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }

  return { ok: true, subject, keyVersion: version };
}

/**
 * The QR payload for a ticket, or `null` when no signing key is configured.
 *
 * `null` rather than a throw: the app is expected to boot and serve public pages with every
 * integration unset, and a missing secret must degrade to "no QR shown" rather than a 500 on
 * an attendee's ticket page.
 *
 * **Byte-identical to what it emitted before meal coupons existed.** A ticket's subject is its
 * bare id, so the string handed to `digest()` is still `{version}.{ticketId}`, and every QR
 * already printed, screenshotted or sitting in an inbox still verifies.
 */
export function signTicketQr(ticketId: string): string | null {
  if (!isSignableId(ticketId)) return null;
  return signSubject(subjectFor("ticket", ticketId));
}

export type QrVerifyResult =
  | { ok: true; ticketId: string; keyVersion: string }
  | {
      ok: false;
      reason:
        | "NOT_CONFIGURED"
        | "MALFORMED"
        | "UNKNOWN_KEY_VERSION"
        | "BAD_SIGNATURE"
        | "WRONG_TYPE";
    };

/**
 * Verify a scanned payload and recover the ticket id.
 *
 * Returns a discriminated result rather than throwing, because every caller is holding
 * arbitrary bytes off a camera: a smudged code, a QR from a different product, or a
 * deliberately forged one all have to become a polite refusal on the scanner screen, never an
 * exception that becomes a 500.
 *
 * The reasons are distinguishable on purpose — `UNKNOWN_KEY_VERSION` after a rotation means
 * "this ticket is real but its key was retired", which is a very different thing to tell a
 * person at the door than "this code is not ours".
 *
 * `WRONG_TYPE` is the newest of them and the one with teeth. A **meal coupon** is signed by the
 * same key over a namespaced subject, so its digest verifies here. Without this check the
 * function would answer `ok: true` with `ticketId: "meal:…"` — an id no `Ticket` row has, which
 * the check-in route refuses as "this code is not valid", telling someone holding a genuine
 * dinner coupon that they are carrying a forgery. Distinct from `BAD_SIGNATURE` for exactly
 * that reason: one is an operator in the wrong mode, the other is an attack.
 */
export function verifyTicketQr(payload: string): QrVerifyResult {
  const verified = verifySignedSubject(payload);
  if (!verified.ok) return verified;

  const { kind, id } = classifySubject(verified.subject);
  if (kind !== "ticket") return { ok: false, reason: "WRONG_TYPE" };

  return { ok: true, ticketId: id, keyVersion: verified.keyVersion };
}

/**
 * ~144 bits of the full base64url SHA-256 digest — enough to make a forged entry infeasible
 * while keeping the per-ticket manifest payload small (PLAN-REFUNDS-SCANNER.md S3's size note).
 */
export const MANIFEST_HMAC_CHARS = 24;

/**
 * The truncation itself, factored out so every manifest producer — tickets and meal coupons
 * alike — cuts at the same character.
 *
 * The manifest ships 24 chars and a QR carries the full 43. A client that compares them with
 * `!==` refuses every genuine credential, which is not hypothetical: it happened at a real door,
 * and the unit test stayed green because its fixture used the same string on both sides. One
 * truncation, one length constant, one place to read when that comparison is written again.
 */
export function truncateQrHmac(payload: string | null, expectedVersion: string): string {
  // Unreachable when a key is configured, but fail loudly rather than emit a blank hmac.
  if (!payload) throw new Error("Ticket signing key vanished mid-request");
  const parts = payload.split(SEPARATOR);
  const hmac = parts[2];
  if (parts[0] !== expectedVersion || !hmac) {
    throw new Error("Ticket signing produced an unexpected payload shape");
  }
  return hmac.slice(0, MANIFEST_HMAC_CHARS);
}

/**
 * The per-ticket match key carried in a scanner manifest.
 *
 * **One definition, deliberately.** The manifest ships this truncated digest and a QR carries
 * the full 43-char one; the scanner compares a prefix. That asymmetry already shipped broken
 * once — the client compared the two with `!==` and refused every genuine ticket at a real door,
 * while its unit test stayed green on a fixture that used the same string on both sides.
 *
 * Now that the delta endpoint also emits manifest entries (for renames after a ticket transfer),
 * there are two producers of this value. If they ever disagreed by a character, a transferred
 * ticket would stop matching offline — the same failure, found at the same place, on the one
 * attendee least able to explain it. So neither route computes it itself.
 *
 * `manifestHmacForMeal()` in `src/lib/meal-coupons.ts` is its counterpart for a food counter,
 * and it shares this function's truncation rather than copying it.
 */
export function manifestHmacFor(ticketId: string, expectedVersion: string): string {
  return truncateQrHmac(signTicketQr(ticketId), expectedVersion);
}
