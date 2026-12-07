import { describe, expect, it } from "vitest";
import { describeUtrInput, normalizeUtr, UTR_LENGTH } from "@/lib/upi";

/**
 * QA P3-7: the UPI checkout's submit button is disabled until the UTR is valid, and nothing said
 * why. `describeUtrInput()` is the sentence shown under the field. The property that matters most
 * is agreement with `normalizeUtr()`: a hint saying "looks right" over a disabled button, or a
 * complaint under an enabled one, is worse than no hint.
 */
describe("describeUtrInput", () => {
  const ZWSP = String.fromCharCode(0x200b);
  const BOM = String.fromCharCode(0xfeff);

  const inputs = [
    "",
    "   ",
    "1",
    "12345678901",
    "123456789012",
    " 1234 5678 9012 ",
    `1234${ZWSP}56789012`,
    `${BOM}123456789012`,
    "1234567890123",
    "12345678901234567890",
    "UTR123456789",
    "1234-5678-9012",
    "12345678901a",
    "१२३४५६७८९०१२", // Devanagari digits: not what the bank printed
    "abc",
  ];

  it.each(inputs)("agrees with normalizeUtr on %j", (raw) => {
    const valid = normalizeUtr(raw) !== null;
    expect(describeUtrInput(raw) === null).toBe(valid);
  });

  it("asks for the reference when the box is empty or blank", () => {
    expect(describeUtrInput("")).toBe(`Enter the ${UTR_LENGTH}-digit UTR to continue.`);
    expect(describeUtrInput("   ")).toBe(`Enter the ${UTR_LENGTH}-digit UTR to continue.`);
  });

  it("counts digits while the buyer is still typing", () => {
    expect(describeUtrInput("123456789")).toBe("9 of 12 digits. 3 more to go.");
    // Spaces are stripped exactly as the validator strips them, so they do not count.
    expect(describeUtrInput("1234 5678")).toBe("8 of 12 digits. 4 more to go.");
  });

  it("says a UTR is numbers only when anything else is in it", () => {
    for (const raw of ["UTR123456789", "1234-5678-9012", "12345678901a", "१२३४५६७८९०१२"]) {
      expect(describeUtrInput(raw)).toMatch(/numbers only/);
    }
  });

  it("names the length when there are too many digits", () => {
    expect(describeUtrInput("1234567890123")).toBe(
      "That is 13 digits. A UTR is exactly 12, so check for an extra one."
    );
  });

  it("is null for a valid reference, including one pasted with separators", () => {
    expect(describeUtrInput("123456789012")).toBeNull();
    expect(describeUtrInput(" 1234 5678 9012 ")).toBeNull();
    expect(describeUtrInput(`1234${ZWSP}56789012`)).toBeNull();
  });
});
