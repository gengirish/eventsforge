import { describe, expect, it } from "vitest";
import {
  ageInYearsAt,
  calendarDateIn,
  validateSubmission,
  type FormFieldDef,
} from "@/lib/registration-forms";

/**
 * Age floors and approximate option caps — PLAN-EVENT-PARITY.md Phase 3.
 *
 * Both are policy layered on top of a submission that has already parsed, and both are pure, so
 * everything worth asserting is reachable here without a database.
 *
 * The age rule is the one with a sharp edge. It refuses people *by definition* at the boundary,
 * so the boundary is where the tests live: the day before a birthday, the day of it, and 29
 * February — the three cases a naive `(now - dob) / 365.25` gets wrong, and it gets them wrong
 * for exactly the people being refused.
 */

const DOB = "field-dob";
const SIZE = "field-size";

function dobField(): FormFieldDef {
  return {
    id: DOB,
    label: "Date of birth",
    helpText: null,
    type: "DATE",
    scope: "PER_TICKET",
    required: true,
    sortOrder: 0,
    options: [],
    maxLength: null,
    ticketTypeIds: [],
    archivedAt: null,
  };
}

function sizeField(): FormFieldDef {
  return {
    id: SIZE,
    label: "T-shirt size",
    helpText: null,
    type: "SELECT",
    scope: "PER_TICKET",
    required: true,
    sortOrder: 1,
    options: ["S", "M", "L"],
    maxLength: null,
    ticketTypeIds: [],
    archivedAt: null,
  };
}

/**
 * Race day as a calendar date in the event's own zone — the Soldierathon's own, because that is
 * the event this was built for and the one that exposed the bug below.
 */
const RACE_DAY = "2026-09-27";

function submit(
  birthdays: string[],
  opts: { minAge?: number; dobFieldId?: string | null } = {}
) {
  return validateSubmission(
    [dobField()],
    { tickets: birthdays.map((b) => ({ ticketTypeId: "tier-21k", answers: { [DOB]: b } })) },
    {
      eligibility: {
        asOfDate: RACE_DAY,
        dateOfBirthFieldId:
          opts.dobFieldId === undefined ? DOB : opts.dobFieldId,
        minAgeByTicketType:
          opts.minAge === undefined ? {} : { "tier-21k": opts.minAge },
        tierNames: { "tier-21k": "Half Marathon 21 KM" },
      },
    }
  );
}

