import { describe, expect, it } from "vitest";

import {
  checkoutHoldSchema,
  firstIssueMessage,
  optionalPhoneSchema,
  orgUpdateSchema,
  phoneSchema,
  transferClaimSchema,
} from "@/lib/validations";

/**
 * A 10-digit Indian number, everywhere.
 *
 * `normalizeE164()` itself is already covered by `registration-forms.test.ts`, and it was always
 * correct — it was simply wired into exactly one field. So **nothing here asserts against the
 * normaliser directly.** The bug this change invites lives entirely in the *wiring*:
 *
 *   - an optional field whose blank value reaches `normalizeE164("")` and is stored as `"+"`,
 *     or whose `null` is coerced into a string and stored as a stub;
 *   - a schema that normalises but forgets to re-check, so `"abc"` is silently stored as `"+"`;
 *   - a *second* copy of the country-code guess drifting from the one in
 *     `src/lib/registration-forms.ts`.
 *
 * Every assertion below therefore drives an exported schema, and the object-level blocks drive
 * the real request schemas the routes parse, because "is it optional here" is a property of the
 * object, not of the primitive.
 *
 * The counterpart rule, deliberately NOT tested here because it belongs to a file this change
 * must not touch: `src/lib/whatsapp-share.ts` **strips** a phone rather than normalising it, and
 * `whatsapp-share.test.ts` pins that. A form may guess `+91` because a human reads the field
 * back; a send-time link may not, because nobody does.
 */

/** The four shapes one Indian person will type for one Indian phone number. */
const SAME_NUMBER = ["9876543210", "+91 98765 43210", "098765 43210", "+919876543210"];

/** With separators an autofill or a contacts app is prone to inserting. */
const ALSO_THE_SAME_NUMBER = ["98765-43210", " 9876543210 ", "+91-98765-43210"];

type Failed = { success: false; error: Parameters<typeof firstIssueMessage>[0] };

function messageOf(result: Failed) {
  return firstIssueMessage(result.error);
}

describe("phoneSchema — the required form", () => {
  it.each(SAME_NUMBER)("normalises %j to +919876543210", (raw) => {
    const parsed = phoneSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toBe("+919876543210");
  });

  it.each(ALSO_THE_SAME_NUMBER)("normalises %j to +919876543210 as well", (raw) => {
    expect(phoneSchema.parse(raw)).toBe("+919876543210");
  });

  it("leaves a genuine international number untouched", () => {
    // A US number: ten digits *after* its country code, so an implementation that counted digits
    // instead of honouring the leading `+` would turn this into an Indian number.
    expect(phoneSchema.parse("+14155552671")).toBe("+14155552671");
    expect(phoneSchema.parse("+1 415 555 2671")).toBe("+14155552671");
    // Dialled the old way, from a phone that has never heard of `+`.
    expect(phoneSchema.parse("0014155552671")).toBe("+14155552671");
    // And one that is not ten digits nationally.
    expect(phoneSchema.parse("+442071838750")).toBe("+442071838750");
  });

  it("rejects something unusable rather than storing a stub", () => {
    for (const junk of ["abc", "12", "0", "+", "++91", "call me"]) {
      const parsed = phoneSchema.safeParse(junk);
      expect(parsed.success, `expected ${JSON.stringify(junk)} to be rejected`).toBe(false);
      if (parsed.success) continue;
      // The field's own wording, not zod's "Invalid input" — this is what a buyer reads.
      expect(messageOf(parsed)).toMatch(/valid phone number/i);
      expect(messageOf(parsed)).toContain("10 digits");
    }
  });

  it("rejects blank, and never turns it into +91 or +", () => {
    for (const blank of ["", "   "]) {
      const parsed = phoneSchema.safeParse(blank);
      expect(parsed.success).toBe(false);
      // The specific regression this suite exists for: normalizeE164("") returns "+".
      expect(parsed.success && parsed.data).not.toBe("+");
    }
  });

  it("rejects a pasted essay before it reaches the normaliser", () => {
    const parsed = phoneSchema.safeParse("9876543210".repeat(5));
    expect(parsed.success).toBe(false);
    expect(parsed.success === false && messageOf(parsed)).toMatch(/too long/i);
  });
});

