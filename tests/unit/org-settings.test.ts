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

/**
 * `optionalUrl` — the shared shape behind `logoUrl`, `website`, and (in the event schemas)
 * `bannerUrl` and `onlineUrl`.
 */
describe("optional URL fields", () => {
  const parseLogo = (logoUrl: string) => orgUpdateSchema.safeParse({ logoUrl });

  /**
   * `z.url()` on its own validates parseability, not scheme, and happily accepts these. Both
   * are inert in an `<img src>`, which is where these values go today — but `optionalUrl` is
   * shared with `onlineUrl`, the meeting link shown to ticket holders, and the day one of these
   * reaches an `<a href>` is the day it stops being inert.
   */
  it("refuses a javascript: or data: URL, which z.url() alone accepts", () => {
    expect(parseLogo("javascript:alert(1)").success).toBe(false);
    expect(parseLogo("data:text/html,<script>alert(1)</script>").success).toBe(false);
  });

  it("refuses schemes that cannot render an image", () => {
    expect(parseLogo("ftp://example.com/logo.png").success).toBe(false);
    expect(parseLogo("mailto:someone@example.com").success).toBe(false);
  });

  /**
   * The other half, and the more important one. The paste-a-URL path is retained by design, so
   * an organizer hosting their own logo must keep working — including on a save that only
   * touched an unrelated field, because `orgUpdateSchema` revalidates the whole object.
   */
  it("still accepts an organizer's own https URL, and a plain http one", () => {
    expect(parseLogo("https://cdn.example.com/logo.png").success).toBe(true);
    expect(parseLogo("http://cdn.example.com/logo.png").success).toBe(true);
  });

  it("still accepts a Vercel Blob URL, which is what the upload route returns", () => {
    expect(
      parseLogo("https://abc.public.blob.vercel-storage.com/org/org_1/org-logo-x1y2.png").success
    ).toBe(true);
  });

  it("treats empty as 'not set', so a logo stays removable", () => {
    expect(parseLogo("").success).toBe(true);
  });

  it("refuses a URL long enough to be a payload rather than an address", () => {
    expect(parseLogo(`https://example.com/${"a".repeat(2100)}`).success).toBe(false);
  });
});
