import { describe, expect, it } from "vitest";
import { orgUpdateSchema } from "@/lib/validations";

/**
 * `orgUpdateSchema.payoutVpa` — the organizer's UPI payout address.
 *
 * Worth its own file rather than an assertion inside the API test: this is the only settings
 * field whose stored value is used verbatim to send money, and the failure it can produce is a
 * transfer to the wrong person that UPI cannot recall. What the schema can and cannot promise
 * is therefore pinned here explicitly, including the part it deliberately does not check.
 */

function parseVpa(payoutVpa: string) {
  return orgUpdateSchema.safeParse({ payoutVpa });
}

describe("orgUpdateSchema — payoutVpa", () => {
  it("accepts the handle@bank shapes real UPI apps issue", () => {
    for (const vpa of [
      "girish@okhdfcbank",
      "9876543210@ybl",
      "first.last@paytm",
      "some-name@axl",
      "some_name@ibl",
    ]) {
      expect(parseVpa(vpa).success, vpa).toBe(true);
    }
  });

  it("lowercases, so one destination cannot be stored as two different strings", () => {
    const parsed = parseVpa("  Girish@OKHDFCBank  ");
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.payoutVpa).toBe("girish@okhdfcbank");
  });

  it("rejects values that are not addressable at all", () => {
    for (const vpa of [
      "girish",              // no handle
      "@okhdfcbank",         // no name
      "girish@",             // no bank
      "girish@ok hdfc",      // whitespace inside
      "girish@@okhdfcbank",  // two separators
      "girish@bank1",        // digits are not valid in a UPI handle
      "a@ok",                // name shorter than 2
    ]) {
      expect(parseVpa(vpa).success, vpa).toBe(false);
    }
  });

  it("treats empty as 'not set' rather than invalid, so an organizer can clear it", () => {
    // The route maps "" to null via nullable(); rejecting it here would leave a VPA
    // un-removable through the settings form once entered.
    expect(parseVpa("").success).toBe(true);
  });

  it("cannot tell a valid VPA from the right one — the check is shape only", () => {
    // Not a gap to be fixed in the schema: ownership is only verifiable by the UPI app at
    // transfer time, which is why the settings form carries a warning to confirm the payee
    // name. Asserted so nobody later reads the regex as a safety guarantee.
    expect(parseVpa("astranger@okhdfcbank").success).toBe(true);
  });
});
