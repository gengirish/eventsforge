/**
 * `formatStampLine` and `zoneLabel` — line 2 of the ticket QR caption.
 *
 * **This file exists because nothing called these functions.** `qr-label.test.ts` pinned
 * `stamp: "SAT 05 SEP · 09:30 IST"` as a literal fixture and rendered it, so the renderer was
 * covered and the formatter was not: `zoneLabel()` shipped emitting `GMT+5:30` while six
 * places in the codebase documented `IST`, and every test stayed green because nothing ever
 * compared the two. Same shape as the truncated-HMAC bug `scanner.spec.ts` records — a fixture
 * that carries the same string on both sides of the comparison tests nothing.
 *
 * So: every assertion below is against the **real return value** of the function. The
 * `qr-label.test.ts` fixture now calls `formatStampLine` rather than transcribing it.
 *
 * ── The locale cascade is the load-bearing part ─────────────────────────────
 *
 * `zoneLabel` tries `["en-IN", "en-GB", "en-US"]` and keeps the first result that *names* the
 * zone instead of falling back to a numeric offset. No single locale's CLDR table covers every
 * zone an event can be created in, and the obvious future "simplify this back to one locale"
 * regresses it silently — a numeric offset is not wrong enough to look wrong. The table below
 * is one row per locale in the cascade plus the two ways the offset test can be got wrong
 * (a bare `GMT` is a real name, `GMT+1` is not).
 *
 * No DB, no network. The zone-name rows need ICU's full CLDR data, which a `small-icu` Node
 * build does not carry — that is a real absent dependency, so those rows skip themselves
 * rather than failing, per the house rule.
 */
import { describe, expect, it } from "vitest";

import { formatStampLine, zoneLabel } from "@/components/format";

/**
 * Probed straight off `Intl`, not off the code under test — asking `zoneLabel` whether
 * `zoneLabel` works is the tautology this whole file is about. A `small-icu` runtime answers
 * `GMT+1` here.
 */
const FULL_ICU = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  timeZoneName: "short",
})
  .formatToParts(new Date("2026-08-15T04:00:00.000Z"))
  .some((p) => p.type === "timeZoneName" && p.value === "BST");

/** 15 Aug 2026, 09:30 IST. Northern-hemisphere summer, so DST zones are in their summer name. */
const AUGUST = "2026-08-15T04:00:00.000Z";
/** 15 Jan 2026. Winter, so Europe/London is back on plain GMT. */
const JANUARY = "2026-01-15T04:00:00.000Z";

describe("zoneLabel — the locale cascade", () => {
  const rows: Array<[zone: string, iso: string, expected: string, why: string]> = [
    ["Asia/Kolkata", AUGUST, "IST", "en-IN, the first locale — the whole reason the cascade exists"],
    ["Europe/London", AUGUST, "BST", "en-GB; must not settle for en-IN's GMT+1"],
    ["Europe/London", JANUARY, "GMT", "a bare GMT is a name, not an offset — the cascade must stop on it"],
    ["America/New_York", AUGUST, "EDT", "reachable only via the third locale, en-US"],
    ["Asia/Dubai", AUGUST, "GST", "en-IN again"],
    ["UTC", AUGUST, "UTC", "a named label that starts with the letters GMT would be a trap; UTC is not"],
  ];

  for (const [zone, iso, expected, why] of rows) {
    it.skipIf(!FULL_ICU)(`labels ${zone} as ${expected} — ${why}`, () => {
      expect(zoneLabel(iso, zone)).toBe(expected);
    });
  }

  it.skipIf(!FULL_ICU)("never returns a bare numeric offset for a zone any locale can name", () => {
    for (const [zone, iso] of rows) {
      expect(zoneLabel(iso, zone)).not.toMatch(/^GMT[+-]/);
    }
  });

  it.skipIf(!FULL_ICU)("resolves per instant, not per zone — London is BST in August and GMT in January", () => {
    // A cache keyed on the zone alone would return whichever was asked for first, and the
    // wrong one is only wrong for half the year.
    expect(zoneLabel(AUGUST, "Europe/London")).toBe("BST");
    expect(zoneLabel(JANUARY, "Europe/London")).toBe("GMT");
    expect(zoneLabel(JANUARY, "Europe/London")).not.toBe(zoneLabel(AUGUST, "Europe/London"));
  });

  it("falls back to something printable for a zone no locale names", () => {
    // Etc/GMT-14 has no CLDR name in any locale; an offset is still a correct label, and the
    // caption must not end up with `undefined` in it either way.
    const label = zoneLabel(AUGUST, "Etc/GMT-14");
    expect(label.length).toBeGreaterThan(0);
    expect(label).not.toContain("undefined");
  });
});

