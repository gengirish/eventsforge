import { describe, expect, it } from "vitest";
import {
  batchLine,
  manifestAgeLabel,
  orderPosition,
  verdictAnnouncement,
  verdictView,
  type CardVerdict,
  type VerdictContext,
} from "@/components/scan/verdict-copy";

/**
 * The words on the verdict card. `resolveScan()` decides which card; this file pins what each
 * card SAYS, because at a door the words are the decision a volunteer acts on. The three rules the
 * module's header names each have a block here.
 */

const NOW = Date.parse("2026-12-09T14:00:00.000Z");

const ctx = (over: Partial<VerdictContext> = {}): VerdictContext => ({
  manifest: {
    cachedAt: "2026-12-09T13:48:00.000Z",
    tickets: [
      { code: "EF-ABC123-01" },
      { code: "EF-ABC123-02" },
      { code: "EF-ABC123-03" },
      { code: "EF-ZZZ999-01" },
    ],
    meals: [{}, {}],
  },
  eventTitle: "Bengaluru Design Week",
  now: NOW,
  ...over,
});

const admit = (over: Partial<Extract<CardVerdict, { kind: "admit" }>> = {}): CardVerdict => ({
  kind: "admit",
  mode: "entry",
  ticketId: "tkt_2",
  couponId: null,
  code: "EF-ABC123-02",
  name: "Priya Sharma",
  tierName: "General",
  send: { mode: "code", code: "EF-ABC123-02" },
  pending: false,
  ...over,
});

const notFound = (
  over: Partial<Extract<CardVerdict, { kind: "not_found" }>> = {}
): CardVerdict => ({
  kind: "not_found",
  mode: "entry",
  reason: "UNKNOWN",
  input: "EF-ABC123-07",
  inputKind: "ticket",
  suggestions: [],
  serverLookup: true,
  ...over,
});

describe("every card has a word and a tone — colour never stands alone", () => {
  const all: CardVerdict[] = [
    admit(),
    admit({ mode: "food", couponId: "cpn_1" }),
    {
      kind: "already_in",
      mode: "entry",
      code: "EF-ABC123-01",
      name: "A",
      evidence: { source: "server", at: null, by: "Gate 2", unsynced: false },
    },
    {
      kind: "food_coupon_used",
      mode: "food",
      code: "M-1",
      name: "A",
      evidence: { source: "server", at: null, by: "Counter", unsynced: false },
    },
    { kind: "wrong_mode", mode: "entry", scanned: "food" },
    { kind: "no_list", mode: "entry" },
    { kind: "revoked", mode: "entry", code: "EF-X-01", name: "A" },
    { kind: "wrong_event", mode: "entry", code: "EF-X-01", name: "A" },
    ...(["UNKNOWN", "LOOKUP_FAILED", "NOT_ON_SERVER", "WRONG_KEY", "BAD_SIGNATURE", "MALFORMED"] as const).map(
      (reason) => notFound({ reason })
    ),
  ];
  it.each(all.map((v) => [v.kind + ("reason" in v ? `/${v.reason}` : "") + `/${v.mode}`, v] as const))(
    "%s",
    (_label, v) => {
      const view = verdictView(v, ctx());
      expect(view.word.length).toBeGreaterThan(0);
      expect(["admit", "repeat", "refuse", "info"]).toContain(view.tone);
    }
  );
});

describe("admit", () => {
  it("says Admit at a door and Give meal at a counter — never the same words", () => {
    expect(verdictView(admit(), ctx()).word).toBe("Admit");
    expect(verdictView(admit({ mode: "food", couponId: "cpn_1" }), ctx()).word).toBe("Give meal");
  });

  it("shows tier and code, and where this ticket sits on its order", () => {
    const view = verdictView(admit(), ctx());
    expect(view.tone).toBe("admit");
    expect(view.chips).toEqual([{ label: "General" }, { label: "EF-ABC123-02", mono: true }]);
    expect(view.lines).toContain("Ticket 2 of 3 on this order");
  });

  it("says out loud when the check-in has not reached the server yet", () => {
    expect(verdictView(admit({ pending: true }), ctx()).status).toBe("Saved on this phone · not yet synced");
    expect(verdictView(admit({ pending: false }), ctx()).status).toBeNull();
  });
});