describe("optionalPhoneSchema — blank still means 'not given'", () => {
  it("normalises a real number exactly like the required form", () => {
    for (const raw of [...SAME_NUMBER, ...ALSO_THE_SAME_NUMBER]) {
      expect(optionalPhoneSchema.parse(raw)).toBe("+919876543210");
    }
  });

  it("passes undefined through untouched", () => {
    const parsed = optionalPhoneSchema.safeParse(undefined);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toBeUndefined();
  });

  it("passes null through untouched", () => {
    const parsed = optionalPhoneSchema.safeParse(null);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toBeNull();
    expect(parsed.success && parsed.data).not.toBe("+91");
  });

  it("keeps an empty string empty — it is how a stored number is cleared", () => {
    for (const blank of ["", "   "]) {
      const parsed = optionalPhoneSchema.safeParse(blank);
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data).toBe("");
      expect(parsed.success && parsed.data).not.toBe("+");
      expect(parsed.success && parsed.data).not.toBe("+91");
    }
  });

  it("still refuses junk — optional is about absence, not about anything goes", () => {
    for (const junk of ["abc", "12", "+"]) {
      const parsed = optionalPhoneSchema.safeParse(junk);
      expect(parsed.success, `expected ${JSON.stringify(junk)} to be rejected`).toBe(false);
      if (parsed.success) continue;
      expect(messageOf(parsed)).toMatch(/valid phone number/i);
    }
  });
});

describe("the buyer box at checkout", () => {
  const cart = {
    eventId: "evt_1",
    items: [{ ticketTypeId: "tt_1", quantity: 1 }],
  };
  const buyer = { name: "Asha Menon", email: "asha@example.test" };

  it("takes a 10-digit number and hands the route E.164", () => {
    const parsed = checkoutHoldSchema.safeParse({
      ...cart,
      buyer: { ...buyer, phone: "98765 43210" },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.buyer.phone).toBe("+919876543210");
  });

  it("accepts an order with no phone at all", () => {
    const parsed = checkoutHoldSchema.safeParse({ ...cart, buyer });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.buyer.phone).toBeUndefined();
  });

  it("does not invent a number from a blank box", () => {
    const parsed = checkoutHoldSchema.safeParse({ ...cart, buyer: { ...buyer, phone: "" } });
    expect(parsed.success).toBe(true);
    // Blank, whatever shape it survives as — never "+91", which is what `Order.buyerPhone` would
    // otherwise hold for every buyer who skipped the field.
    expect(parsed.success && (parsed.data.buyer.phone ?? "")).toBe("");
  });

  it("rejects junk with the field's own message, naming the field", () => {
    const parsed = checkoutHoldSchema.safeParse({ ...cart, buyer: { ...buyer, phone: "abc" } });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]?.path).toEqual(["buyer", "phone"]);
    expect(messageOf(parsed)).toMatch(/valid phone number/i);
  });

  it("applies the same rule to a per-attendee phone", () => {
    const parsed = checkoutHoldSchema.safeParse({
      ...cart,
      buyer,
      attendees: [{ name: "Ravi", phone: "9876543210" }, { name: "Meera" }],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.attendees?.[0]?.phone).toBe("+919876543210");
    expect(parsed.success && parsed.data.attendees?.[1]?.phone).toBeUndefined();
  });
});

describe("the organization's support phone", () => {
  it("takes 10 digits and stores E.164", () => {
    const parsed = orgUpdateSchema.safeParse({ supportPhone: "9876543210" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.supportPhone).toBe("+919876543210");
  });

  it("still accepts the E.164 an existing organization already has", () => {
    expect(orgUpdateSchema.parse({ supportPhone: "+919876543210" }).supportPhone).toBe(
      "+919876543210"
    );
  });

  it("keeps '' so the column can still be cleared", () => {
    // `nullable()` in validations.ts maps "" to null (clear) and undefined to undefined (leave
    // alone). Normalising "" into "+" would publish a stub on every event page instead.
    const parsed = orgUpdateSchema.safeParse({ supportPhone: "" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.supportPhone).toBe("");
  });

  it("leaves the field absent when it is absent", () => {
    const parsed = orgUpdateSchema.safeParse({ name: "Forge Events" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && "supportPhone" in parsed.data).toBe(false);
  });

  it("rejects junk against the supportPhone path", () => {
    const parsed = orgUpdateSchema.safeParse({ supportPhone: "12" });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]?.path).toEqual(["supportPhone"]);
    expect(messageOf(parsed)).toMatch(/valid phone number/i);
  });
});

describe("the transfer claim form", () => {
  const claim = {
    claimToken: "c".repeat(32),
    attendeeName: "Ravi Kumar",
  };

  it("normalises the incoming holder's number", () => {
    const parsed = transferClaimSchema.safeParse({ ...claim, attendeePhone: "098765 43210" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.attendeePhone).toBe("+919876543210");
  });

  it("accepts a claim with no phone", () => {
    const parsed = transferClaimSchema.safeParse(claim);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.attendeePhone).toBeUndefined();
  });

  it("refuses text where a number belongs", () => {
    // Before this change the field was `z.string().max(20)` and `claimTransfer()` normalised it
    // unconditionally, so "call me" was written to `Ticket.attendeePhone` as "+" — an address
    // `notify()` would then attempt a WhatsApp send against.
    const parsed = transferClaimSchema.safeParse({ ...claim, attendeePhone: "call me" });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.error.issues[0]?.path).toEqual(["attendeePhone"]);
  });
});
