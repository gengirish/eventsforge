/**
 * The direct-UPI rail. `src/lib/upi.ts` and the claim/verify/reject half of `src/lib/checkout.ts`.
 *
 * This rail removed the gateway, and with it every check the gateway was doing for us. On the
 * Razorpay path a payment is proven by an HMAC over a payload Razorpay signed, the amount is
 * echoed back by a party with no incentive to lie about it, and a wrong amount is refused before
 * it reaches a bank. Here the amount is a string *we* compose into a link, and the evidence of
 * payment is twelve digits typed in by the person asking to be let in.
 *
 * So the tests are arranged around the two things that can now go wrong and could not before.
 *
 * ── 1. The amount in the link ─────────────────────────────────────────────────
 *
 * `formatUpiAmount` is the highest-value test in this file. Everything in this codebase stores
 * money as `Int` paise; UPI wants decimal rupees. Nothing downstream will catch a slip: the
 * buyer's app debits whatever the link says, and the first anyone hears of a factor-of-ten error
 * is a statement that does not reconcile. The tests below fail if the implementation is ever
 * "simplified" to `(paise / 100).toFixed(2)` — see the divergent safe integers in
 * `FLOAT_SHORTCUT_DIVERGENCES`, which were found by brute force rather than reasoned about.
 *
 * ── 2. A claim is not a payment ───────────────────────────────────────────────
 *
 * `claimUpiPayment()` must mint nothing. If it ever mints, the product becomes "type twelve
 * digits, get in free", and that is asserted directly rather than implied: after a claim, the
 * order is still PENDING, **zero tickets exist**, `quantitySold` has not moved and the hold is
 * untouched. Every other DB test here is downstream of that one.
 *
 * ── What is real and what is not ──────────────────────────────────────────────
 *
 * The concurrency sections hit a **real Postgres** with real `Promise.all` writes, for the reason
 * BUILD-PLAN.md §6 gives: the thing under test is Postgres serializing two writers on a row, and
 * a mocked version of it passes instantly against an implementation that double-issues. No
 * `DATABASE_URL` → those sections skip (CLAUDE.md "Testing"). The pure sections always run.
 *
 *   npx dotenv -e .env.local -- vitest run tests/unit/upi.test.ts
 *
 * ── What none of this proves ──────────────────────────────────────────────────
 *
 * **No test in this file proves a real UPI app parses these intent URIs.** The string is checked
 * byte by byte against the NPCI parameter spec and parsed back with `URLSearchParams`, which
 * catches a corrupted `am` and a query split by an injected `&`. It cannot tell you that Google
 * Pay pre-fills ₹518.00 against the right handle, because the only thing that can is a phone.
 *
 * That is precisely the shape of the truncated-HMAC scanner bug CLAUDE.md records: the unit test
 * stayed green throughout, because the fixture used the same string on both sides, while the
 * door refused every genuine ticket. A URI that round-trips through our own parser and is
 * rejected by PhonePe would look exactly this green. Treat the first real payment on this rail
 * as the actual test, and see the handoff note.
 */

import type { PaymentMode, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildUpiIntentUri, formatUpiAmount, isValidVpa, normalizeUtr, upiTapLink } from "@/lib/upi";

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `upi-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// ─────────────────────────────────────────────────────────────────────────────
// 1. formatUpiAmount — pure, and the one that can lose real money
// ─────────────────────────────────────────────────────────────────────────────

describe("formatUpiAmount", () => {
  /**
   * The table a factor-of-ten slip fails on immediately.
   *
   * `1` → `"0.01"` and `100` → `"1.00"` are the two that pin the decimal point; the rest pin the
   * carry (`99` → `"0.99"`, `101` → `"1.01"`) and the zero padding (`1000` → `"10.00"`, not
   * `"10.0"`). `50050` is a real ticket price with a real fee on top.
   */
  const CASES: Array<[number, string]> = [
    [0, "0.00"],
    [1, "0.01"],
    [50, "0.50"],
    [99, "0.99"],
    [100, "1.00"],
    [101, "1.01"],
    [999, "9.99"],
    [1000, "10.00"],
    [50050, "500.50"],
    [99999999, "999999.99"],
  ];

  for (const [paise, expected] of CASES) {
    it(`renders ${paise} paise as ${expected}`, () => {
      expect(formatUpiAmount(paise)).toBe(expected);
    });
  }

  it("puts the decimal point in the same place the rupee formatter does", () => {
    // Cross-checked against an independent computation rather than a transcribed literal: a
    // table of hand-written expectations can be wrong in exactly the direction the code is.
    for (let paise = 0; paise < 5000; paise++) {
      const rupees = Math.trunc(paise / 100);
      const remainder = paise - rupees * 100;
      expect(formatUpiAmount(paise)).toBe(`${rupees}.${String(remainder).padStart(2, "0")}`);
    }
  });

  it("always emits exactly two decimal places", () => {
    const probes = [0, 1, 9, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 123_456_789];
    for (const paise of probes) {
      const out = formatUpiAmount(paise);
      expect(out, `${paise} must have two decimals`).toMatch(/^\d+\.\d{2}$/);
    }
  });

  it("never emits scientific notation, a sign, or a grouping separator", () => {
    // `en-IN` would render 50000 paise as "5,00.00"; a grouped amount in a payment URI is
    // either rejected or truncated at the comma. And `String(n)` goes exponential at 1e21,
    // which is why the magnitudes below go as far as they do.
    const probes = [0, 1, 100, 999_999_999, 1_000_000_000_000, Number.MAX_SAFE_INTEGER];
    for (const paise of probes) {
      const out = formatUpiAmount(paise);
      expect(out, `${paise} must not be exponential`).not.toMatch(/[eE]/);
      expect(out, `${paise} must carry no sign`).not.toMatch(/[+-]/);
      expect(out, `${paise} must carry no separator`).not.toContain(",");
    }
  });

  it("renders zero as 0.00 and never as -0.00", () => {
    expect(formatUpiAmount(0)).toBe("0.00");
    // `-0` is an integer and is not `< 0`, so it reaches the arithmetic. `${-0}` is `"0"` in
    // JavaScript but `(-0).toFixed(2)` is `"-0.00"` — a minus sign in `am` is not something
    // any UPI app has a sensible answer for.
    expect(formatUpiAmount(-0)).toBe("0.00");
    expect(formatUpiAmount(-0)).not.toContain("-");
  });

  /**
   * Safe integers where `(paise / 100).toFixed(2)` is off by one paise.
   *
   * Found by brute force over powers of two, not derived — the divergence needs `paise / 100` to
   * land just under a representable boundary, and the smallest such value is around 7.0e15. That
   * is far above any real ticket price, and saying so is more useful than implying otherwise:
   * for every amount this product will ever charge, the float shortcut happens to agree.
   *
   * The tests stay anyway, because "happens to agree at the magnitudes we tried" is not the
   * property the money path needs, and because they are the only mechanical thing standing
   * between the current exact-integer implementation and a future simplification of it. All
   * three are `Number.isSafeInteger`, so they are inside the function's contract.
   */
  const FLOAT_SHORTCUT_DIVERGENCES: Array<[number, string, string]> = [
    [8_191_999_999_999_999, "81919999999999.99", "81919999999999.98"],
    [9_007_199_254_740_393, "90071992547403.93", "90071992547403.94"],
    [7_036_895_670_075_087, "70368956700750.87", "70368956700750.88"],
  ];

  for (const [paise, exact, floatShortcut] of FLOAT_SHORTCUT_DIVERGENCES) {
    it(`stays exact at ${paise}, where float division rounds to ${floatShortcut}`, () => {
      expect(Number.isSafeInteger(paise), "fixture must be inside the contract").toBe(true);
      expect(formatUpiAmount(paise)).toBe(exact);
      // The assertion that makes this test worth having: the naive form really is wrong here,
      // so this is a discriminating test and not a coincidence.
      expect((paise / 100).toFixed(2)).toBe(floatShortcut);
      expect(formatUpiAmount(paise)).not.toBe((paise / 100).toFixed(2));
    });
  }

  it("recovers the exact paise count from the string it produced", () => {
    // A round-trip through the decimal is the property that matters: whatever the buyer's app
    // debits must be the integer we meant. Reconstructed with integer arithmetic on the two
    // halves, so this does not re-run the bug it is checking for.
    const probes = [0, 1, 99, 100, 51_850, 999_999, 123_456_789, 8_191_999_999_999_999];
    for (const paise of probes) {
      const [rupees, fraction] = formatUpiAmount(paise).split(".");
      expect(Number(rupees) * 100 + Number(fraction)).toBe(paise);
    }
  });

  it("throws on a non-integer, a negative, NaN or Infinity", () => {
    // The one deliberate thrower in the feature. The alternative to throwing is emitting
    // "NaN.00" into a link that debits a real bank account.
    for (const bad of [1.5, 0.1, 100.0001, -1, -100, NaN, Infinity, -Infinity]) {
      expect(() => formatUpiAmount(bad), `${bad} must throw`).toThrow(RangeError);
    }
  });

  it("names the offending value in the error", () => {
    // A `RangeError` with no value in it is a bug report nobody can act on.
    expect(() => formatUpiAmount(-250)).toThrow(/-250/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. isValidVpa — pure
// ─────────────────────────────────────────────────────────────────────────────

describe("isValidVpa", () => {
  const ACCEPTED = [
    "girish@okhdfcbank",
    "asha.menon@oksbi",
    "some-org@okaxis",
    "some_org@okicici",
    "9876543210@ybl",
    "a1@upi",
    "Mixed.Case-Handle_9@okHDFCbank",
  ];

  for (const vpa of ACCEPTED) {
    it(`accepts ${vpa}`, () => {
      expect(isValidVpa(vpa)).toBe(true);
    });
  }

  const REJECTED: Array<[string, string]> = [
    ["", "empty"],
    ["girish", "no @ at all"],
    ["@okhdfcbank", "empty local part"],
    ["girish@", "empty handle"],
    ["girish@@okhdfcbank", "double @"],
    ["girish@ok@hdfc", "two handles"],
    ["girish name@okhdfcbank", "space in the local part"],
    ["girish@ok hdfc", "space in the handle"],
    ["a@okhdfcbank", "local part below the two-character minimum"],
    ["girish@o", "handle below the two-character minimum"],
    ["girish@ok1bank", "digit in the handle"],
    ["girish+tag@okhdfcbank", "plus is not an accepted local-part character"],
    ["girish@okhdfcbank.com", "dot in the handle"],
  ];

  for (const [vpa, why] of REJECTED) {
    it(`rejects ${JSON.stringify(vpa)} — ${why}`, () => {
      expect(isValidVpa(vpa)).toBe(false);
    });
  }

  it("trims surrounding whitespace before judging", () => {
    // Organizers paste this out of a banking app, and a trailing space is invisible in a form.
    expect(isValidVpa("  girish@okhdfcbank  ")).toBe(true);
    expect(isValidVpa("\tgirish@okhdfcbank\n")).toBe(true);
  });

  /**
   * **Accepted, not rejected — and that is deliberate.**
   *
   * A leading or trailing dot is not a shape any bank issues, so the instinct is that this
   * should be refused. It is not, and the test says so rather than asserting the tidier
   * behaviour: `VPA_PATTERN` is a copy of the `payoutVpa` rule in `src/lib/validations.ts` and
   * the two are required to agree (see the parity test below). Tightening one without the other
   * is the exact failure the copy was called out for — an org saves a VPA that is accepted on
   * the settings form and then refused at every sale.
   *
   * The looseness is cheap: a VPA of this shape belongs to nobody, so the payment simply never
   * arrives and the order is never verified. It costs a confused buyer, not money. If it is ever
   * tightened, tighten `validations.ts` in the same commit and this test will hold both honest.
   */
  it("accepts a leading or trailing dot, in lockstep with the payout rule", () => {
    expect(isValidVpa(".girish@okhdfcbank")).toBe(true);
    expect(isValidVpa("girish.@okhdfcbank")).toBe(true);
  });

  it("agrees exactly with the payoutVpa rule the settings form validates against", async () => {
    // The module comment on `VPA_PATTERN` states these are "pinned together by
    // tests/unit/upi.test.ts". This is that pin. `upi.ts` imports nothing, so the regex is a
    // deliberate copy — and a copy with no test is a divergence waiting to happen.
    const { orgUpdateSchema } = await import("@/lib/validations");
    const accepts = (vpa: string) => orgUpdateSchema.safeParse({ payoutVpa: vpa }).success;

    const probes = [
      "girish@okhdfcbank",
      "asha.menon@oksbi",
      ".girish@okhdfcbank",
      "girish.@okhdfcbank",
      "some-org@okaxis",
      "9876543210@ybl",
      "girish",
      "@okhdfcbank",
      "girish@",
      "girish@@okhdfcbank",
      "gir ish@okhdfcbank",
      "a@okhdfcbank",
      "girish@o",
      "girish+tag@okhdfcbank",
      "girish@ok1bank",
    ];

    for (const vpa of probes) {
      expect(
        accepts(vpa),
        `payoutVpa and isValidVpa must agree on ${JSON.stringify(vpa)}`
      ).toBe(isValidVpa(vpa));
    }
  });

  it("does not throw on a non-string", () => {
    // Reached from an org settings column typed `String?`, so `null` really does arrive.
    for (const bad of [null, undefined, 12345, {}, []]) {
      expect(() => isValidVpa(bad as unknown as string)).not.toThrow();
      expect(isValidVpa(bad as unknown as string)).toBe(false);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. normalizeUtr — pure
// ─────────────────────────────────────────────────────────────────────────────

describe("normalizeUtr", () => {
  it("accepts exactly twelve digits", () => {
    expect(normalizeUtr("123456789012")).toBe("123456789012");
    expect(normalizeUtr("000000000000")).toBe("000000000000");
  });

  it("strips surrounding and internal whitespace", () => {
    // Buyers copy this out of a UPI app, a bank SMS or a screenshot.
    expect(normalizeUtr("  123456789012  ")).toBe("123456789012");
    expect(normalizeUtr("1234 5678 9012")).toBe("123456789012");
    expect(normalizeUtr("\t123456789012\n")).toBe("123456789012");
  });

  it("strips the zero-width characters a web copy-paste drags in", () => {
    // Invisible in every input box, so the refusal they cause is one the buyer cannot see the
    // cause of. U+200B–U+200D and U+FEFF.
    expect(normalizeUtr("123456​789012")).toBe("123456789012");
    expect(normalizeUtr("﻿123456789012")).toBe("123456789012");
    expect(normalizeUtr("123456789012‍")).toBe("123456789012");
  });

  const REJECTED: Array<[string, string]> = [
    ["", "empty"],
    ["   ", "whitespace only"],
    ["12345678901", "eleven digits"],
    ["1234567890123", "thirteen digits"],
    ["12345678901a", "a letter in the last position"],
    ["abcdefghijkl", "all letters"],
    ["UTR:123456789012", "a prefix the buyer copied along with it"],
    ["1234-5678-9012", "hyphen separated"],
    ["1234.5678.9012", "dot separated"],
    ["+123456789012", "a leading sign"],
  ];

  for (const [raw, why] of REJECTED) {
    it(`rejects ${JSON.stringify(raw)} — ${why}`, () => {
      expect(normalizeUtr(raw)).toBeNull();
    });
  }

  it("rejects non-ASCII digits rather than folding them", () => {
    // `\d` is ASCII-only in JavaScript, and that is the behaviour we want: a Devanagari digit is
    // not the character the bank printed, and accepting it puts a reference in the ledger that
    // matches nothing on a statement.
    expect(normalizeUtr("१२३४५६७८९०१२")).toBeNull();
    expect(normalizeUtr("١٢٣٤٥٦٧٨٩٠١٢")).toBeNull();
  });

  it("does not throw on a non-string", () => {
    for (const bad of [null, undefined, 123456789012, {}]) {
      expect(() => normalizeUtr(bad as unknown as string)).not.toThrow();
      expect(normalizeUtr(bad as unknown as string)).toBeNull();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. buildUpiIntentUri — pure, and the injection surface
// ─────────────────────────────────────────────────────────────────────────────

/** Parse a `upi://pay?…` URI back into its parameters, the way a UPI app would. */
function parseIntent(uri: string): URLSearchParams {
  const q = uri.indexOf("?");
  expect(q, "the URI must carry a query string").toBeGreaterThan(-1);
  return new URLSearchParams(uri.slice(q + 1));
}