describe("formatStampLine", () => {
  it.skipIf(!FULL_ICU)("is exactly 'SAT 15 AUG · 09:30 IST' for that instant in Asia/Kolkata", () => {
    // The real return value, character for character — not transcribed from a fixture.
    expect(formatStampLine(AUGUST, "Asia/Kolkata")).toBe("SAT 15 AUG · 09:30 IST");
  });

  it("holds its shape regardless of CLDR: uppercase weekday, padded day, short month, 24h clock, zone", () => {
    expect(formatStampLine(AUGUST, "Asia/Kolkata")).toMatch(
      /^[A-Z]{3} \d{2} [A-Z]{3,5} · \d{2}:\d{2} \S+$/u
    );
  });

  it("zero-pads the day and uses a 24-hour clock", () => {
    // 5 Sep, and 21:30 — the two places a naive `toLocaleString` drifts into "5" and "9:30 pm".
    const stamp = formatStampLine("2026-09-05T16:00:00.000Z", "Asia/Kolkata");
    expect(stamp.split(" ")[1]).toBe("05");
    expect(stamp).toContain("21:30");
    expect(stamp.toLowerCase()).not.toContain("pm");
  });

  it("separates date from time with U+00B7, the ident separator, not a hyphen", () => {
    // `svg.ts` splits line 3 on exactly " · "; line 2 uses the same mark and both faces have
    // to carry it. A hyphen here would be a different glyph and a different-looking caption.
    expect(formatStampLine(AUGUST, "Asia/Kolkata")).toContain(" · ");
  });

  it.skipIf(!FULL_ICU)("renders September as SEPT — en-GB's abbreviation, four letters", () => {
    // Recorded rather than assumed: three doc comments (CLAUDE.md, svg.ts, format.ts) and the
    // old qr-label fixture all say "SAT 05 SEP". The function has always said "SEPT". Nothing
    // downstream measures the caption by character count, so this is cosmetic — but it is
    // exactly the drift a transcribed fixture hides.
    expect(formatStampLine("2026-09-05T04:00:00.000Z", "Asia/Kolkata")).toBe("SAT 05 SEPT · 09:30 IST");
  });

  it("formats in the event's zone, not the runner's — the same instant, two stamps", () => {
    // 06 Sep 00:15 in Bengaluru is still 05 Sep in New York. A caption that used the server's
    // clock would put the wrong date on a ticket for exactly the events held late at night.
    const instant = "2026-09-05T18:45:00.000Z";
    const kolkata = formatStampLine(instant, "Asia/Kolkata");
    const newYork = formatStampLine(instant, "America/New_York");

    expect(kolkata).not.toBe(newYork);
    // Not merely a different zone suffix — a different weekday, day and clock.
    expect(kolkata.split(" · ")[0]).not.toBe(newYork.split(" · ")[0]);
    expect(kolkata.split(" · ")[1]).not.toBe(newYork.split(" · ")[1]);

    if (FULL_ICU) {
      expect(kolkata).toBe("SUN 06 SEPT · 00:15 IST");
      expect(newYork).toBe("SAT 05 SEPT · 14:45 EDT");
    }
  });

  it("carries the zone label the cascade resolved, for every zone in it", () => {
    for (const zone of ["Asia/Kolkata", "Europe/London", "America/New_York", "Asia/Dubai", "UTC"]) {
      expect(formatStampLine(AUGUST, zone).endsWith(` ${zoneLabel(AUGUST, zone)}`)).toBe(true);
    }
  });
});
