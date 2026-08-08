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

// ─────────────────────────────────────────────────────────────────────────────
// Sign / verify
// ─────────────────────────────────────────────────────────────────────────────

const SEPARATOR = ".";

/**
 * The signed string includes the version, so a payload cannot be re-labelled as having been
 * signed by a different key and replayed against it.
 */
function digest(key: SigningKey, ticketId: string): string {
  return crypto
    .createHmac("sha256", key.secret)
    .update(`${key.version}${SEPARATOR}${ticketId}`, "utf8")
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
 * The QR payload for a ticket, or `null` when no signing key is configured.
 *
 * `null` rather than a throw: the app is expected to boot and serve public pages with every
 * integration unset, and a missing secret must degrade to "no QR shown" rather than a 500 on
 * an attendee's ticket page.
 */
export function signTicketQr(ticketId: string): string | null {
  if (!ticketId) return null;
  const [key] = getSigningKeys();
  if (!key) return null;
  return `${key.version}${SEPARATOR}${ticketId}${SEPARATOR}${digest(key, ticketId)}`;
}

export type QrVerifyResult =
  | { ok: true; ticketId: string; keyVersion: string }
  | { ok: false; reason: "NOT_CONFIGURED" | "MALFORMED" | "UNKNOWN_KEY_VERSION" | "BAD_SIGNATURE" };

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
 */
export function verifyTicketQr(payload: string): QrVerifyResult {
  const keys = getSigningKeys();
  if (keys.length === 0) return { ok: false, reason: "NOT_CONFIGURED" };
  if (typeof payload !== "string") return { ok: false, reason: "MALFORMED" };

  const parts = payload.trim().split(SEPARATOR);
  if (parts.length !== 3) return { ok: false, reason: "MALFORMED" };

  const [version, ticketId, signature] = parts;
  if (!version || !ticketId || !signature) return { ok: false, reason: "MALFORMED" };

  const key = keys.find((k) => k.version === version);
  if (!key) return { ok: false, reason: "UNKNOWN_KEY_VERSION" };

  if (!digestsMatch(digest(key, ticketId), signature)) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }

  return { ok: true, ticketId, keyVersion: version };
}

/**
 * ~144 bits of the full base64url SHA-256 digest — enough to make a forged entry infeasible
 * while keeping the per-ticket manifest payload small (PLAN-REFUNDS-SCANNER.md S3's size note).
 */
export const MANIFEST_HMAC_CHARS = 24;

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
 */
export function manifestHmacFor(ticketId: string, expectedVersion: string): string {
  const signed = signTicketQr(ticketId);
  // Unreachable when a key is configured, but fail loudly rather than emit a blank hmac.
  if (!signed) throw new Error("Ticket signing key vanished mid-request");
  const parts = signed.split(".");
  const hmac = parts[2];
  if (parts[0] !== expectedVersion || !hmac) {
    throw new Error("Ticket signing produced an unexpected payload shape");
  }
  return hmac.slice(0, MANIFEST_HMAC_CHARS);
}