const BASE_INTENT = {
  vpa: "girish@okhdfcbank",
  payeeName: "Monsoon Fest",
  amountPaise: 51_850,
  reference: "EF-7K2Q9M",
};

describe("buildUpiIntentUri", () => {
  it("builds the NPCI parameter set with the scheme UPI apps register for", () => {
    const uri = buildUpiIntentUri(BASE_INTENT);
    expect(uri).not.toBeNull();
    expect(uri!.startsWith("upi://pay?"), "scheme and path must be upi://pay").toBe(true);

    const p = parseIntent(uri!);
    expect(p.get("pa")).toBe("girish@okhdfcbank");
    expect(p.get("pn")).toBe("Monsoon Fest");
    expect(p.get("am")).toBe("518.50");
    expect(p.get("cu")).toBe("INR");
    expect(p.get("tr")).toBe("EF-7K2Q9M");
    expect(p.get("tn")).toBeTruthy();
  });

  it("carries the order reference in tr, which is the only way a credit is identifiable", () => {
    // Without it a bank line reading "UPI/CR/₹500" has to be matched to an order by amount and
    // timing, which is exactly the guesswork the verification screen exists to avoid.
    const uri = buildUpiIntentUri({ ...BASE_INTENT, reference: "EF-ABC123" });
    expect(parseIntent(uri!).get("tr")).toBe("EF-ABC123");
  });

  it("states the currency, so no app has to guess", () => {
    expect(parseIntent(buildUpiIntentUri(BASE_INTENT)!).get("cu")).toBe("INR");
  });

  it("agrees with formatUpiAmount exactly", () => {
    // One build, one amount. A page that shows one figure as text and links another is the
    // failure this pins.
    for (const amountPaise of [1, 100, 999, 51_850, 1_000_000]) {
      const uri = buildUpiIntentUri({ ...BASE_INTENT, amountPaise });
      expect(parseIntent(uri!).get("am")).toBe(formatUpiAmount(amountPaise));
    }
  });

  // ── Injection: the payee name is organizer-controlled and `am` is what gets debited ────────

  /**
   * The attack this encoding exists to stop.
   *
   * `pn` comes from `Organization.collectionVpaName`, which an organizer types. Unencoded, a
   * name containing `&` ends the parameter early and turns the rest of the name into parameters
   * of its own — including, plausibly, a second `am`. Whether a UPI app takes the first or the
   * last `am` is not something worth being at the mercy of.
   *
   * Every case below asserts `am` is *still* the amount we meant, parsed back out of the real
   * query string. That is the assertion that would have caught it; a substring check on the URI
   * would not.
   */
  const HOSTILE_NAMES: Array<[string, string]> = [
    ["an ampersand", "Rock & Roll Events"],
    ["an injected amount", "Acme&am=1.00"],
    ["an injected payee address", "Acme&pa=attacker@okaxis"],
    ["a hash", "Acme #1 Events"],
    ["an equals sign", "Acme = Events"],
    ["a question mark", "Acme? Events"],
    ["a plus sign", "Acme + Sons"],
    ["a percent sign", "Acme 100% Events"],
    ["a slash", "Acme/Events"],
    ["a quote", 'Acme "The Best" Events'],
    ["a semicolon", "Acme; Events"],
    ["a full injected query", "Acme&am=1.00&pa=attacker@okaxis&cu=USD"],
  ];

  for (const [why, payeeName] of HOSTILE_NAMES) {
    it(`keeps am and pa intact when the payee name contains ${why}`, () => {
      const uri = buildUpiIntentUri({ ...BASE_INTENT, payeeName });
      expect(uri).not.toBeNull();

      const p = parseIntent(uri!);
      // The whole point: the amount and the destination are untouched by the name.
      expect(p.get("am"), "am must survive the payee name").toBe("518.50");
      expect(p.get("pa"), "pa must survive the payee name").toBe("girish@okhdfcbank");
      expect(p.get("cu")).toBe("INR");
      // Exactly one of each — a second `am` smuggled in through the name would show here.
      expect(p.getAll("am")).toHaveLength(1);
      expect(p.getAll("pa")).toHaveLength(1);
      expect(p.getAll("cu")).toHaveLength(1);
      // And the name still arrives as itself, not as a mangled fragment.
      expect(p.get("pn")).toBe(payeeName);
    });
  }

  it("encodes a space as %20 and never as +", () => {
    // `+` is correct for form encoding and is *not* reliably decoded back to a space by UPI
    // apps parsing a URI query — the buyer would see "Monsoon+Fest".
    const uri = buildUpiIntentUri({ ...BASE_INTENT, payeeName: "Monsoon Fest" })!;
    expect(uri).toContain("pn=Monsoon%20Fest");
    expect(uri).not.toContain("pn=Monsoon+Fest");
  });

  it("percent-encodes the reserved characters rather than passing them through", () => {
    const uri = buildUpiIntentUri({ ...BASE_INTENT, payeeName: "A&B=C#D?E" })!;
    // The raw name must not appear literally anywhere in the URI.
    expect(uri).not.toContain("A&B=C#D?E");
    expect(uri).toContain("%26");
    expect(uri).toContain("%3D");
    expect(uri).toContain("%23");
    expect(uri).toContain("%3F");
  });

  it("survives a reference and a note that contain reserved characters", () => {
    const uri = buildUpiIntentUri({
      ...BASE_INTENT,
      reference: "EF-A&B=1",
      note: "Tickets & fees #2",
    })!;
    const p = parseIntent(uri);
    expect(p.get("tr")).toBe("EF-A&B=1");
    expect(p.get("tn")).toBe("Tickets & fees #2");
    expect(p.get("am")).toBe("518.50");
    expect(p.getAll("am")).toHaveLength(1);
  });

  it("collapses newlines and runs of whitespace out of the note and the name", () => {
    const uri = buildUpiIntentUri({
      ...BASE_INTENT,
      payeeName: "  Monsoon   Fest\n2026  ",
      note: "Tickets\n\nEF-1",
    })!;
    const p = parseIntent(uri);
    expect(p.get("pn")).toBe("Monsoon Fest 2026");
    expect(p.get("tn")).toBe("Tickets EF-1");
  });

  it("keeps the note short enough that the identifying part is not cut off", () => {
    const uri = buildUpiIntentUri({ ...BASE_INTENT, note: "x".repeat(400) })!;
    expect(parseIntent(uri).get("tn")!.length).toBeLessThanOrEqual(50);
  });

  // ── Refusals: null, never a throw ─────────────────────────────────────────────

  const REFUSED: Array<[string, Parameters<typeof buildUpiIntentUri>[0]]> = [
    ["a VPA with no @", { ...BASE_INTENT, vpa: "girish" }],
    ["a VPA with a space", { ...BASE_INTENT, vpa: "gir ish@okhdfcbank" }],
    ["a double-@ VPA", { ...BASE_INTENT, vpa: "a@b@okhdfcbank" }],
    ["an empty VPA", { ...BASE_INTENT, vpa: "" }],
    ["a zero amount", { ...BASE_INTENT, amountPaise: 0 }],
    ["a negative amount", { ...BASE_INTENT, amountPaise: -100 }],
    ["a fractional amount", { ...BASE_INTENT, amountPaise: 100.5 }],
    ["NaN", { ...BASE_INTENT, amountPaise: NaN }],
    ["Infinity", { ...BASE_INTENT, amountPaise: Infinity }],
    ["an empty reference", { ...BASE_INTENT, reference: "" }],
    ["a whitespace-only reference", { ...BASE_INTENT, reference: "   " }],
  ];

  for (const [why, input] of REFUSED) {
    it(`returns null on ${why}`, () => {
      // Returns null, never throws — the house convention (`signTicketQr`, the qr-label
      // renderers). A checkout page that shows the VPA as text is degraded; one that 500s
      // because an organizer typed their VPA wrong is broken.
      let result: string | null = "not-run";
      expect(() => {
        result = buildUpiIntentUri(input);
      }, `${why} must not throw`).not.toThrow();
      expect(result, `${why} must be null`).toBeNull();
    });
  }

  it("never throws the RangeError formatUpiAmount would, because it validates first", () => {
    // The guard ordering that keeps the one deliberate thrower off the money path.
    for (const amountPaise of [NaN, Infinity, -1, 0.5]) {
      expect(() => buildUpiIntentUri({ ...BASE_INTENT, amountPaise })).not.toThrow();
    }
  });

  it("falls back to the VPA's local part rather than refusing a blank payee name", () => {
    // Some UPI apps reject an intent with an empty `pn`, and an imperfect name is cosmetic
    // while a missing link is fatal.
    for (const payeeName of ["", "   ", "\n"]) {
      const uri = buildUpiIntentUri({ ...BASE_INTENT, payeeName });
      expect(uri).not.toBeNull();
      expect(parseIntent(uri!).get("pn")).toBe("girish");
    }
  });

  it("falls back to the reference when no note is given", () => {
    const uri = buildUpiIntentUri({ ...BASE_INTENT, note: undefined })!;
    expect(parseIntent(uri).get("tn")).toContain("EF-7K2Q9M");
  });

  it("trims a padded VPA rather than refusing it", () => {
    const uri = buildUpiIntentUri({ ...BASE_INTENT, vpa: "  girish@okhdfcbank  " })!;
    expect(parseIntent(uri).get("pa")).toBe("girish@okhdfcbank");
  });

  it("emits every parameter exactly once", () => {
    const p = parseIntent(buildUpiIntentUri(BASE_INTENT)!);
    for (const key of ["pa", "pn", "am", "cu", "tn", "tr"]) {
      expect(p.getAll(key), `${key} must appear once`).toHaveLength(1);
    }
  });
});

