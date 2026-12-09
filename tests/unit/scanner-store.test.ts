import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  mergeEarliest,
  parseDeltaCheckIns,
  verifyAgainstManifest,
  type CachedManifest,
} from "@/lib/scanner-store";
import type { ManifestTicketDto } from "@/app/api/_dto";

/**
 * `verifyAgainstManifest` is the entire admit/reject decision at the door when there is no
 * network — which BLUEPRINT.md says is the normal case, not the exception. It runs on a phone
 * with no signing secret and no server to appeal to, so every one of its refusals has to be
 * both correct and *specific*: "wrong signing key" sends a volunteer to hit refresh, while
 * "forged" sends someone away from an event they paid for. Conflating the two is the bug this
 * file exists to catch.
 */

const ticket = (over: Partial<ManifestTicketDto> = {}): ManifestTicketDto => ({
  id: "tkt_alpha",
  code: "EF-AAA111-01",
  name: "Priya Sharma",
  tierName: "General",
  hmac: "sig-alpha",
  checkedInAt: null,
  checkedInBy: null,
  ...over,
});

const manifest = (over: Partial<CachedManifest> = {}): CachedManifest => ({
  eventId: "evt_1",
  keyVersion: "v1",
  issuedAt: "2026-08-01T10:00:00.000Z",
  ttlSeconds: 86_400,
  tickets: [ticket()],
  revoked: [],
  cachedAt: "2026-08-01T10:00:00.000Z",
  ...over,
});

