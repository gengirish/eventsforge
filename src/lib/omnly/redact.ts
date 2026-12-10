/**
 * Strip secrets out of anything that may be logged, stored or returned.
 *
 * Omnly's documentation does not define its response bodies, so there is no way to rule out one
 * echoing the request back — including the Authorization value — and the raw body is written to
 * `NotificationLog.providerResponse`. Everything that leaves the client therefore goes through
 * here: response bodies, error strings, and any line the admin scripts print.
 *
 * Two independent passes, because either alone has a gap:
 *   1. **By value** — every known form of the key (raw, base64, URL-encoded) is replaced wherever it
 *      appears, at any depth, inside any string.
 *   2. **By key name** — a field called `authkey`, `authorization`, `token`, … is replaced whatever it
 *      holds, which catches a secret this process does not know (a rotated key, the webhook token).
 */

export const REDACTED = "[REDACTED]";

const SECRET_FIELD = /^(auth(orization|key|[-_]?key)?|api[-_]?key|access[-_]?token|token|secret|password)$/i;

/** Pieces of a secret shorter than this are not replaced — "a" would shred every string. */
const MIN_SECRET_LENGTH = 6;

/** Every form a key may take on the wire, longest first so no shorter form leaves a tail behind. */
export function secretVariants(secret: string | null | undefined): string[] {
  if (!secret) return [];
  const forms = new Set([
    secret,
    Buffer.from(secret, "utf8").toString("base64"),
    encodeURIComponent(secret),
  ]);
  return [...forms].filter((s) => s.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
}

export function redactText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join(REDACTED);
  }
  return out;
}

/** Deep copy of `value` with secrets removed. Never mutates its input. */
export function redactValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 20) return REDACTED;
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactText(k, secrets)] = SECRET_FIELD.test(k.replace(/\s+/g, "")) ? REDACTED : redactValue(v, secrets, depth + 1);
    }
    return out;
  }
  return value;
}