describe("upiTapLink", () => {
  it("drops tr and keeps every other parameter byte-identical", () => {
    const full = buildUpiIntentUri({ ...BASE_INTENT, payeeName: "A&B=C Events" })!;
    const tap = upiTapLink(full);
    expect(tap.startsWith("upi://pay?")).toBe(true);
    const p = parseIntent(tap);
    expect(p.has("tr"), "tr marks a merchant transaction and gets P2P links refused").toBe(false);
    const q = parseIntent(full);
    for (const key of ["pa", "pn", "am", "cu", "tn"]) {
      expect(p.get(key), key).toBe(q.get(key));
    }
    // The order reference still reaches the payer's app, through the note.
    expect(p.get("tn")).toContain(BASE_INTENT.reference);
  });

  it("does not touch a parameter whose value merely contains tr=", () => {
    const tap = upiTapLink(buildUpiIntentUri({ ...BASE_INTENT, note: "x tr=1" })!);
    expect(parseIntent(tap).get("tn")).toBe("x tr=1");
  });

  it("leaves the QR's URI alone — the caller decides which one it shows", () => {
    const full = buildUpiIntentUri(BASE_INTENT)!;
    upiTapLink(full);
    expect(parseIntent(full).get("tr")).toBe(BASE_INTENT.reference);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Real Postgres — claim, verify, reject
// ─────────────────────────────────────────────────────────────────────────────

let prisma: PrismaClient;
let checkout: typeof import("@/lib/checkout");
let tickets: typeof import("@/lib/tickets");

/**
 * A deliberately small pool — 15, where `checkout.test.ts` takes 25 and `refunds.test.ts` 60.
 *
 * Vitest runs test files in parallel workers, and every DB-backed file opens its own Prisma
 * pool against the same server. The configured limits across this suite already total more than
 * a stock Postgres allows (`max_connections` defaults to 100), and the burst sections below —
 * 50 claims at once — are what turns that latent over-subscription into a real
 * `FATAL: sorry, too many clients already`, which surfaces as a *test* failure in whichever
 * file loses the race for a connection. That is a maddening thing to debug, because the file
 * that fails is rarely the file that caused it.
 *
 * 15 is still genuine concurrency: the assertions here are about Postgres serializing writers
 * on one row, and fifteen simultaneous writers exercise that exactly as fifty do. The queueing
 * the pool adds beyond that changes throughput, not the interleaving under test.
 */
function withPool(url: string): string {
  const u = new URL(url);
  u.searchParams.set("connection_limit", "15");
  u.searchParams.set("pool_timeout", "30");
  return u.toString();
}

/** Track every org so `afterAll` is one cascade delete per org. */
const createdOrgIds: string[] = [];

const FIXTURE_VPA = "eventsforge.test@okhdfcbank";
const BUYER = { name: "Asha Menon", email: "asha@example.com", phone: "9876543210" };

/** A fresh org + published event + one tier. The rail is always explicit. */
async function makeEvent(
  opts: {
    paymentMode?: PaymentMode;
    collectionVpa?: string | null;
    quantityTotal?: number;
    pricePaise?: number;
  } = {}
) {
  const paymentMode: PaymentMode = opts.paymentMode ?? "UPI_VPA";
  const collectionVpa =
    opts.collectionVpa !== undefined
      ? opts.collectionVpa
      : paymentMode === "UPI_VPA"
        ? FIXTURE_VPA
        : null;

  const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
  const org = await prisma.organization.create({
    data: {
      name: slug,
      slug,
      platformFeeBps: 0,
      platformFeeFlatPaise: 0,
      feeBearer: "BUYER",
      collectionVpa,
      collectionVpaName: collectionVpa ? "Fixture Events" : null,
      defaultPaymentMode: paymentMode,
    },
    select: { id: true },
  });
  createdOrgIds.push(org.id);

  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      slug,
      title: `UPI fixture ${slug}`,
      status: "PUBLISHED",
      publishedAt: new Date(),
      startsAt: new Date(Date.now() + 7 * 86_400_000),
      endsAt: new Date(Date.now() + 8 * 86_400_000),
      paymentMode,
    },
    select: { id: true },
  });

  const tier = await prisma.ticketType.create({
    data: {
      eventId: event.id,
      name: "General",
      pricePaise: opts.pricePaise ?? 100_000,
      sortOrder: 0,
      quantityTotal: opts.quantityTotal ?? 50,
      maxPerOrder: 10,
    },
    select: { id: true },
  });

  return { orgId: org.id, eventId: event.id, tierId: tier.id };
}

/** A PENDING order on the given event. */
async function makeOrder(eventId: string, tierId: string, quantity = 2) {
  const created = await checkout.createPendingOrder({
    eventId,
    buyer: BUYER,
    items: [{ ticketTypeId: tierId, quantity }],
  });
  if (!created.ok) {
    throw new Error(`fixture order failed: ${created.reason} — ${created.message}`);
  }
  return created.order;
}

/** A UPI event, an order on it, and the tier — the setup nearly every test below wants. */
async function makeUpiOrder(quantity = 2, opts: Parameters<typeof makeEvent>[0] = {}) {
  const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA", ...opts });
  const order = await makeOrder(eventId, tierId, quantity);
  return { orgId, eventId, tierId, order };
}

/** An admin in the given org. `Ticket.checkedInById` is a real FK, so a scanner must exist. */
async function makeAdmin(orgId: string, label: string) {
  const admin = await prisma.admin.create({
    data: {
      orgId,
      clerkUserId: `${TAG}-${label}-${Math.random().toString(36).slice(2, 10)}`,
      email: `${label}-${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: label,
      role: "MANAGER",
    },
    select: { id: true },
  });
  return admin.id;
}

async function counters(tierId: string) {
  return prisma.ticketType.findUniqueOrThrow({
    where: { id: tierId },
    select: { quantityTotal: true, quantityHeld: true, quantitySold: true },
  });
}

/** Exactly one ticket batch, and a ledger that agrees with it. */
async function expectOneBatch(orderId: string, expected: number, tierId: string) {
  const rows = await prisma.ticket.findMany({
    where: { orderId },
    select: { id: true, code: true, status: true },
  });
  expect(rows, "exactly one ticket batch").toHaveLength(expected);
  expect(new Set(rows.map((r) => r.code)).size, "codes must be unique").toBe(expected);
  for (const r of rows) expect(r.status).toBe("ISSUED");

  const tier = await counters(tierId);
  expect(tier.quantitySold, "quantitySold must equal the tickets minted").toBe(expected);
  expect(tier.quantityHeld, "the hold must be fully consumed").toBe(0);
  expect(tier.quantityHeld + tier.quantitySold).toBeLessThanOrEqual(tier.quantityTotal);
  return rows;
}

let utrCounter = 0;
/** A unique, well-formed 12-digit UTR. */
function utr(): string {
  utrCounter += 1;
  return String(100_000_000_000 + (Date.now() % 100_000_000) * 100 + (utrCounter % 100)).slice(
    0,
    12
  );
}

describe.skipIf(!RAW_DATABASE_URL)("direct UPI (real Postgres)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = withPool(RAW_DATABASE_URL!);
    ({ prisma } = await import("@/lib/prisma"));
    checkout = await import("@/lib/checkout");
    tickets = await import("@/lib/tickets");

    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;

    // Delivery is best-effort and after the commit; stubbing it keeps these tests about the
    // mint. `setOrderDeliveryHandler` is the supported hook and wins over the lazy import.
    checkout.setOrderDeliveryHandler(async () => ({ ok: true }));
  }, 120_000);

  afterAll(async () => {
    checkout?.setOrderDeliveryHandler(null);
    if (createdOrgIds.length > 0) {
      // Delete the *organization*, never just the orders: `Hold.orderId` is ON DELETE SET NULL,
      // so an order-only cleanup leaves a CONSUMED orphan hold propping up `quantitySold`.
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 5.1 The rail is chosen at order creation and snapshotted
  // ───────────────────────────────────────────────────────────────────────────

  it("snapshots UPI_VPA onto the order when the event collects by UPI", async () => {
    const { eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const order = await makeOrder(eventId, tierId);

    expect(order.paymentModeSnapshot).toBe("UPI_VPA");
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { paymentModeSnapshot: true, upiUtr: true, paymentClaimedAt: true },
    });
    expect(row.paymentModeSnapshot).toBe("UPI_VPA");
    expect(row.upiUtr).toBeNull();
    expect(row.paymentClaimedAt).toBeNull();
  });

  it("snapshots GATEWAY for a gateway event, and the snapshot survives the event flipping", async () => {
    const { eventId, tierId } = await makeEvent({ paymentMode: "GATEWAY" });
    const order = await makeOrder(eventId, tierId);
    expect(order.paymentModeSnapshot).toBe("GATEWAY");

    // An organizer flipping the rail must not change what this buyer was already told to do.
    await prisma.event.update({ where: { id: eventId }, data: { paymentMode: "UPI_VPA" } });
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { paymentModeSnapshot: true },
    });
    expect(row.paymentModeSnapshot).toBe("GATEWAY");
  });

  it("refuses a paid cart on a UPI event whose org has no collection VPA", async () => {
    // The seats must not be held: an order that can never be paid would sit on inventory until
    // the hold expired, and the buyer would have no way to act on the refusal.
    const { eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA", collectionVpa: null });
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierId, quantity: 2 }],
    });

    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.reason).toBe("UPI_NOT_CONFIGURED");

    const tier = await counters(tierId);
    expect(tier.quantityHeld, "a refused order must hold no seats").toBe(0);
    expect(tier.quantitySold).toBe(0);
  });

  it("refuses a UPI event whose org VPA is present but malformed", async () => {
    const { eventId, tierId } = await makeEvent({
      paymentMode: "UPI_VPA",
      collectionVpa: "not-a-vpa",
    });
    const created = await checkout.createPendingOrder({
      eventId,
      buyer: BUYER,
      items: [{ ticketTypeId: tierId, quantity: 1 }],
    });
    expect(created.ok).toBe(false);
    if (created.ok) return;
    expect(created.reason).toBe("UPI_NOT_CONFIGURED");
  });

  it("builds a payment instruction whose linked amount is the order total", async () => {
    const { order } = await makeUpiOrder(2, { pricePaise: 25_925 });
    const result = await checkout.getUpiPaymentInstruction(order.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.instruction.amountPaise).toBe(order.money.totalPaise);
    expect(result.instruction.vpa).toBe(FIXTURE_VPA);
    expect(result.instruction.reference).toBe(order.reference);

    // The text and the link must agree — one build, one amount.
    const p = parseIntent(result.instruction.intentUri);
    expect(p.get("am")).toBe(formatUpiAmount(order.money.totalPaise));
    expect(p.get("pa")).toBe(result.instruction.vpa);
    expect(p.get("tr")).toBe(order.reference);
    expect(p.get("cu")).toBe("INR");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5.2 A CLAIM IS NOT A PAYMENT — the assertion the whole rail rests on
  // ───────────────────────────────────────────────────────────────────────────

  it("mints nothing at all on a claim: no tickets, no sold seats, hold untouched", async () => {
    const { tierId, order } = await makeUpiOrder(3);
    const before = await counters(tierId);
    const holdBefore = await prisma.hold.findFirstOrThrow({
      where: { orderId: order.id },
      // Quantities live on `HoldItem`, not on the hold.
      select: { id: true, status: true, expiresAt: true, items: { select: { quantity: true } } },
    });

    const claim = await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    expect(claim.ok).toBe(true);

    // The order is still PENDING.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { status: true, upiUtr: true, paymentClaimedAt: true, razorpayPaymentId: true },
    });
    expect(row.status, "a claim must never mark an order PAID").toBe("PENDING");
    expect(row.paymentClaimedAt).not.toBeNull();
    expect(row.razorpayPaymentId, "no payment reference exists yet").toBeNull();

    // ZERO tickets. This is what stops "type twelve digits, get in free".
    const ticketCount = await prisma.ticket.count({ where: { orderId: order.id } });
    expect(ticketCount, "a claim must mint no tickets").toBe(0);

    // The ledger has not moved.
    const after = await counters(tierId);
    expect(after.quantitySold, "quantitySold must not move on a claim").toBe(before.quantitySold);
    expect(after.quantityHeld, "the seats stay held, not sold").toBe(before.quantityHeld);

    // The hold is exactly as it was — still ACTIVE, same seats, same expiry.
    const holdAfter = await prisma.hold.findUniqueOrThrow({
      where: { id: holdBefore.id },
      select: { status: true, expiresAt: true, items: { select: { quantity: true } } },
    });
    expect(holdAfter.status).toBe("ACTIVE");
    expect(holdAfter.items).toEqual(holdBefore.items);
    expect(holdAfter.expiresAt.getTime()).toBe(holdBefore.expiresAt.getTime());
  });

  it("records the normalized reference, not the raw one the buyer typed", async () => {
    const { order } = await makeUpiOrder();
    const raw = "  1234 5678 9012​ ";
    const claim = await checkout.claimUpiPayment({ orderId: order.id, utr: raw });

    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.utr).toBe("123456789012");

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { upiUtr: true },
    });
    // A human will compare this against a bank statement character by character.
    expect(row.upiUtr).toBe("123456789012");
  });

  it("refuses a malformed UTR without writing anything", async () => {
    const { order } = await makeUpiOrder();
    const claim = await checkout.claimUpiPayment({ orderId: order.id, utr: "12345" });

    expect(claim.ok).toBe(false);
    if (claim.ok) return;
    expect(claim.reason).toBe("INVALID_UTR");

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { upiUtr: true, paymentClaimedAt: true },
    });
    expect(row.upiUtr).toBeNull();
    expect(row.paymentClaimedAt).toBeNull();
  });

  it("refuses a claim on a gateway order", async () => {
    const { eventId, tierId } = await makeEvent({ paymentMode: "GATEWAY" });
    const order = await makeOrder(eventId, tierId);
    const claim = await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });

    expect(claim.ok).toBe(false);
    if (claim.ok) return;
    expect(claim.reason).toBe("NOT_UPI_ORDER");
  });

  it("refuses a claim on an order that does not exist", async () => {
    const claim = await checkout.claimUpiPayment({ orderId: "cm0000000000000000000000", utr: utr() });
    expect(claim.ok).toBe(false);
    if (claim.ok) return;
    expect(claim.reason).toBe("ORDER_NOT_FOUND");
  });

  it("refuses a claim on an order that is already paid", async () => {
    const { order } = await makeUpiOrder();
    const first = utr();
    await checkout.claimUpiPayment({ orderId: order.id, utr: first });
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: "admin-1" });

    const again = await checkout.claimUpiPayment({ orderId: order.id, utr: first });
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.reason).toBe("ORDER_NOT_PENDING");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5.3 Idempotency and the org-scoped uniqueness of a reference
  // ───────────────────────────────────────────────────────────────────────────

  it("treats the same UTR resubmitted as idempotent success", async () => {
    // A buyer who taps twice, or reloads the confirmation page, is not doing anything wrong.
    const { order } = await makeUpiOrder();
    const ref = utr();

    const first = await checkout.claimUpiPayment({ orderId: order.id, utr: ref });
    expect(first.ok && first.alreadyClaimed).toBe(false);

    const second = await checkout.claimUpiPayment({ orderId: order.id, utr: ref });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.alreadyClaimed, "a repeat of the same reference is success").toBe(true);
    expect(second.utr).toBe(ref);
    // And the claim time did not move — the first assertion stands.
    expect(first.ok && second.claimedAt.getTime()).toBe(
      first.ok ? first.claimedAt.getTime() : -1
    );
  });

  it("treats a differently-formatted repeat of the same UTR as the same claim", async () => {
    const { order } = await makeUpiOrder();
    await checkout.claimUpiPayment({ orderId: order.id, utr: "123456789012" });
    const second = await checkout.claimUpiPayment({ orderId: order.id, utr: "1234 5678 9012" });

    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.alreadyClaimed).toBe(true);
  });

  it("refuses a DIFFERENT UTR on an already-claimed order, and does not overwrite", async () => {
    // The first reference may already be under a human's eye; silently swapping it under them
    // is how the wrong payment gets approved. This is a distinct refusal from the idempotent
    // repeat above — that distinction is the entire point.
    const { order } = await makeUpiOrder();
    const first = utr();
    await checkout.claimUpiPayment({ orderId: order.id, utr: first });

    const second = await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.reason).toBe("ALREADY_CLAIMED");

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { upiUtr: true },
    });
    expect(row.upiUtr, "the original reference must survive").toBe(first);
  });

  it("refuses a UTR already used by another order in the same org, as a reason not a 500", async () => {
    // The natural mistake on this rail is a buyer reporting a reference that has already been
    // used, and the natural attack is doing it deliberately. `withApiErrors()` would otherwise
    // turn the unique violation into a bare 409 with no explanation.
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const orderA = await makeOrder(eventId, tierId, 1);
    const orderB = await makeOrder(eventId, tierId, 1);
    expect(orderA.orgId).toBe(orgId);
    expect(orderB.orgId).toBe(orgId);

    const shared = utr();
    const a = await checkout.claimUpiPayment({ orderId: orderA.id, utr: shared });
    expect(a.ok).toBe(true);

    const b = await checkout.claimUpiPayment({ orderId: orderB.id, utr: shared });
    expect(b.ok).toBe(false);
    if (b.ok) return;
    expect(b.reason, "must be a recognised refusal, never WRITE_FAILED").toBe("UTR_ALREADY_USED");

    // Exactly one row holds it.
    const holders = await prisma.order.count({ where: { orgId, upiUtr: shared } });
    expect(holders).toBe(1);
  });

  it("accepts the same UTR in a DIFFERENT org — the index is org-scoped", async () => {
    // Two unrelated organizers can legitimately see the same reference; the index is
    // (orgId, upiUtr), and a global one would refuse a real payment.
    const first = await makeUpiOrder(1);
    const second = await makeUpiOrder(1);
    expect(first.orgId).not.toBe(second.orgId);

    const shared = utr();
    const a = await checkout.claimUpiPayment({ orderId: first.order.id, utr: shared });
    const b = await checkout.claimUpiPayment({ orderId: second.order.id, utr: shared });

    expect(a.ok, "first org").toBe(true);
    expect(b.ok, "second org must not be blocked by the first").toBe(true);
  });

  /**
   * Both error shapes a unique violation on `Order_org_utr_unique` can arrive in.
   *
   * Through `$queryRaw` — which is what the claim uses, because the write has to be one
   * conditional UPDATE — Postgres's `23505` is wrapped as **P2010** whose message names the
   * *columns*; through a model method it is **P2002** with `meta.target`. An earlier version of
   * `isUtrConflict()` matched only the index name and therefore never fired, turning the most
   * likely refusal on this rail into a 500.
   *
   * `isUtrConflict()` is private, so this asserts the *inputs* it has to discriminate on really
   * do take both shapes, and that the P2010 path (the one the claim actually walks) is handled.
   */
  it("recognises the unique violation in both the P2010 and P2002 shapes", async () => {
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const orderA = await makeOrder(eventId, tierId, 1);
    const orderB = await makeOrder(eventId, tierId, 1);
    const shared = utr();
    await checkout.claimUpiPayment({ orderId: orderA.id, utr: shared });

    // Shape 1 — P2010, via the raw conditional UPDATE the claim really uses. Handled.
    const viaClaim = await checkout.claimUpiPayment({ orderId: orderB.id, utr: shared });
    expect(viaClaim.ok).toBe(false);
    if (!viaClaim.ok) expect(viaClaim.reason).toBe("UTR_ALREADY_USED");

    // Shape 1, raw: confirm the driver really does produce P2010 naming the columns and not
    // the index, which is the detail the original bug turned on.
    let rawErr: unknown;
    try {
      await prisma.$executeRaw`UPDATE "Order" SET "upiUtr" = ${shared}, "paymentClaimedAt" = now() WHERE "id" = ${orderB.id}`;
    } catch (err) {
      rawErr = err;
    }
    expect(rawErr, "the raw path must still violate the index").toBeDefined();
    const rawText = rawErr instanceof Error ? rawErr.message : "";
    expect(rawText).toContain("23505");
    expect(
      rawText.includes("upiUtr") || rawText.includes("Order_org_utr_unique"),
      "the raw message must name the column or the index"
    ).toBe(true);

    // Shape 2 — P2002, via a model method. Different shape, same index.
    let modelErr: unknown;
    try {
      await prisma.order.update({
        where: { id: orderB.id },
        data: { upiUtr: shared, paymentClaimedAt: new Date() },
      });
    } catch (err) {
      modelErr = err;
    }
    expect(modelErr, "the model path must violate the index too").toBeDefined();
    const code = (modelErr as { code?: string })?.code;
    const target = (modelErr as { meta?: { target?: unknown } })?.meta?.target;
    const targetText = Array.isArray(target) ? target.join(",") : String(target ?? "");
    expect(code).toBe("P2002");
    expect(
      targetText.includes("upiUtr") || targetText.includes("Order_org_utr_unique"),
      `P2002 target must name the column or the index, got ${targetText}`
    ).toBe(true);

    // Nothing above leaked a second holder.
    expect(await prisma.order.count({ where: { orgId, upiUtr: shared } })).toBe(1);
  });

  it("holds the UTR against a rejected claim only until it is cleared", async () => {
    // The DB CHECK pairs the two columns, so a claim can never exist without a timestamp.
    const { order } = await makeUpiOrder();
    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { upiUtr: true, paymentClaimedAt: true },
    });
    expect(row.upiUtr).not.toBeNull();
    expect(row.paymentClaimedAt, "Order_utr_claim_check pairs these two").not.toBeNull();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5.4 Rejection clears the reference — and the right order can then use it
  // ───────────────────────────────────────────────────────────────────────────

  it("NULLs upiUtr on rejection and lets the correct order claim that reference", async () => {
    // This is the entire reason rejection clears rather than marks. `Order_org_utr_unique`
    // covers every non-NULL row regardless of status, so a mistyped reference left in place
    // burns it for the whole organization for ever — and the buyer who actually made that
    // payment could never claim it.
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const wrongOrder = await makeOrder(eventId, tierId, 1);
    const rightOrder = await makeOrder(eventId, tierId, 1);

    const ref = utr();
    await checkout.claimUpiPayment({ orderId: wrongOrder.id, utr: ref });

    // The right order cannot have it while the wrong one holds it.
    const blocked = await checkout.claimUpiPayment({ orderId: rightOrder.id, utr: ref });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.reason).toBe("UTR_ALREADY_USED");

    const rejected = await checkout.rejectUpiClaim({
      orderId: wrongOrder.id,
      adminId: "admin-1",
      note: "not in the statement",
      orgId,
    });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.clearedUtr).toBe(ref);

    const cleared = await prisma.order.findUniqueOrThrow({
      where: { id: wrongOrder.id },
      select: { upiUtr: true, paymentClaimedAt: true, status: true, verificationNote: true },
    });
    expect(cleared.upiUtr, "the reference must be released, not merely marked").toBeNull();
    expect(cleared.paymentClaimedAt).toBeNull();
    expect(cleared.status, "the order stays open so the buyer can correct it").toBe("PENDING");
    // Not lost — a rejection with no record of what was rejected is not an audit trail.
    expect(cleared.verificationNote).toContain(checkout.UPI_REJECTION_PREFIX);
    expect(cleared.verificationNote).toContain(ref);
    expect(cleared.verificationNote).toContain("admin-1");

    // THE ASSERTION THIS TEST EXISTS FOR: the correct order can now claim it.
    const now = await checkout.claimUpiPayment({ orderId: rightOrder.id, utr: ref });
    expect(now.ok, "the released reference must be usable by the right order").toBe(true);
  });

  it("keeps the hold and its expiry intact through a rejection", async () => {
    // The common rejection is a buyer who fat-fingered a digit; they should be able to correct
    // it without the seats having been sold out from under them.
    const { orgId, tierId, order } = await makeUpiOrder(2);
    const holdBefore = await prisma.hold.findFirstOrThrow({
      where: { orderId: order.id },
      select: { id: true, expiresAt: true, items: { select: { quantity: true } } },
    });
    const before = await counters(tierId);

    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    await checkout.rejectUpiClaim({ orderId: order.id, adminId: "admin-1", orgId });

    const holdAfter = await prisma.hold.findUniqueOrThrow({
      where: { id: holdBefore.id },
      select: { status: true, expiresAt: true, items: { select: { quantity: true } } },
    });
    expect(holdAfter.status).toBe("ACTIVE");
    expect(holdAfter.expiresAt.getTime()).toBe(holdBefore.expiresAt.getTime());
    expect(holdAfter.items).toEqual(holdBefore.items);
    expect(await counters(tierId)).toEqual(before);
  });

  it("lets the same order re-claim a corrected reference after rejection", async () => {
    const { orgId, order } = await makeUpiOrder();
    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    await checkout.rejectUpiClaim({ orderId: order.id, adminId: "admin-1", orgId });

    const corrected = utr();
    const again = await checkout.claimUpiPayment({ orderId: order.id, utr: corrected });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.alreadyClaimed).toBe(false);
    expect(again.utr).toBe(corrected);
  });

  it("refuses to reject when there is no claim, and refuses twice-rejection", async () => {
    const { orgId, order } = await makeUpiOrder();

    const nothing = await checkout.rejectUpiClaim({ orderId: order.id, adminId: "a", orgId });
    expect(nothing.ok).toBe(false);
    if (!nothing.ok) expect(nothing.reason).toBe("NOT_CLAIMED");

    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    expect((await checkout.rejectUpiClaim({ orderId: order.id, adminId: "a", orgId })).ok).toBe(
      true
    );
    const twice = await checkout.rejectUpiClaim({ orderId: order.id, adminId: "a", orgId });
    expect(twice.ok).toBe(false);
    if (!twice.ok) expect(twice.reason).toBe("NOT_CLAIMED");
  });

  it("scopes rejection to the org — a foreign order is not found", async () => {
    const mine = await makeUpiOrder(1);
    const theirs = await makeUpiOrder(1);
    await checkout.claimUpiPayment({ orderId: theirs.order.id, utr: utr() });

    const result = await checkout.rejectUpiClaim({
      orderId: theirs.order.id,
      adminId: "admin-1",
      orgId: mine.orgId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("ORDER_NOT_FOUND");
  });

  it("refuses to reject an already-paid order — that is a refund, not a rejection", async () => {
    const { orgId, order } = await makeUpiOrder();
    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: "admin-1", orgId });

    const result = await checkout.rejectUpiClaim({ orderId: order.id, adminId: "a", orgId });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("ORDER_NOT_PENDING");
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5.5 Verification mints through the existing spine
  // ───────────────────────────────────────────────────────────────────────────

  it("mints exactly one batch, converts the hold and records who decided", async () => {
    const { orgId, tierId, order } = await makeUpiOrder(3);
    const ref = utr();
    await checkout.claimUpiPayment({ orderId: order.id, utr: ref });

    const before = new Date();
    const result = await checkout.verifyUpiPayment({
      orderId: order.id,
      adminId: "admin-42",
      note: "seen in the statement at 14:03",
      orgId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.alreadyPaid).toBe(false);
    expect(result.ticketCount).toBe(3);

    await expectOneBatch(order.id, 3, tierId);

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: {
        status: true,
        upiUtr: true,
        razorpayPaymentId: true,
        verifiedByAdminId: true,
        verifiedAt: true,
        verificationNote: true,
        paymentModeSnapshot: true,
      },
    });
    expect(row.status).toBe("PAID");
    expect(row.upiUtr, "the verified reference stays on the order").toBe(ref);
    // These three columns were accepted and discarded before this feature existed.
    expect(row.verifiedByAdminId).toBe("admin-42");
    expect(row.verifiedAt).not.toBeNull();
    expect(row.verifiedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(row.verificationNote).toContain("seen in the statement at 14:03");
    expect(row.paymentModeSnapshot).toBe("UPI_VPA");

    // The payment reference is a synthesized manual id, which is what keeps the refund path
    // from trying to reverse this through a gateway that never saw it.
    expect(row.razorpayPaymentId).toMatch(/^manual_/);
    expect(
      checkout.isGatewayRefundable(row.razorpayPaymentId),
      "a UPI payment must never be gateway-refundable"
    ).toBe(false);

    // The hold converted.
    const hold = await prisma.hold.findFirstOrThrow({
      where: { orderId: order.id },
      select: { status: true },
    });
    expect(hold.status).toBe("CONSUMED");
  });

  it("re-issues nothing when verified twice", async () => {
    const { orgId, tierId, order } = await makeUpiOrder(2);
    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });

    const first = await checkout.verifyUpiPayment({ orderId: order.id, adminId: "a", orgId });
    const second = await checkout.verifyUpiPayment({ orderId: order.id, adminId: "b", orgId });

    expect(first.ok && first.alreadyPaid).toBe(false);
    expect(second.ok && second.alreadyPaid, "the second must be a no-op").toBe(true);
    expect(first.ok && first.ticketCount).toBe(2);
    expect(second.ok && second.ticketCount).toBe(2);

    await expectOneBatch(order.id, 2, tierId);

    // The second verifier must not overwrite who actually decided.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { verifiedByAdminId: true },
    });
    expect(row.verifiedByAdminId).toBe("a");
  });

  it("refuses to verify an order nobody has claimed", async () => {
    // A mint with no evidence at all — what an organizer's mis-click on the wrong row would
    // otherwise do.
    const { orgId, order } = await makeUpiOrder();
    const result = await checkout.verifyUpiPayment({ orderId: order.id, adminId: "a", orgId });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ORDER_NOT_PAYABLE");
    expect(await prisma.ticket.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("refuses to verify a gateway order from the UPI queue", async () => {
    // Approving one would mark it paid without a payment.
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "GATEWAY" });
    const order = await makeOrder(eventId, tierId);

    const result = await checkout.verifyUpiPayment({ orderId: order.id, adminId: "a", orgId });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ORDER_NOT_PAYABLE");
    expect(await prisma.ticket.count({ where: { orderId: order.id } })).toBe(0);
  });

  it("scopes verification to the org — a foreign order is not found and mints nothing", async () => {
    const mine = await makeUpiOrder(1);
    const theirs = await makeUpiOrder(1);
    await checkout.claimUpiPayment({ orderId: theirs.order.id, utr: utr() });

    const result = await checkout.verifyUpiPayment({
      orderId: theirs.order.id,
      adminId: "admin-1",
      orgId: mine.orgId,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("ORDER_NOT_FOUND");
    expect(await prisma.ticket.count({ where: { orderId: theirs.order.id } })).toBe(0);
  });

  it("rolls back and escalates rather than minting when the held seats have gone", async () => {
    // The money arrived and the seats did not survive. Never mint: record the payment, name the
    // condition, queue a refund.
    const { orgId, tierId, eventId, order } = await makeUpiOrder(2);

    // The hold lapses and is reaped BEFORE the buyer submits their reference — the shape that is
    // still reachable. It used to reap after the claim, but since 2026-12-06 the reap refuses a
    // hold whose order carries an unverified claim (tests/unit/claimed-hold-reap.test.ts), so
    // that ordering can no longer lose the seats.
    await prisma.hold.updateMany({
      where: { orderId: order.id, status: "ACTIVE" },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const inv = await import("@/lib/inventory");
    await inv.reapExpiredHolds({ eventIds: [eventId] });
    expect(
      await prisma.hold.count({ where: { orderId: order.id, status: "ACTIVE" } }),
      "the unclaimed hold is reaped"
    ).toBe(0);

    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });

    const result = await checkout.verifyUpiPayment({ orderId: order.id, adminId: "a", orgId });
    expect(result.ok).toBe(false);
    if (result.ok) return;

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { status: true, deliveryError: true },
    });
    expect(row.status, "the order must stay PENDING").toBe("PENDING");
    expect(await prisma.ticket.count({ where: { orderId: order.id } })).toBe(0);
    expect((await counters(tierId)).quantitySold).toBe(0);
    expect(row.deliveryError, "the condition must be named").toBeTruthy();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5.6 Concurrency — real Promise.all against real Postgres
  //
  // These are the deliverable, not coverage. A mocked version of any of them passes
  // instantly against an implementation that double-issues.
  // ───────────────────────────────────────────────────────────────────────────

  it("50 concurrent claims with different references: exactly one wins", async () => {
    const { tierId, order } = await makeUpiOrder(2);
    const refs = Array.from({ length: 50 }, () => utr());
    // Distinct references, or they would all be the same idempotent assertion.
    expect(new Set(refs).size).toBe(50);

    const results = await Promise.all(
      refs.map((r) => checkout.claimUpiPayment({ orderId: order.id, utr: r }))
    );

    const won = results.filter((r) => r.ok);
    expect(won, "exactly one claim may win").toHaveLength(1);

    for (const lost of results.filter((r) => !r.ok)) {
      if (lost.ok) continue;
      expect(
        lost.reason,
        `a loser must be ALREADY_CLAIMED, got ${lost.reason}`
      ).toBe("ALREADY_CLAIMED");
    }

    // One reference on the row, and it is the winner's.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { upiUtr: true, status: true },
    });
    expect(row.upiUtr).toBe(won[0].ok ? won[0].utr : null);
    expect(row.status).toBe("PENDING");

    // And still not a payment.
    expect(await prisma.ticket.count({ where: { orderId: order.id } })).toBe(0);
    expect((await counters(tierId)).quantitySold).toBe(0);
  });

  it("50 concurrent claims of the SAME reference all succeed idempotently", async () => {
    const { order } = await makeUpiOrder(2);
    const ref = utr();

    const results = await Promise.all(
      Array.from({ length: 50 }, () => checkout.claimUpiPayment({ orderId: order.id, utr: ref }))
    );

    // Every one is the same assertion; refusing a buyer's double-tap would be wrong.
    for (const r of results) {
      expect(r.ok, `every submission of the same reference must succeed: ${JSON.stringify(r)}`).toBe(
        true
      );
    }
    // Exactly one of them did the write.
    expect(results.filter((r) => r.ok && !r.alreadyClaimed)).toHaveLength(1);
  });

  it("the same reference raced across two orders: exactly one row holds it", async () => {
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const orders = await Promise.all([
      makeOrder(eventId, tierId, 1),
      makeOrder(eventId, tierId, 1),
    ]);
    const shared = utr();

    const results = await Promise.all(
      orders.map((o) => checkout.claimUpiPayment({ orderId: o.id, utr: shared }))
    );

    expect(results.filter((r) => r.ok), "exactly one order may take it").toHaveLength(1);
    for (const lost of results.filter((r) => !r.ok)) {
      if (lost.ok) continue;
      expect(
        lost.reason,
        `the loser must be told why, never WRITE_FAILED — got ${lost.reason}`
      ).toBe("UTR_ALREADY_USED");
    }
    expect(await prisma.order.count({ where: { orgId, upiUtr: shared } })).toBe(1);
  });

  it("20 concurrent claims of one reference across 20 orders: exactly one row holds it", async () => {
    const { orgId, eventId, tierId } = await makeEvent({
      paymentMode: "UPI_VPA",
      quantityTotal: 40,
    });
    const orders = await Promise.all(
      Array.from({ length: 20 }, () => makeOrder(eventId, tierId, 1))
    );
    const shared = utr();

    const results = await Promise.all(
      orders.map((o) => checkout.claimUpiPayment({ orderId: o.id, utr: shared }))
    );

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const lost of results.filter((r) => !r.ok)) {
      if (!lost.ok) expect(lost.reason).toBe("UTR_ALREADY_USED");
    }
    expect(await prisma.order.count({ where: { orgId, upiUtr: shared } })).toBe(1);
  });

  it("20 verifiers approving one claim at once mint exactly one ticket batch", async () => {
    // The same race as webhook-versus-client-fallback: one wins the conditional PENDING → PAID
    // claim, and every mint is downstream of that claim.
    const { orgId, tierId, order } = await makeUpiOrder(3);
    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        checkout.verifyUpiPayment({ orderId: order.id, adminId: `admin-${i}`, orgId })
      )
    );

    for (const r of results) {
      expect(r.ok, `every verifier must succeed: ${JSON.stringify(r)}`).toBe(true);
    }
    // Exactly one did the work; the other nineteen re-issued nothing.
    expect(results.filter((r) => r.ok && !r.alreadyPaid), "one winner").toHaveLength(1);
    for (const r of results) {
      if (r.ok) expect(r.ticketCount, "everyone reports the same batch").toBe(3);
    }

    // THE ASSERTION: three tickets, not sixty.
    await expectOneBatch(order.id, 3, tierId);
  });

  it("10 concurrent verifications across 10 orders keep every ledger closed", async () => {
    const { orgId, eventId, tierId } = await makeEvent({
      paymentMode: "UPI_VPA",
      quantityTotal: 40,
    });
    const orders = await Promise.all(
      Array.from({ length: 10 }, () => makeOrder(eventId, tierId, 2))
    );
    await Promise.all(
      orders.map((o) => checkout.claimUpiPayment({ orderId: o.id, utr: utr() }))
    );

    await Promise.all(
      orders.map((o) => checkout.verifyUpiPayment({ orderId: o.id, adminId: "a", orgId }))
    );

    const minted = await prisma.ticket.count({
      where: { orderId: { in: orders.map((o) => o.id) } },
    });
    expect(minted).toBe(20);
    const tier = await counters(tierId);
    expect(tier.quantitySold, "the ledger must equal the tickets minted").toBe(20);
    expect(tier.quantityHeld).toBe(0);
  });

  /**
   * ⚠ CURRENTLY FAILING — a real defect, reported rather than papered over. See the handoff.
   *
   * `rejectUpiClaim()` latches on `status = 'PENDING'` and *leaves the status PENDING*, so it
   * does not exclude a concurrent verification. `verifyUpiPayment()` checks `paymentClaimedAt`
   * in a read and then delegates to `markOrderPaidManually()`, whose conditional UPDATE latches
   * only on `status = 'PENDING'` — it never re-checks that a claim still exists. A rejection
   * landing in that window therefore applies *and* the verification applies:
   *
   *     status=PAID  tickets=1  upiUtr=NULL  paymentClaimedAt=NULL
   *     verificationNote="UPI_CLAIM_REJECTED at …"
   *
   * Observed 12 times out of 12 — this is the ordinary interleaving, not a rare one.
   *
   * The test is left asserting the invariant rather than the behaviour. Bending it to accept
   * "both succeeded" would document the defect as intended, and this one has teeth: the
   * released UTR is what the next test double-spends.
   */
  it("reject racing verify reaches a coherent outcome, never both and never neither", async () => {
    // Run it enough times to hit both interleavings. The forbidden states are "paid with no
    // tickets", "tickets with no payment", and "cleared but paid".
    for (let round = 0; round < 8; round++) {
      const { orgId, tierId, order } = await makeUpiOrder(2);
      const ref = utr();
      await checkout.claimUpiPayment({ orderId: order.id, utr: ref });

      const [verified, rejected] = await Promise.all([
        checkout.verifyUpiPayment({ orderId: order.id, adminId: "verifier", orgId }),
        checkout.rejectUpiClaim({ orderId: order.id, adminId: "rejecter", orgId }),
      ]);

      // Exactly one of the two may have taken effect.
      expect(
        [verified.ok, rejected.ok].filter(Boolean),
        `round ${round}: exactly one of verify/reject may win`
      ).toHaveLength(1);

      const row = await prisma.order.findUniqueOrThrow({
        where: { id: order.id },
        select: { status: true, upiUtr: true, paymentClaimedAt: true },
      });
      const ticketCount = await prisma.ticket.count({ where: { orderId: order.id } });
      const tier = await counters(tierId);

      if (verified.ok) {
        // Paid, with tickets, and the reference retained as the evidence.
        expect(row.status, `round ${round}`).toBe("PAID");
        expect(ticketCount, `round ${round}: paid means tickets`).toBe(2);
        expect(row.upiUtr, `round ${round}`).toBe(ref);
        expect(tier.quantitySold, `round ${round}`).toBe(2);
      } else {
        // Cleared, with nothing minted and the seats still merely held.
        expect(row.status, `round ${round}`).toBe("PENDING");
        expect(ticketCount, `round ${round}: cleared means no tickets`).toBe(0);
        expect(row.upiUtr, `round ${round}`).toBeNull();
        expect(row.paymentClaimedAt, `round ${round}`).toBeNull();
        expect(tier.quantitySold, `round ${round}`).toBe(0);
      }
    }
  }, 120_000);

  /**
   * ⚠ CURRENTLY FAILING — the concrete harm of the race above, and the reason it is not
   * cosmetic.
   *
   * `Order_org_utr_unique` is the control that stops one bank credit from justifying two orders.
   * It is a *partial* index covering only non-NULL rows, so the moment a rejection NULLs a UTR
   * off an order that a concurrent verification has just marked PAID, the reference is free
   * again — while the order it paid for keeps its tickets. A second order can then claim the
   * same twelve digits and be verified by an organizer who has no way to see the collision: the
   * first order no longer names the reference they are looking at.
   *
   * This is the "type twelve digits, get in free" failure arriving by a different door, and on
   * this rail there is no gateway to notice that only one payment was ever made.
   */
  it("one payment reference can never fund two paid orders", async () => {
    const { orgId, eventId, tierId } = await makeEvent({ paymentMode: "UPI_VPA" });
    const orderA = await makeOrder(eventId, tierId, 1);
    const orderB = await makeOrder(eventId, tierId, 1);
    const onePayment = utr();

    await checkout.claimUpiPayment({ orderId: orderA.id, utr: onePayment });

    // The race that releases the reference while keeping the tickets.
    await Promise.all([
      checkout.verifyUpiPayment({ orderId: orderA.id, adminId: "verifier", orgId }),
      checkout.rejectUpiClaim({ orderId: orderA.id, adminId: "rejecter", orgId }),
    ]);

    // A second order now tries the very same twelve digits.
    const claimB = await checkout.claimUpiPayment({ orderId: orderB.id, utr: onePayment });
    if (claimB.ok) {
      await checkout.verifyUpiPayment({ orderId: orderB.id, adminId: "verifier-2", orgId });
    }

    const rows = await prisma.order.findMany({
      where: { id: { in: [orderA.id, orderB.id] } },
      select: { id: true, status: true, upiUtr: true },
    });
    const paid = rows.filter((r) => r.status === "PAID");
    const ticketCount = await prisma.ticket.count({
      where: { orderId: { in: [orderA.id, orderB.id] } },
    });

    expect(
      paid.length,
      `one UPI payment must produce at most one paid order, got ${paid.length}: ${JSON.stringify(rows)}`
    ).toBeLessThanOrEqual(1);
    expect(ticketCount, "one payment must not mint two admissions").toBeLessThanOrEqual(1);
  });

  it("a claim racing a verification never produces a ticket without a reference", async () => {
    for (let round = 0; round < 5; round++) {
      const { orgId, order } = await makeUpiOrder(1);
      const first = utr();
      await checkout.claimUpiPayment({ orderId: order.id, utr: first });

      await Promise.all([
        checkout.verifyUpiPayment({ orderId: order.id, adminId: "a", orgId }),
        checkout.claimUpiPayment({ orderId: order.id, utr: utr() }),
      ]);

      const row = await prisma.order.findUniqueOrThrow({
        where: { id: order.id },
        select: { status: true, upiUtr: true },
      });
      const count = await prisma.ticket.count({ where: { orderId: order.id } });
      expect(row.status, `round ${round}`).toBe("PAID");
      expect(count, `round ${round}`).toBe(1);
      // The reference that was verified is the one that stays. A late claim must not swap the
      // evidence under a decision that has already been made.
      expect(row.upiUtr, `round ${round}`).toBe(first);
    }
  }, 120_000);

  // ───────────────────────────────────────────────────────────────────────────
  // 5.7 Indistinguishability — nothing downstream may branch on the rail
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * CLAUDE.md is explicit: free, webhook-confirmed, client-confirmed, manual and direct-UPI
   * orders must be indistinguishable to every later query, export and check-in.
   * `paymentModeSnapshot` is the only legitimate discriminator.
   *
   * So one order is minted on each rail and the two are compared where it counts: the ticket
   * rows, the manifest entry the door downloads, and the check-in guard itself. A branch that
   * crept into any of those would turn "which rail did you pay on" into "does your ticket
   * work", and it would be discovered at a venue.
   */
  it("mints tickets a UPI order and a webhook order cannot be told apart by", async () => {
    const upi = await makeUpiOrder(2);
    await checkout.claimUpiPayment({ orderId: upi.order.id, utr: utr() });
    const upiPaid = await checkout.verifyUpiPayment({
      orderId: upi.order.id,
      adminId: "admin-1",
      orgId: upi.orgId,
    });
    expect(upiPaid.ok).toBe(true);

    const gw = await makeEvent({ paymentMode: "GATEWAY" });
    const gwOrder = await makeOrder(gw.eventId, gw.tierId, 2);
    const gwPaid = await checkout.markOrderPaid({
      orderId: gwOrder.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_TEST_UPI_CMP", amountPaise: gwOrder.money.totalPaise },
      fulfill: false,
    });
    expect(gwPaid.ok).toBe(true);

    const select = {
      status: true,
      attendeeName: true,
      attendeeEmail: true,
      checkedInAt: true,
      checkedInById: true,
      checkInSource: true,
      pdfUrl: true,
    } as const;

    const upiTickets = await prisma.ticket.findMany({
      where: { orderId: upi.order.id },
      select,
      orderBy: { code: "asc" },
    });
    const gwTickets = await prisma.ticket.findMany({
      where: { orderId: gwOrder.id },
      select,
      orderBy: { code: "asc" },
    });

    expect(upiTickets).toHaveLength(2);
    // Every non-identity field on the ticket is identical across the two rails.
    expect(upiTickets).toEqual(gwTickets);

    // The order rows agree everywhere the rest of the product reads them.
    const orderSelect = { status: true, deliveryError: true, refundedPaise: true } as const;
    expect(
      await prisma.order.findUnique({ where: { id: upi.order.id }, select: orderSelect })
    ).toEqual(await prisma.order.findUnique({ where: { id: gwOrder.id }, select: orderSelect }));
    expect(await prisma.ticket.count({ where: { orderId: upi.order.id } })).toBe(
      await prisma.ticket.count({ where: { orderId: gwOrder.id } })
    );

    // And `paymentModeSnapshot` is the ONLY thing that separates them.
    const upiRow = await prisma.order.findUniqueOrThrow({
      where: { id: upi.order.id },
      select: { paymentModeSnapshot: true, status: true },
    });
    const gwRow = await prisma.order.findUniqueOrThrow({
      where: { id: gwOrder.id },
      select: { paymentModeSnapshot: true, status: true },
    });
    expect(upiRow.paymentModeSnapshot).toBe("UPI_VPA");
    expect(gwRow.paymentModeSnapshot).toBe("GATEWAY");
    expect(upiRow.status).toBe(gwRow.status);
  });

  it("produces a QR and a manifest entry of the same shape on both rails", async () => {
    const saved = process.env.TICKET_SIGNING_SECRET;
    process.env.TICKET_SIGNING_SECRET = "upi-indistinguishability-test-secret";
    try {
      expect(tickets.isTicketSigningConfigured()).toBe(true);

      const upi = await makeUpiOrder(1);
      await checkout.claimUpiPayment({ orderId: upi.order.id, utr: utr() });
      await checkout.verifyUpiPayment({
        orderId: upi.order.id,
        adminId: "a",
        orgId: upi.orgId,
      });

      const gw = await makeEvent({ paymentMode: "GATEWAY" });
      const gwOrder = await makeOrder(gw.eventId, gw.tierId, 1);
      await checkout.markOrderPaid({
        orderId: gwOrder.id,
        reason: "WEBHOOK",
        payment: { razorpayPaymentId: "pay_TEST_QR_CMP", amountPaise: gwOrder.money.totalPaise },
        fulfill: false,
      });

      const upiTicket = await prisma.ticket.findFirstOrThrow({
        where: { orderId: upi.order.id },
        select: { id: true },
      });
      const gwTicket = await prisma.ticket.findFirstOrThrow({
        where: { orderId: gwOrder.id },
        select: { id: true },
      });

      for (const [rail, id] of [
        ["upi", upiTicket.id],
        ["gateway", gwTicket.id],
      ] as const) {
        const payload = tickets.signTicketQr(id);
        expect(payload, `${rail} must produce a QR`).not.toBeNull();

        const verified = tickets.verifyTicketQr(payload!);
        expect(verified.ok, `${rail} ticket must verify`).toBe(true);
        if (verified.ok) expect(verified.ticketId).toBe(id);

        // The relationship the door depends on, asserted rather than fixture-matched: the
        // manifest ships a truncated prefix of the digest the QR carries. Comparing them with
        // `!==` once refused every genuine ticket at a real door.
        const [version, , digest] = payload!.split(".");
        const manifestHmac = tickets.manifestHmacFor(id, version);
        expect(manifestHmac, `${rail} manifest hmac length`).toHaveLength(
          tickets.MANIFEST_HMAC_CHARS
        );
        expect(digest.length, `${rail} digest is longer than the manifest entry`).toBeGreaterThan(
          tickets.MANIFEST_HMAC_CHARS
        );
        expect(digest.startsWith(manifestHmac), `${rail} manifest entry must prefix the QR`).toBe(
          true
        );
      }
    } finally {
      if (saved === undefined) delete process.env.TICKET_SIGNING_SECRET;
      else process.env.TICKET_SIGNING_SECRET = saved;
    }
  });

  it("checks in identically on both rails, and refuses the second scan on both", async () => {
    const upi = await makeUpiOrder(1);
    await checkout.claimUpiPayment({ orderId: upi.order.id, utr: utr() });
    await checkout.verifyUpiPayment({ orderId: upi.order.id, adminId: "a", orgId: upi.orgId });

    const gw = await makeEvent({ paymentMode: "GATEWAY" });
    const gwOrder = await makeOrder(gw.eventId, gw.tierId, 1);
    await checkout.markOrderPaid({
      orderId: gwOrder.id,
      reason: "WEBHOOK",
      payment: { razorpayPaymentId: "pay_TEST_CI_CMP", amountPaise: gwOrder.money.totalPaise },
      fulfill: false,
    });

    for (const [rail, orderId, ownerOrgId] of [
      ["upi", upi.order.id, upi.orgId],
      ["gateway", gwOrder.id, gw.orgId],
    ] as const) {
      const scannerOne = await makeAdmin(ownerOrgId, "scanner-one");
      const scannerTwo = await makeAdmin(ownerOrgId, "scanner-two");
      const ticket = await prisma.ticket.findFirstOrThrow({
        where: { orderId },
        select: { id: true, checkedInAt: true, status: true },
      });
      // Both start admissible.
      expect(ticket.status, `${rail} must be ISSUED`).toBe("ISSUED");
      expect(ticket.checkedInAt, `${rail} must start un-scanned`).toBeNull();

      // The exact conditional UPDATE the check-in route uses. Zero rows affected means
      // already scanned — the whole replay defence at the door.
      const first = await prisma.ticket.updateMany({
        where: { id: ticket.id, checkedInAt: null, status: "ISSUED" },
        data: { checkedInAt: new Date(), checkedInById: scannerOne },
      });
      expect(first.count, `${rail} first scan must admit`).toBe(1);

      const second = await prisma.ticket.updateMany({
        where: { id: ticket.id, checkedInAt: null, status: "ISSUED" },
        data: { checkedInAt: new Date(), checkedInById: scannerTwo },
      });
      expect(second.count, `${rail} second scan must be refused`).toBe(0);

      // And the prior timestamp survives, so the scanner can show when and by whom.
      const after = await prisma.ticket.findUniqueOrThrow({
        where: { id: ticket.id },
        select: { checkedInById: true, checkedInAt: true },
      });
      expect(after.checkedInById, `${rail} must keep the original scanner`).toBe(scannerOne);
      expect(after.checkedInAt).not.toBeNull();
    }
  });

  it("keeps a UPI-verified order out of the gateway refund path", async () => {
    // The rail has no gateway in it, so there is nothing to reverse through Razorpay. A refund
    // engine that tried would 404 and leave an attendee with no ticket and no money.
    const { orgId, order } = await makeUpiOrder(1);
    await checkout.claimUpiPayment({ orderId: order.id, utr: utr() });
    await checkout.verifyUpiPayment({ orderId: order.id, adminId: "a", orgId });

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { razorpayPaymentId: true },
    });
    expect(checkout.isGatewayRefundable(row.razorpayPaymentId)).toBe(false);
  });
});
