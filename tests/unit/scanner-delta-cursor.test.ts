import { describe, expect, it } from "vitest";
import { deltaTruncated, nextDeltaSince } from "@/lib/scanner-store";
import { MANIFEST_DELTA_LIMIT, MANIFEST_DELTA_OVERLAP_MS } from "@/lib/constants";
import { checkedInByLabel, CHECKED_IN_BY_MAX } from "@/lib/checkin";

/**
 * The delta cursor and the "Scanned by" label (scanner review, 2026-12-09).
 *
 * Every delta used to ask from the full download's `issuedAt`: each 60 s poll re-sent every
 * check-in of the shift, and past the route's row cap the newest never arrived. The phone now
 * asks from the last delta's cut, less an overlap, and downloads the whole list when a delta
 * comes back at the cap.
 */

describe("nextDeltaSince", () => {
  it("asks from the last delta's cut, less the overlap", () => {
    expect(
      nextDeltaSince({ issuedAt: "2026-12-09T10:00:00.000Z", deltaSince: "2026-12-09T13:00:00.000Z" })
    ).toBe(new Date(Date.parse("2026-12-09T13:00:00.000Z") - MANIFEST_DELTA_OVERLAP_MS).toISOString());
  });

  it("before any delta, from the full download's cut — with the same overlap", () => {
    // The overlap is what catches a check-in stamped before the cut and committed after it.
    expect(nextDeltaSince({ issuedAt: "2026-12-09T10:00:00.000Z" }, 60_000)).toBe("2026-12-09T09:59:00.000Z");
  });

  it("an unreadable cursor falls back to the download's cut rather than throwing", () => {
    expect(nextDeltaSince({ issuedAt: "2026-12-09T10:00:00.000Z", deltaSince: "nonsense" })).toBe(
      "2026-12-09T10:00:00.000Z"
    );
  });
});

describe("deltaTruncated", () => {
  it("any list at the cap means rows were left behind", () => {
    const full = new Array(MANIFEST_DELTA_LIMIT).fill(0);
    expect(deltaTruncated([[], full])).toBe(true);
    expect(deltaTruncated([[], full.slice(1)])).toBe(false);
    expect(deltaTruncated([[1, 2, 3]], 3)).toBe(true);
  });
});

describe("checkedInByLabel — never an email", () => {
  const admin = (name: string | null) => ({
    checkedInBy: { name, email: "owner@example.test" },
    checkInSource: "admin",
  });

  it("an admin with a name is named", () => {
    expect(checkedInByLabel(admin("Asha Admin"))).toBe("Asha Admin");
  });

  it("an admin with no profile name is 'an organizer' — the email used to ship to every door phone", () => {
    expect(checkedInByLabel(admin(""))).toBe("an organizer");
    expect(checkedInByLabel(admin(null))).toBe("an organizer");
    expect(checkedInByLabel(admin("   "))).toBe("an organizer");
  });

  it("a long name is capped below what the scanner's parser accepts", () => {
    expect(checkedInByLabel(admin("x".repeat(500))).length).toBe(CHECKED_IN_BY_MAX);
    expect(CHECKED_IN_BY_MAX).toBeLessThanOrEqual(200);
  });

  it("PIN scanners keep their label", () => {
    expect(checkedInByLabel({ checkedInBy: null, checkInSource: "pin:Gate 3" })).toBe("Gate 3");
  });
});
