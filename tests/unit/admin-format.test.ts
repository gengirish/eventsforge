import { describe, expect, it } from "vitest";
import {
  actorText,
  bpsToPercentInput,
  describeAction,
  draftFromOverrides,
  patchFromDraft,
  percentInputToBps,
  type LimitsDraft,
} from "@/components/admin/admin-format";

const MAX = { maxLiveEvents: 1000, maxSeatsPerEvent: 10_000_000 };

describe("the limits form → POST /api/admin/orgs/limits body", () => {
  it("round-trips stored overrides through the draft as an empty patch", () => {
    const stored = { maxLiveEvents: 3, maxSeatsPerEvent: null, fileQuestions: true };
    const draft = draftFromOverrides(stored);
    expect(draft).toEqual({
      maxLiveEvents: { mode: "number", value: "3" },
      maxSeatsPerEvent: { mode: "unlimited" },
      fileQuestions: { mode: "bool", value: true },
      razorpayConnect: { mode: "plan" },
    });
    expect(patchFromDraft(draft, stored, MAX)).toEqual({ ok: true, patch: {} });
  });

  it("sends only what changed: a new value, unlimited as null, and inherit for a row put back on the plan", () => {
    const stored = { maxLiveEvents: 3, fileQuestions: true };
    const draft: LimitsDraft = {
      maxLiveEvents: { mode: "plan" },
      maxSeatsPerEvent: { mode: "unlimited" },
      fileQuestions: { mode: "bool", value: true },
      razorpayConnect: { mode: "bool", value: false },
    };
    expect(patchFromDraft(draft, stored, MAX)).toEqual({
      ok: true,
      patch: { maxLiveEvents: "inherit", maxSeatsPerEvent: null, razorpayConnect: false },
    });
  });

  it("never sends inherit for a row that was not overridden", () => {
    expect(patchFromDraft(draftFromOverrides({}), {}, MAX)).toEqual({ ok: true, patch: {} });
  });

  it("refuses a number that is not a whole number of at least 1, or above the bound, naming the row", () => {
    const base = draftFromOverrides({});
    for (const value of ["0", "2.5", "-1", "abc", ""]) {
      expect(patchFromDraft({ ...base, maxSeatsPerEvent: { mode: "number", value } }, {}, MAX)).toMatchObject({
        ok: false,
        field: "maxSeatsPerEvent",
      });
    }
    expect(patchFromDraft({ ...base, maxLiveEvents: { mode: "number", value: "1001" } }, {}, MAX)).toMatchObject({
      ok: false,
      field: "maxLiveEvents",
      error: "At most 1,000",
    });
    expect(patchFromDraft({ ...base, maxSeatsPerEvent: { mode: "number", value: "1,500" } }, {}, MAX)).toEqual({
      ok: true,
      patch: { maxSeatsPerEvent: 1500 },
    });
  });
});

describe("fee inputs", () => {
  it("converts between bps and a percent input exactly", () => {
    expect(bpsToPercentInput(300)).toBe("3.00");
    expect(percentInputToBps("2.75")).toEqual({ ok: true, bps: 275 });
    expect(percentInputToBps("3%")).toEqual({ ok: true, bps: 300 });
    expect(percentInputToBps("0")).toEqual({ ok: true, bps: 0 });
    // 14.99 * 100 is 1498.999… in floating point; the rounding must not lose a basis point.
    expect(percentInputToBps("14.99")).toEqual({ ok: true, bps: 1499 });
  });

  it("refuses more than two decimals, negatives and anything over 25%", () => {
    expect(percentInputToBps("2.755").ok).toBe(false);
    expect(percentInputToBps("-1").ok).toBe(false);
    expect(percentInputToBps("25.01")).toMatchObject({ ok: false, error: "The fee cannot exceed 25%" });
    expect(percentInputToBps("").ok).toBe(false);
  });
});

describe("the change log in words", () => {
  it("describes each kind of change from its before and after", () => {
    expect(describeAction({ kind: "PLAN_SET", before: { plan: "FREE" }, after: { plan: "PARTNER" } })).toBe("Plan: Free → Partner");
    expect(
      describeAction({ kind: "LIMITS_SET", before: {}, after: { maxSeatsPerEvent: 500, maxLiveEvents: null } })
    ).toBe("Live events at once: plan default → Unlimited; Seats per event: plan default → 500 seats");
    expect(describeAction({ kind: "LIMITS_SET", before: { maxSeatsPerEvent: 500, fileQuestions: true }, after: {} })).toBe(
      "All limit overrides cleared"
    );
    expect(describeAction({ kind: "ORG_FEE_SET", before: { inherit: true }, after: { bps: 150, flatPaise: 0 } })).toBe(
      "Fee: platform rate → 1.50% of each paid order"
    );
    expect(describeAction({ kind: "PLATFORM_FEE_SET", before: null, after: { bps: 300, flatPaise: 300 } })).toBe(
      "Platform rate: unset → 3.00% + ₹3.00 per paid ticket"
    );
    expect(
      describeAction({ kind: "SETTLEMENT_CUT", before: null, after: { reference: "ST-ABC234", netPaise: 2405, orderCount: 1 } })
    ).toBe("Cut settlement ST-ABC234 for ₹24.05 (1 orders)");
    expect(
      describeAction({ kind: "SETTLEMENT_PAID", before: null, after: { settlementIds: ["a", "b"], utrReference: "UTR123" } })
    ).toBe("Marked 2 settlements paid — reference UTR123");
  });

  it("names the shared secret as such, never as a person", () => {
    expect(actorText({ actorKind: "ADMIN_SECRET", actorId: null, actorLabel: null })).toBe("ADMIN_SECRET (curl)");
    expect(actorText({ actorKind: "CLERK", actorId: "user_1", actorLabel: "ops@x.test" })).toBe("ops@x.test");
    expect(actorText({ actorKind: "CLERK", actorId: "user_1", actorLabel: null })).toBe("user_1");
  });
});
