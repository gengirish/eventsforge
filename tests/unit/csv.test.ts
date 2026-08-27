import { describe, expect, it } from "vitest";
import { csvCell, csvRow } from "@/lib/csv";

/**
 * `csvCell` was private to the orders export until the attendee export became a second caller.
 * It is a security control, not a formatting helper, and the attendee export is the more exposed
 * of its two callers — it carries attendee-typed free text (names, emergency contacts, "any
 * medical conditions?") into a file an organizer opens in Excel on the morning of an event.
 *
 * These tests pin the two rules and, more importantly, **the order they run in**. Swapping them
 * puts the formula-guard quote outside the CSV quotes for any value that needs both, which
 * breaks the record *and* defeats the guard — and does so only for values containing a comma,
 * which is exactly the sort of thing that survives a casual refactor.
 */

describe("csvCell — formula injection", () => {
  /*
   * The four characters Excel, Sheets and Numbers treat as "this cell is a formula". A `=cmd|…`
   * DDE payload in an attendee's name is a live attack on whoever opens the export.
   */
  it.each([
    ["=1+1", "'=1+1"],
    ["+1", "'+1"],
    ["-1", "'-1"],
    ["@SUM(A1)", "'@SUM(A1)"],
  ])("prefixes %j with an apostrophe", (input, expected) => {
    expect(csvCell(input)).toBe(expected);
  });

  it("neutralises a HYPERLINK payload", () => {
    expect(csvCell('=HYPERLINK("http://evil","click")')).toBe(
      `"'=HYPERLINK(""http://evil"",""click"")"`
    );
  });

  /*
   * The ordering assertion. A value that trips both rules must come back as
   * `"'=A,B"` — quote, apostrophe, content — and never `'"=A,B"`, where the apostrophe sits
   * outside the quoted field and is read as part of the delimiter run.
   */
  it("puts the formula guard inside the quotes, not outside them", () => {
    const cell = csvCell("=A,B");
    expect(cell).toBe(`"'=A,B"`);
    expect(cell.startsWith('"')).toBe(true);
    expect(cell.startsWith("'")).toBe(false);
  });

  it("leaves an ordinary value untouched", () => {
    expect(csvCell("Priya Sharma")).toBe("Priya Sharma");
    // A hyphen *inside* a value is not a leading one and must not be prefixed — otherwise every
    // double-barrelled name and every ISO date range picks up a stray apostrophe.
    expect(csvCell("2026-09-27")).toBe("2026-09-27");
    expect(csvCell("Anne-Marie")).toBe("Anne-Marie");
  });
});

describe("csvCell — CSV syntax", () => {
  it("quotes a value containing a comma", () => {
    expect(csvCell("Golconda, Hyderabad")).toBe('"Golconda, Hyderabad"');
  });

  it("doubles internal quotes and wraps", () => {
    expect(csvCell('she said "hi"')).toBe('"she said ""hi"""');
  });

  it.each(["a\nb", "a\r\nb", "a\rb"])("quotes a value containing a newline: %j", (input) => {
    expect(csvCell(input).startsWith('"')).toBe(true);
  });

  it("leaves an empty cell empty rather than quoting it", () => {
    expect(csvCell("")).toBe("");
  });
});

describe("csvRow", () => {
  /** RFC 4180, and what Excel expects. A bare `\n` is read as one record by some importers. */
  it("terminates with CRLF", () => {
    expect(csvRow(["a", "b"])).toBe("a,b\r\n");
  });

  it("encodes every cell rather than only the first", () => {
    expect(csvRow(["ok", "=evil", "x,y"])).toBe(`ok,'=evil,"x,y"\r\n`);
  });

  it("renders an empty row as just the terminator", () => {
    expect(csvRow([])).toBe("\r\n");
  });
});