describe("verifyAgainstManifest", () => {
  it("admits a ticket whose id and signature both match", () => {
    const result = verifyAgainstManifest("v1.tkt_alpha.sig-alpha", manifest());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ticket.name).toBe("Priya Sharma");
  });

  /**
   * The manifest ships a *truncated* digest (24 chars, `HMAC_TRUNC_CHARS` in the manifest
   * route) while the QR carries the full 43-char base64url one. Comparing the two for equality
   * makes every genuine ticket a `BAD_SIGNATURE` — a scanner that refuses the entire venue —
   * and the fixtures above cannot catch it, because they use the same short string on both
   * sides. So this case builds a realistic pair instead of a self-consistent one.
   */
  it("admits when the manifest holds only a truncated prefix of the QR's digest", () => {
    const full = createHmac("sha256", "secret").update("v1.tkt_alpha").digest("base64url");
    expect(full.length).toBeGreaterThan(24);

    const result = verifyAgainstManifest(
      `v1.tkt_alpha.${full}`,
      manifest({ tickets: [ticket({ hmac: full.slice(0, 24) })] })
    );

    expect(result).toMatchObject({ ok: true });
  });

  it("still refuses a digest that merely shares a prefix with a different one", () => {
    const full = createHmac("sha256", "secret").update("v1.tkt_alpha").digest("base64url");
    const forged = `${full.slice(0, 12)}${"x".repeat(full.length - 12)}`;

    const result = verifyAgainstManifest(
      `v1.tkt_alpha.${forged}`,
      manifest({ tickets: [ticket({ hmac: full.slice(0, 24) })] })
    );

    expect(result).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("refuses a payload whose digest is shorter than the stored prefix", () => {
    // Otherwise a one-character digest could pass by being a prefix of the stored value.
    const result = verifyAgainstManifest(
      "v1.tkt_alpha.sig",
      manifest({ tickets: [ticket({ hmac: "sig-alpha" })] })
    );
    expect(result).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("tolerates the whitespace a camera decode can carry", () => {
    expect(verifyAgainstManifest("  v1.tkt_alpha.sig-alpha\n", manifest()).ok).toBe(true);
  });

  it.each([
    ["not a qr at all"],
    ["v1.tkt_alpha"],
    ["v1.tkt_alpha.sig.extra"],
    [""],
    ["v1..sig-alpha"],
    ["v1.tkt_alpha."],
    [".tkt_alpha.sig-alpha"],
  ])("rejects %j as malformed", (payload) => {
    const result = verifyAgainstManifest(payload, manifest());
    expect(result).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("distinguishes a key rotation from a forgery", () => {
    // A genuine ticket signed under v2 against a v1 manifest. Calling this a forgery would
    // turn away a paying attendee for an operator mistake; the fix is to re-download.
    const result = verifyAgainstManifest("v2.tkt_alpha.sig-alpha", manifest());
    expect(result).toEqual({ ok: false, reason: "WRONG_KEY" });
  });

  it("checks the key version before anything else", () => {
    // Even a ticket that is not on the list at all must report WRONG_KEY first — under the
    // wrong key this manifest has no standing to call anything unknown.
    const result = verifyAgainstManifest("v2.tkt_ghost.whatever", manifest());
    expect(result).toEqual({ ok: false, reason: "WRONG_KEY" });
  });

  it("rejects a ticket revoked after the manifest was cut", () => {
    const result = verifyAgainstManifest(
      "v1.tkt_alpha.sig-alpha",
      manifest({ revoked: ["tkt_alpha"] })
    );
    expect(result).toEqual({ ok: false, reason: "REVOKED" });
  });

  it("prefers REVOKED over BAD_SIGNATURE for a refunded ticket", () => {
    // The refund is the real reason and the one the volunteer can explain at the door.
    const result = verifyAgainstManifest(
      "v1.tkt_alpha.tampered",
      manifest({ revoked: ["tkt_alpha"] })
    );
    expect(result).toEqual({ ok: false, reason: "REVOKED" });
  });

  it("reports an id that is not on the list as UNKNOWN", () => {
    const result = verifyAgainstManifest("v1.tkt_ghost.sig-alpha", manifest());
    expect(result).toEqual({ ok: false, reason: "UNKNOWN" });
  });

  it("rejects a real ticket id carrying someone else's signature", () => {
    // The forgery that matters: an attacker who has seen one valid QR and edits the id.
    const result = verifyAgainstManifest(
      "v1.tkt_alpha.sig-beta",
      manifest({ tickets: [ticket(), ticket({ id: "tkt_beta", hmac: "sig-beta" })] })
    );
    expect(result).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("compares the signature exactly", () => {
    // Case, truncation and extension all count. (Not trailing whitespace — that is trimmed
    // off the whole payload above, deliberately, because camera decodes carry it.)
    for (const forged of ["SIG-ALPHA", "sig-alph", "sig-alphaa", "sig -alpha"]) {
      expect(verifyAgainstManifest(`v1.tkt_alpha.${forged}`, manifest())).toEqual({
        ok: false,
        reason: "BAD_SIGNATURE",
      });
    }
  });

  it("refuses everything against an empty manifest", () => {
    const result = verifyAgainstManifest("v1.tkt_alpha.sig-alpha", manifest({ tickets: [] }));
    expect(result).toEqual({ ok: false, reason: "UNKNOWN" });
  });

  it("never returns a ticket the manifest does not contain", () => {
    // The property that makes a stolen scanner useless: verification can only ever hand back
    // a row the server already issued, so no payload can mint one.
    const m = manifest();
    for (const payload of ["v1.x.y", "v1.tkt_alpha.wrong", "junk", "v1.tkt_alpha.sig-alpha"]) {
      const result = verifyAgainstManifest(payload, m);
      if (result.ok) expect(m.tickets).toContain(result.ticket);
    }
  });
});

/**
 * The delta's `checkedIn` list (docs/scanner/PROPOSAL-progress.md §A), parsed at the boundary.
 * One unreadable row must not cost the phone the rest of the delta.
 */
describe("parseDeltaCheckIns", () => {
  it("keeps good rows and drops malformed ones individually", () => {
    expect(
      parseDeltaCheckIns([
        { ticketId: "tkt_a", checkedInAt: "2026-12-09T10:30:00.000Z", by: "Gate 3" },
        { ticketId: "", checkedInAt: "2026-12-09T10:31:00.000Z", by: "x" },
        { checkedInAt: "2026-12-09T10:32:00.000Z" },
        "tkt_b",
        null,
        { ticketId: "tkt_c", checkedInAt: "2026-12-09T10:33:00.000Z", by: null },
      ])
    ).toEqual([
      { ticketId: "tkt_a", at: "2026-12-09T10:30:00.000Z", by: "Gate 3" },
      { ticketId: "tkt_c", at: "2026-12-09T10:33:00.000Z", by: "another scanner" },
    ]);
  });

  it("an older server (field absent) yields nothing, not a throw", () => {
    expect(parseDeltaCheckIns(undefined)).toEqual([]);
    expect(parseDeltaCheckIns({})).toEqual([]);
  });

  it("an unparseable time keeps the record and drops only the time — it still refuses", () => {
    expect(parseDeltaCheckIns([{ ticketId: "tkt_a", checkedInAt: "yesterday", by: "Gate 1" }])).toEqual([
      { ticketId: "tkt_a", at: null, by: "Gate 1" },
    ]);
  });
});

describe("mergeEarliest", () => {
  const key = (r: { id: string }) => r.id;

  it("unions by key, keeping the earliest time per key", () => {
    const merged = mergeEarliest(
      key,
      [{ id: "a", at: "2026-12-09T10:30:00.000Z", by: "late" }],
      [
        { id: "a", at: "2026-12-09T10:00:00.000Z", by: "early" },
        { id: "b", at: "2026-12-09T11:00:00.000Z", by: "only" },
      ]
    );
    expect(merged.find((r) => r.id === "a")?.by).toBe("early");
    expect(merged).toHaveLength(2);
  });

  it("a real time beats a null one, in either order", () => {
    type R = { id: string; at: string | null; by: string };
    const timed: R = { id: "a", at: "2026-12-09T10:00:00.000Z", by: "timed" };
    const untimed: R = { id: "a", at: null, by: "untimed" };
    expect(mergeEarliest(key, [untimed], [timed])[0].by).toBe("timed");
    expect(mergeEarliest(key, [timed], [untimed])[0].by).toBe("timed");
  });

  it("never drops a record that only one side has — a check-in never un-happens", () => {
    const local = { id: "x", at: "2026-12-09T09:00:00.000Z", by: "cache" };
    expect(mergeEarliest(key, [local], [])).toEqual([local]);
  });
});