describe("already in", () => {
  it("gives a time in HH:mm IST plus a relative time, who, and where it was recorded", () => {
    const view = verdictView(
      {
        kind: "already_in",
        mode: "entry",
        code: "EF-ABC123-01",
        name: "Priya Sharma",
        // 13:42 UTC = 19:12 IST, 18 min before NOW.
        evidence: { source: "manifest", at: "2026-12-09T13:42:00.000Z", by: "Gate 3", unsynced: false },
      },
      ctx()
    );
    expect(view.tone).toBe("repeat");
    expect(view.word).toBe("Already in");
    const first = view.rows.find((r) => r.label === "First check-in")?.value ?? "";
    expect(first).toMatch(/^19:12 · /);
    expect(first).toMatch(/18 min/);
    expect(view.rows).toContainEqual({ label: "Scanned by", value: "Gate 3" });
    expect(view.rows).toContainEqual({ label: "Recorded on", value: "Event list · synced" });
  });

  it("distinguishes this phone's own unsynced record", () => {
    const view = verdictView(
      {
        kind: "already_in",
        mode: "entry",
        code: "EF-ABC123-01",
        name: "A",
        evidence: { source: "this_phone", at: null, by: "Gate 1", unsynced: true },
      },
      ctx()
    );
    expect(view.rows).toContainEqual({ label: "Recorded on", value: "This phone · not yet synced" });
    // No time known → no time row, rather than an empty one.
    expect(view.rows.some((r) => r.label === "First check-in")).toBe(false);
  });

  it("a used meal coupon says Already collected", () => {
    const view = verdictView(
      {
        kind: "food_coupon_used",
        mode: "food",
        code: "M-1",
        name: "A",
        evidence: { source: "server", at: null, by: "Counter 2", unsynced: false },
      },
      ctx()
    );
    expect(view.word).toBe("Already collected");
    expect(view.rows).toContainEqual({ label: "Given by", value: "Counter 2" });
  });
});