describe("ageInYearsAt — calendar arithmetic, not duration", () => {
  it("counts whole years by the calendar", () => {
    expect(ageInYearsAt("2000-09-27", RACE_DAY)).toBe(26);
  });

  /*
   * The boundary, from both sides. A duration-based age drifts by up to a day either way, and
   * the person it misjudges is precisely the one sitting on the limit.
   */
  it("is exact on the birthday itself", () => {
    expect(ageInYearsAt("2008-09-27", RACE_DAY)).toBe(18);
  });

  it("has not counted a birthday that falls the day after", () => {
    expect(ageInYearsAt("2008-09-28", RACE_DAY)).toBe(17);
  });

  it("has counted a birthday that fell the day before", () => {
    expect(ageInYearsAt("2008-09-26", RACE_DAY)).toBe(18);
  });

  /*
   * 29 February. `(now - dob) / 365.25` is wrong for these people, and there is no year in which
   * the answer is ambiguous by the calendar rule: the birthday has passed by 27 September.
   */
  it("handles a leap-day birthday", () => {
    expect(ageInYearsAt("2008-02-29", RACE_DAY)).toBe(18);
    expect(ageInYearsAt("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageInYearsAt("2008-02-29", "2026-03-01")).toBe(18);
  });

  /** Returns null rather than treating an unreadable birthday as age zero. */
  it.each(["", "not-a-date", "27/09/2008", "2008-09"])("refuses to guess at %j", (bad) => {
    expect(ageInYearsAt(bad, RACE_DAY)).toBeNull();
  });
});

describe("age floors", () => {
  it("accepts somebody exactly on the floor on the day", () => {
    // 18 on race day, to the day. The most likely person to be wrongly refused.
    expect(submit(["2008-09-27"], { minAge: 18 }).ok).toBe(true);
  });

  it("refuses somebody who turns 18 the day after the event", () => {
    const result = submit(["2008-09-28"], { minAge: 18 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(1);
    // The message has to name the tier and the floor: on an event with four categories at four
    // different floors, the useful next step is usually to change the ticket.
    expect(result.issues[0]!.message).toContain("Half Marathon 21 KM");
    expect(result.issues[0]!.message).toContain("18");
    expect(result.issues[0]!.message).toContain("17");
    // Attributed to the date-of-birth input, so it renders next to something changeable.
    expect(result.issues[0]!.fieldId).toBe(DOB);
    expect(result.issues[0]!.ticketIndex).toBe(0);
  });

  /*
   * Age is measured at the EVENT, not at purchase. Somebody buying in August for a September
   * race who turns 18 in between is eligible — and the alternative is turning them away at the
   * gate, having taken their money.
   */
  it("measures at the event, not at checkout", () => {
    const turnsEighteenBeforeRaceDay = "2008-09-01";
    expect(ageInYearsAt(turnsEighteenBeforeRaceDay, "2026-08-28")).toBe(17);
    expect(submit([turnsEighteenBeforeRaceDay], { minAge: 18 }).ok).toBe(true);
  });

  it("reports each under-age ticket in a multi-ticket order", () => {
    const result = submit(["2008-09-27", "2015-01-01", "2012-05-05"], { minAge: 18 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(2);
    expect(result.issues.map((i) => i.ticketIndex)).toEqual([1, 2]);
  });

  it("does nothing when the tier has no floor", () => {
    expect(submit(["2015-01-01"]).ok).toBe(true);
  });

  /*
   * A floor on an event that asks for no date of birth cannot be evaluated. Refusing every buyer
   * on a misconfigured tier is far worse than admitting one who is too young — the editor warns
   * instead.
   */
  it("does nothing when the event asks for no date of birth", () => {
    const result = validateSubmission(
      [],
      { tickets: [{ ticketTypeId: "tier-21k", answers: {} }] },
      {
        eligibility: {
          asOfDate: RACE_DAY,
          dateOfBirthFieldId: null,
          minAgeByTicketType: { "tier-21k": 18 },
        },
      }
    );
    expect(result.ok).toBe(true);
  });

  /*
   * A floor must not become a back-door `required`. If the question is optional and left blank
   * there is nothing to judge, and "you are too young" would be the wrong message for it.
   */
  it("does not use a floor to make an optional question mandatory", () => {
    const optionalDob = { ...dobField(), required: false };
    const result = validateSubmission(
      [optionalDob],
      { tickets: [{ ticketTypeId: "tier-21k", answers: {} }] },
      {
        eligibility: {
          asOfDate: RACE_DAY,
          dateOfBirthFieldId: DOB,
          minAgeByTicketType: { "tier-21k": 18 },
        },
      }
    );
    expect(result.ok).toBe(true);
  });

  /** Shape errors win: "that is not a date" and "you are too young" is two messages for one slip. */
  it("does not stack an age error on top of a malformed date", () => {
    const result = submit(["not-a-date"], { minAge: 18 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]!.message).not.toContain("open to ages");
  });
});

describe("approximate option caps", () => {
  function submitSizes(
    sizes: string[],
    limits: Record<string, number>,
    used: Record<string, number> = {}
  ) {
    return validateSubmission(
      [sizeField()],
      { tickets: sizes.map((v) => ({ ticketTypeId: "t", answers: { [SIZE]: v } })) },
      { optionUsage: { limits: { [SIZE]: limits }, used: { [SIZE]: used } } }
    );
  }

  it("accepts an option with room left", () => {
    expect(submitSizes(["M"], { M: 10 }, { M: 3 }).ok).toBe(true);
  });

  it("accepts the very last one", () => {
    expect(submitSizes(["M"], { M: 10 }, { M: 9 }).ok).toBe(true);
  });

  it("refuses an exhausted option and says so plainly", () => {
    const result = submitSizes(["M"], { M: 10 }, { M: 10 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]!.message).toContain("no longer available");
    expect(result.issues[0]!.fieldId).toBe(SIZE);
  });

  /*
   * The cart counts against itself. Three larges when two remain must be refused — checking each
   * ticket against the stored count alone would wave all three through, because each one looked
   * fine on its own.
   */
  it("counts this submission's own demand, not just what is already used", () => {
    expect(submitSizes(["L", "L"], { L: 5 }, { L: 3 }).ok).toBe(true);
    const result = submitSizes(["L", "L", "L"], { L: 5 }, { L: 3 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]!.message).toContain("Only 2 left");
  });

  it("reports an exhausted option once, not once per ticket", () => {
    const result = submitSizes(["M", "M", "M"], { M: 1 }, { M: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(1);
  });

  it("leaves uncapped options alone", () => {
    // Only M is capped; S and L are unlimited and must not be refused for lack of an entry.
    expect(submitSizes(["S", "L", "S"], { M: 1 }, { M: 1 }).ok).toBe(true);
  });

  it("does nothing when no caps are supplied at all", () => {
    const result = validateSubmission(
      [sizeField()],
      { tickets: [{ ticketTypeId: "t", answers: { [SIZE]: "M" } }] },
      {}
    );
    expect(result.ok).toBe(true);
  });
});

describe("race day is resolved in the event's own timezone", () => {
  /*
   * **This is a live bug, caught by probing the published Soldierathon and not by any test here.**
   *
   * `Event.startsAt` for a 05:00 IST flag-off is `2026-09-26T23:30:00Z` — the previous day in
   * UTC. Reducing that instant to a calendar date in UTC gave 26 September, so every entrant came
   * out a year young and anybody sitting exactly on the floor was refused: somebody turning 10 on
   * race day was told they were 9 and could not enter the 5 km.
   *
   * The original tests missed it because their fixture was `2026-09-27T00:00:00.000Z` — midnight
   * UTC, which happens to be the same calendar day in IST. A fixture that avoids the discrepancy
   * cannot detect it, which is the same shape as the truncated-HMAC bug CLAUDE.md records: both
   * sides of the comparison came from the same place.
   */
  const FLAG_OFF_0500_IST = new Date("2026-09-27T05:00:00+05:30");

  it("reduces an early-morning start to the local date, not the UTC one", () => {
    expect(FLAG_OFF_0500_IST.toISOString()).toBe("2026-09-26T23:30:00.000Z");
    expect(calendarDateIn(FLAG_OFF_0500_IST, "Asia/Kolkata")).toBe("2026-09-27");
    // What the broken version produced.
    expect(FLAG_OFF_0500_IST.toISOString().slice(0, 10)).toBe("2026-09-26");
  });

  it("admits somebody who turns exactly the floor age on race day", () => {
    const asOfDate = calendarDateIn(FLAG_OFF_0500_IST, "Asia/Kolkata");
    // Born 27 Sep 2016 → exactly 10 on 27 Sep 2026. Refused before the fix.
    expect(ageInYearsAt("2016-09-27", asOfDate)).toBe(10);

    const result = validateSubmission(
      [dobField()],
      { tickets: [{ ticketTypeId: "tier-5k", answers: { [DOB]: "2016-09-27" } }] },
      {
        eligibility: {
          asOfDate,
          dateOfBirthFieldId: DOB,
          minAgeByTicketType: { "tier-5k": 10 },
          tierNames: { "tier-5k": "5 KM Run/Walk" },
        },
      }
    );
    expect(result.ok).toBe(true);
  });

  it("still refuses somebody a day short", () => {
    const asOfDate = calendarDateIn(FLAG_OFF_0500_IST, "Asia/Kolkata");
    expect(ageInYearsAt("2016-09-28", asOfDate)).toBe(9);
  });

  /** A late-evening start in a zone behind UTC — the same trap from the other side. */
  it("handles a zone behind UTC too", () => {
    const lateNightNewYork = new Date("2026-09-27T21:00:00-04:00"); // 01:00Z on the 28th
    expect(lateNightNewYork.toISOString().slice(0, 10)).toBe("2026-09-28");
    expect(calendarDateIn(lateNightNewYork, "America/New_York")).toBe("2026-09-27");
  });
});
