import { E164_PATTERN } from "@/lib/registration-forms";

/**
 * Split a stored E.164 number into what Omnly's API wants: `country_code` without the `+`, and
 * `mobile` as the national number.
 *
 * **India only, on purpose.** E.164 does not mark where the country calling code ends — `+1…`,
 * `+91…` and `+971…` are one, two and three digits — so splitting an arbitrary number correctly
 * needs the full ITU table, i.e. a phone-number library this repo does not carry. Guessing the
 * boundary sends a real message to a real stranger, or puts somebody's ticket link in it. So the
 * rule is strict instead: `+91` followed by a 10-digit mobile (leading 6–9). Anything else is
 * refused with a reason the outbox records, and that buyer still gets their email.
 *
 * Strict about the input shape too: this reads numbers the app already normalised
 * (`normalizeE164()`), so `98765 43210` or `+91-98765…` here means a caller skipped that step,
 * and silently repairing it would hide the bug.
 */

export const SUPPORTED_WHATSAPP_COUNTRY_CODES = ["91"] as const;

export type SupportedCountryCode = (typeof SUPPORTED_WHATSAPP_COUNTRY_CODES)[number];

export type SplitPhoneResult =
  | { ok: true; countryCode: SupportedCountryCode; mobile: string }
  | { ok: false; reason: "INVALID_PHONE" | "UNSUPPORTED_COUNTRY"; error: string };

const INDIA_MOBILE = /^\+91([6-9]\d{9})$/;

export function splitE164(e164: string): SplitPhoneResult {
  if (typeof e164 !== "string" || !E164_PATTERN.test(e164)) {
    return { ok: false, reason: "INVALID_PHONE", error: "not an E.164 phone number" };
  }
  if (!e164.startsWith("+91")) {
    return {
      ok: false,
      reason: "UNSUPPORTED_COUNTRY",
      error: "WhatsApp delivery is set up for Indian (+91) mobile numbers only",
    };
  }
  const match = INDIA_MOBILE.exec(e164);
  if (!match) {
    return {
      ok: false,
      reason: "INVALID_PHONE",
      error: "not an Indian mobile number (+91, then 10 digits starting 6–9)",
    };
  }
  return { ok: true, countryCode: "91", mobile: match[1] };
}