describe("not on this list is not do-not-admit", () => {
  it("UNKNOWN is never 'Do not admit', and offers a re-download", () => {
    for (const inputKind of ["qr", "ticket", "order", "meal", "unrecognised"] as const) {
      const view = verdictView(notFound({ inputKind, input: inputKind === "qr" ? null : "X" }), ctx());
      expect(view.word).toBe("Not on this list");
      expect(view.word).not.toMatch(/do not/i);
      expect(view.action).toEqual({ kind: "redownload", label: "Re-download list" });
    }
  });

  it("explains the list's age and names the event in the box", () => {
    const view = verdictView(notFound(), ctx());
    expect(view.box?.title).toBe("Before turning them away");
    expect(view.box?.body).toContain("This phone's list has 4 tickets, downloaded 12 min ago.");
    expect(view.box?.body).toContain("“Bengaluru Design Week”");
  });

  it("falls back to 'this event' with no title from the server", () => {
    expect(verdictView(notFound(), ctx({ eventTitle: null })).box?.body).toContain("for this event");
  });

  it("shows at most three suggestions", () => {
    const suggestions = ["1", "2", "3", "4"].map((n) => ({ code: `EF-ABC123-0${n}`, name: `P${n}` }));
    expect(verdictView(notFound({ suggestions }), ctx()).suggestions).toHaveLength(3);
  });

  it("a camera scan shows no input — a payload is not a code", () => {
    expect(verdictView(notFound({ inputKind: "qr", input: null }), ctx()).input).toBeNull();
    expect(verdictView(notFound(), ctx()).input).toBe("EF-ABC123-07");
  });

  it("LOOKUP_FAILED says the server did not answer — and never that nobody was checked in", () => {
    // An abandoned request may still have committed on the server, so the card must not claim
    // nothing happened (review 2026-12-09).
    const view = verdictView(notFound({ reason: "LOOKUP_FAILED" }), ctx());
    expect(view.word).toBe("Couldn't check");
    expect(view.lines.join(" ")).toMatch(/did not answer in time/);
    expect(view.lines.join(" ")).not.toMatch(/nobody was checked in/i);
  });

  it("only the server's own 'no such code' and a bad signature read Do not admit", () => {
    expect(verdictView(notFound({ reason: "NOT_ON_SERVER" }), ctx()).word).toBe("Do not admit");
    expect(verdictView(notFound({ reason: "BAD_SIGNATURE", inputKind: "qr", input: null }), ctx()).word).toBe(
      "Do not admit"
    );
    expect(
      verdictView(notFound({ reason: "MALFORMED", mode: "food", inputKind: "qr", input: null }), ctx()).word
    ).toBe("No meal");
  });

  it("BAD_SIGNATURE and MALFORMED say different things", () => {
    const bad = verdictView(notFound({ reason: "BAD_SIGNATURE", inputKind: "qr", input: null }), ctx());
    const junk = verdictView(notFound({ reason: "MALFORMED", inputKind: "qr", input: null }), ctx());
    expect(bad.lines[0]).toMatch(/signature does not match/);
    expect(bad.box?.body).toMatch(/organizer/);
    expect(junk.lines[0]).toBe("This code is not one of ours.");
  });

  it("WRONG_KEY neither accuses nor admits: it is reached before any check, so a forged prefix lands here", () => {
    // `v2.<refunded id>.junk` reaches WRONG_KEY before the revoked check. The card used to say
    // "the code is probably fine — do not turn anyone away", which waved that through.
    const view = verdictView(notFound({ reason: "WRONG_KEY", inputKind: "qr", input: null }), ctx());
    expect(view.word).toBe("Can't verify");
    expect(view.word).not.toMatch(/do not/i);
    const all = [...view.lines, view.box?.body ?? ""].join(" ");
    expect(all).not.toMatch(/probably fine|turn anyone away/i);
    expect(all).toMatch(/don't let anyone in on this code/);
    expect(view.action?.kind).toBe("redownload");
    expect(view.searchable).toBe(true);
  });
});

describe("refusals and the wrong-mode card", () => {
  it("wrong mode is info, not a refusal, and offers the switch", () => {
    const view = verdictView({ kind: "wrong_mode", mode: "entry", scanned: "food" }, ctx());
    expect(view.tone).toBe("info");
    expect(view.lines).toContain("Nothing was recorded.");
    expect(view.action).toEqual({ kind: "switch_mode", to: "food", label: "Switch to Food coupon" });
  });

  it("wrong event names the event this phone is signed into", () => {
    const view = verdictView({ kind: "wrong_event", mode: "entry", code: "EF-X-01", name: "A" }, ctx());
    expect(view.word).toBe("Do not admit");
    expect(view.box?.body).toContain("“Bengaluru Design Week”");
  });

  it("a refunded ticket at a food counter says the ticket was refunded", () => {
    const view = verdictView({ kind: "revoked", mode: "food", code: "M-1", name: "A" }, ctx());
    expect(view.word).toBe("No meal");
    expect(view.lines[0]).toMatch(/ticket this meal belongs to/);
  });

  it("no list offers the download", () => {
    expect(verdictView({ kind: "no_list", mode: "entry" }, ctx()).action?.kind).toBe("redownload");
  });
});

describe("orderPosition", () => {
  const tickets = [{ code: "EF-ABC123-03" }, { code: "EF-ABC123-01" }, { code: "EF-ABC123-02" }, { code: "EF-ABC1234-01" }];
  it("counts siblings by reference, in code order, case-insensitively", () => {
    expect(orderPosition("ef-abc123-03", tickets)).toEqual({ index: 3, count: 3 });
  });
  it("does not count a longer reference that merely shares a prefix", () => {
    expect(orderPosition("EF-ABC1234-01", tickets)).toEqual({ index: 1, count: 1 });
  });
  it("returns null for a code with no -NN suffix or not on the list", () => {
    expect(orderPosition("GUEST-7", tickets)).toBeNull();
    expect(orderPosition("EF-ABC123-09", tickets)).toBeNull();
  });
});

describe("manifestAgeLabel", () => {
  const m = (cachedAt: string) => ({ cachedAt, tickets: [{ code: "a" }, { code: "b" }], meals: [{}] });
  it("minutes, hours and days, counting what the mode scans", () => {
    expect(manifestAgeLabel(m("2026-12-09T13:55:00.000Z"), "entry", NOW)).toBe(
      "This phone's list has 2 tickets, downloaded 5 min ago."
    );
    expect(manifestAgeLabel(m("2026-12-09T11:00:00.000Z"), "food", NOW)).toBe(
      "This phone's list has 1 meal coupon, downloaded 3 h ago."
    );
    expect(manifestAgeLabel(m("2026-12-07T14:00:00.000Z"), "entry", NOW)).toBe(
      "This phone's list has 2 tickets and is 2 days old."
    );
  });
  it("a clock behind the list never reports negative minutes", () => {
    expect(manifestAgeLabel(m("2026-12-09T14:05:00.000Z"), "entry", NOW)).toMatch(/downloaded 0 min ago/);
  });
  it("no list", () => {
    expect(manifestAgeLabel(null)).toBe("This phone has no list downloaded.");
  });
});

describe("search by name is offered only where the code found nobody", () => {
  it("UNKNOWN, LOOKUP_FAILED, NOT_ON_SERVER and WRONG_KEY offer it; nothing else does", () => {
    for (const reason of ["UNKNOWN", "LOOKUP_FAILED", "NOT_ON_SERVER"] as const) {
      expect(verdictView(notFound({ reason }), ctx()).searchable).toBe(true);
    }
    expect(verdictView(notFound({ reason: "WRONG_KEY", inputKind: "qr", input: null }), ctx()).searchable).toBe(true);
    for (const reason of ["BAD_SIGNATURE", "MALFORMED"] as const) {
      expect(verdictView(notFound({ reason, inputKind: "qr", input: null }), ctx()).searchable).toBe(false);
    }
    expect(verdictView(admit(), ctx()).searchable).toBe(false);
  });
});

describe("the recovered admit (review 2026-12-09)", () => {
  it("says the earlier try went through, so the volunteer knows why green follows 'Couldn't check'", () => {
    const view = verdictView(admit({ recovered: true, pending: false }), ctx());
    expect(view.tone).toBe("admit");
    expect(view.lines[0]).toMatch(/earlier try went through/);
    expect(verdictView(admit(), ctx()).lines.join(" ")).not.toMatch(/earlier try/);
  });
});

describe("batchLine", () => {
  const b = { reference: "EF-ABC123", admitted: 2, total: 3 };
  it("all, some, and some-but-not-this-one", () => {
    expect(batchLine({ ...b, admitted: 3 }, "admit")).toBe("All 3 on EF-ABC123 checked in.");
    expect(batchLine(b, "admit")).toBe("2 of 3 on EF-ABC123 checked in.");
    expect(batchLine(b, "refuse")).toBe("2 of 3 on EF-ABC123 checked in — not this one.");
    expect(batchLine(null, "admit")).toBeNull();
  });
});

describe("verdictAnnouncement — what a screen reader hears", () => {
  it("the word first, then the name, then the reason; no codes", () => {
    const text = verdictAnnouncement(verdictView(admit({ pending: true }), ctx()));
    expect(text).toBe("Admit. Priya Sharma. Ticket 2 of 3 on this order. Saved on this phone · not yet synced.");
    expect(text).not.toContain("EF-ABC123-02");
  });

  it("amber reads the time and who, so it settles the argument by ear", () => {
    const text = verdictAnnouncement(
      verdictView(
        {
          kind: "already_in",
          mode: "entry",
          code: "EF-ABC123-01",
          name: "Priya Sharma",
          evidence: { source: "manifest", at: "2026-12-09T13:42:00.000Z", by: "Gate 3", unsynced: false },
        },
        ctx()
      )
    );
    expect(text).toMatch(/^Already in\. Priya Sharma\. First check-in 19:12 · .*, scanned by Gate 3\.$/);
  });

  it("includes the batch line", () => {
    const text = verdictAnnouncement(verdictView(admit(), ctx()), { reference: "EF-ABC123", admitted: 2, total: 2 });
    expect(text).toContain("All 2 on EF-ABC123 checked in.");
  });

  it("a refusal says why", () => {
    expect(verdictAnnouncement(verdictView(notFound(), ctx()))).toBe(
      "Not on this list. No ticket matches this code on this phone's list."
    );
  });
});
