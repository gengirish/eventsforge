import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  prepareRegistrationUpload,
  storeRegistrationFile,
} from "@/lib/registration-uploads";
import { uploadRegistrationFile } from "@/lib/blob";
import { buildFieldSchema, type FormFieldDef } from "@/lib/registration-forms";

/**
 * The gate in front of `POST /api/checkout/upload` — the **second DoS-shaped endpoint** in this
 * codebase after `/api/checkout/hold`. It is public, unauthenticated, and it spends billed
 * storage before any money has changed hands, so what it refuses is the whole of its security.
 *
 * ── Why this file mocks Prisma rather than skipping without `DATABASE_URL` ────
 *
 * Every DB-gated suite here (`inventory`, `checkout`, `meal-coupons`) needs a real Postgres
 * because the thing under test *is* Postgres — a conditional UPDATE, a partial unique index, a
 * row lock. Nothing of the sort happens in `registration-uploads.ts`: it is two `findFirst`
 * reads and a branch. Skipping the file on a bare clone would hide the refusals in the exact CI
 * job (`bare`) that is meant to prove the app is safe with no integrations configured.
 *
 * The fake below applies the `where` clauses rather than ignoring them, which is what keeps the
 * refusal tests honest — a stub that always returned a fixture would make "a draft event is
 * refused" pass against an implementation with no `status` filter at all.
 *
 * `@/lib/blob` is mocked wholesale so no test here can reach `@vercel/blob`. What
 * `uploadRegistrationFile()` itself does with the bytes is `tests/unit/blob.test.ts`'s job; what
 * matters here is *whether it is called at all*.
 */

type EventRow = { id: string; status: string; endsAt: Date };
type FieldRow = {
  id: string;
  eventId: string;
  type: string;
  archivedAt: Date | null;
};

const db = vi.hoisted(() => ({
  events: [] as { id: string; status: string; endsAt: Date }[],
  fields: [] as { id: string; eventId: string; type: string; archivedAt: Date | null }[],
}));

/** Primitive equality per key, `null` included. Enough for the two `where` clauses in play. */
const matches = vi.hoisted(
  () => (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => row[key] === value)
);

vi.mock("@/lib/prisma", () => ({
  prisma: {
    event: {
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          db.events.find((row) => matches(row as unknown as Record<string, unknown>, where)) ?? null
      ),
    },
    registrationField: {
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          db.fields.find((row) => matches(row as unknown as Record<string, unknown>, where)) ?? null
      ),
    },
  },
}));

vi.mock("@/lib/blob", () => ({ uploadRegistrationFile: vi.fn() }));

const upload = vi.mocked(uploadRegistrationFile);

const NOW = new Date("2026-08-20T10:00:00.000Z");
const LATER = new Date("2026-08-25T10:00:00.000Z");
const EARLIER = new Date("2026-08-19T10:00:00.000Z");

const LIVE_EVENT: EventRow = { id: "ev_live", status: "PUBLISHED", endsAt: LATER };
const DRAFT_EVENT: EventRow = { id: "ev_draft", status: "DRAFT", endsAt: LATER };
const ENDED_EVENT: EventRow = { id: "ev_ended", status: "PUBLISHED", endsAt: EARLIER };

const FILE_FIELD: FieldRow = {
  id: "f_id_scan",
  eventId: "ev_live",
  type: "FILE",
  archivedAt: null,
};
const ARCHIVED_FIELD: FieldRow = {
  id: "f_archived",
  eventId: "ev_live",
  type: "FILE",
  archivedAt: new Date("2026-07-01T00:00:00.000Z"),
};
const TEXT_FIELD: FieldRow = { id: "f_name", eventId: "ev_live", type: "TEXT", archivedAt: null };
/** A perfectly real FILE field — on somebody else's event. */
const OTHER_EVENT_FIELD: FieldRow = {
  id: "f_other",
  eventId: "ev_other",
  type: "FILE",
  archivedAt: null,
};

function storedOk(over: Partial<{ url: string; pathname: string; contentType: string; sizeBytes: number }> = {}) {
  return {
    ok: true as const,
    url: "https://store.private.blob.vercel-storage.com/event/ev_live/reg/f_id_scan-9xQ.pdf",
    pathname: "event/ev_live/reg/f_id_scan-9xQ.pdf",
    contentType: "application/pdf",
    sizeBytes: 4096,
    ...over,
  };
}

function bytes(n = 32): ArrayBuffer {
  return new ArrayBuffer(n);
}

beforeEach(() => {
  db.events = [LIVE_EVENT, DRAFT_EVENT, ENDED_EVENT];
  db.fields = [FILE_FIELD, ARCHIVED_FIELD, TEXT_FIELD, OTHER_EVENT_FIELD];
  upload.mockReset();
  upload.mockResolvedValue(storedOk());
});

describe("prepareRegistrationUpload — the gate", () => {
  it("admits a live field on a published event that has not ended", async () => {
    const result = await prepareRegistrationUpload({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      now: NOW,
    });
    expect(result).toEqual({ ok: true, eventId: "ev_live", fieldId: "f_id_scan" });
  });

  /**
   * **The vagueness is the feature, and this test exists to stop someone "improving" it.**
   *
   * This endpoint takes no session and no org scope, so a specific error is an oracle: a caller
   * walking ids would learn which events exist as unpublished drafts — an organizer's unannounced
   * event, its very existence being the thing they have not published yet. The organizer-facing
   * routes are free to be precise because `requireRole()` has already run; this one is not.
   *
   * Asserting the two are *equal to each other* rather than just both `EVENT_UNAVAILABLE` is
   * deliberate: it fails if either grows its own reason later.
   */
  it("gives a missing event and a draft event the identical refusal, so it is not an id-walking oracle", async () => {
    const missing = await prepareRegistrationUpload({
      eventId: "ev_does_not_exist",
      fieldId: "f_id_scan",
      now: NOW,
    });
    const draft = await prepareRegistrationUpload({
      eventId: "ev_draft",
      fieldId: "f_id_scan",
      now: NOW,
    });

    expect(missing).toEqual({ ok: false, reason: "EVENT_UNAVAILABLE" });
    expect(draft).toEqual(missing);
  });

  /**
   * The same argument, one level down. A missing field, an archived one and a `TEXT` one are all
   * `FIELD_UNAVAILABLE`, so the shape of a draft-adjacent registration form cannot be mapped by
   * probing. And the field must belong to *this* event — without that conjunct the endpoint is
   * generic storage that anyone can address with any two strings.
   */
  it("gives a missing, archived, wrong-typed and wrong-event field the identical refusal", async () => {
    const base = { eventId: "ev_live", now: NOW };
    const missing = await prepareRegistrationUpload({ ...base, fieldId: "f_nope" });
    const archived = await prepareRegistrationUpload({ ...base, fieldId: "f_archived" });
    const wrongType = await prepareRegistrationUpload({ ...base, fieldId: "f_name" });
    const wrongEvent = await prepareRegistrationUpload({ ...base, fieldId: "f_other" });

    expect(missing).toEqual({ ok: false, reason: "FIELD_UNAVAILABLE" });
    expect(archived).toEqual(missing);
    expect(wrongType).toEqual(missing);
    expect(wrongEvent).toEqual(missing);
  });

  /**
   * An archived field is refused rather than 404ing the *answer* it already holds: `CLAUDE.md`
   * has `RegistrationField` archived and never deleted, so the row is still there and still
   * readable. What must stop is collecting anything new against it.
   */
  it("refuses an archived field even though the row still exists", async () => {
    const result = await prepareRegistrationUpload({
      eventId: "ev_live",
      fieldId: "f_archived",
      now: NOW,
    });
    expect(result.ok).toBe(false);
  });

  /**
   * `EVENT_ENDED` *is* distinguished, and that is not a contradiction of the rule above: a
   * PUBLISHED event is already listed on `/e/[slug]`, so its existence and its end time are
   * public. Nothing is disclosed, and the attendee gets an answer they can understand.
   */
  it("refuses a published event that has ended, and says so", async () => {
    const result = await prepareRegistrationUpload({
      eventId: "ev_ended",
      fieldId: "f_id_scan",
      now: NOW,
    });
    expect(result).toEqual({ ok: false, reason: "EVENT_ENDED" });
  });

  /**
   * The bound is `endsAt`, matching `takeHold()`'s `EVENT_ENDED` exactly. CLAUDE.md records what
   * clamping to `startsAt` cost on the UPI rail: an event sells until it *ends*, and a walk-up on
   * day three of a five-day event still has to be able to attach their ID.
   */
  it("bounds on endsAt, not startsAt — an event under way still collects attachments", async () => {
    db.events = [{ id: "ev_running", status: "PUBLISHED", endsAt: LATER }];
    db.fields = [{ id: "f_1", eventId: "ev_running", type: "FILE", archivedAt: null }];

    // Three days after it started, two before it ends.
    const result = await prepareRegistrationUpload({
      eventId: "ev_running",
      fieldId: "f_1",
      now: NOW,
    });
    expect(result.ok).toBe(true);
  });

  it("treats the instant of endsAt as ended, and one millisecond earlier as live", async () => {
    db.events = [{ id: "ev_edge", status: "PUBLISHED", endsAt: NOW }];
    db.fields = [{ id: "f_1", eventId: "ev_edge", type: "FILE", archivedAt: null }];

    const atEnd = await prepareRegistrationUpload({
      eventId: "ev_edge",
      fieldId: "f_1",
      now: NOW,
    });
    const justBefore = await prepareRegistrationUpload({
      eventId: "ev_edge",
      fieldId: "f_1",
      now: new Date(NOW.getTime() - 1),
    });

    expect(atEnd).toEqual({ ok: false, reason: "EVENT_ENDED" });
    expect(justBefore.ok).toBe(true);
  });

  /**
   * The event is checked before the field, which is what makes the field lookup safe to scope by
   * `event.id`. It also means a draft event never discloses anything about its form.
   */
  it("refuses a draft event without ever looking at its fields", async () => {
    db.fields = [{ id: "f_secret", eventId: "ev_draft", type: "FILE", archivedAt: null }];
    const result = await prepareRegistrationUpload({
      eventId: "ev_draft",
      fieldId: "f_secret",
      now: NOW,
    });
    expect(result).toEqual({ ok: false, reason: "EVENT_UNAVAILABLE" });
  });

  it("defaults to the real clock when no `now` is supplied", async () => {
    db.events = [
      { id: "ev_future", status: "PUBLISHED", endsAt: new Date(Date.now() + 60_000) },
      { id: "ev_past", status: "PUBLISHED", endsAt: new Date(Date.now() - 60_000) },
    ];
    db.fields = [
      { id: "f_1", eventId: "ev_future", type: "FILE", archivedAt: null },
      { id: "f_2", eventId: "ev_past", type: "FILE", archivedAt: null },
    ];

    expect((await prepareRegistrationUpload({ eventId: "ev_future", fieldId: "f_1" })).ok).toBe(
      true
    );
    expect(await prepareRegistrationUpload({ eventId: "ev_past", fieldId: "f_2" })).toEqual({
      ok: false,
      reason: "EVENT_ENDED",
    });
  });
});

describe("storeRegistrationFile — gate first, then spend", () => {
  /**
   * The ordering that makes the gate worth having. Every refusal must happen *before* the bytes
   * reach storage: this endpoint is anonymous and billed, so an implementation that stored first
   * and checked afterwards would let anyone with a URL fill the store, and the refusal it
   * returned would be a lie about what it had already written.
   */
  it.each([
    ["a draft event", { eventId: "ev_draft", fieldId: "f_id_scan" }, "EVENT_UNAVAILABLE"],
    ["a missing event", { eventId: "ev_nope", fieldId: "f_id_scan" }, "EVENT_UNAVAILABLE"],
    ["an ended event", { eventId: "ev_ended", fieldId: "f_id_scan" }, "EVENT_ENDED"],
    ["an archived field", { eventId: "ev_live", fieldId: "f_archived" }, "FIELD_UNAVAILABLE"],
    ["a non-FILE field", { eventId: "ev_live", fieldId: "f_name" }, "FIELD_UNAVAILABLE"],
    ["another event's field", { eventId: "ev_live", fieldId: "f_other" }, "FIELD_UNAVAILABLE"],
  ])("refuses %s without spending a byte of storage", async (_label, target, reason) => {
    const result = await storeRegistrationFile({
      ...target,
      fileName: "scan.pdf",
      bytes: bytes(),
      now: NOW,
    });

    expect(result).toEqual({ ok: false, reason });
    expect(upload).not.toHaveBeenCalled();
  });

  it("forwards the ids the database resolved, plus the attendee's filename and bytes", async () => {
    const payload = bytes(64);
    await storeRegistrationFile({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "passport.pdf",
      bytes: payload,
      now: NOW,
    });

    expect(upload).toHaveBeenCalledWith({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "passport.pdf",
      bytes: payload,
    });
  });

  /**
   * Every storage refusal reaches the caller unchanged. Collapsing them into one "upload failed"
   * would cost the attendee the only thing they can act on: `TYPE_MISMATCH` means rename the
   * file, `TOO_LARGE` means shrink it, and `NOT_CONFIGURED` means it is not their problem at all.
   */
  it.each(["NOT_CONFIGURED", "TOO_LARGE", "UNSUPPORTED_TYPE", "TYPE_MISMATCH", "CORRUPT", "WRITE_FAILED"] as const)(
    "passes a %s from storage through untranslated",
    async (reason) => {
      upload.mockResolvedValue({ ok: false, reason });
      const result = await storeRegistrationFile({
        eventId: "ev_live",
        fieldId: "f_id_scan",
        fileName: "scan.pdf",
        bytes: bytes(),
        now: NOW,
      });
      expect(result).toEqual({ ok: false, reason });
    }
  );

  it("returns the storage URL, size and content type as a FileAnswer", async () => {
    upload.mockResolvedValue(
      storedOk({ url: "https://store.private.blob.vercel-storage.com/x.pdf", sizeBytes: 12_345 })
    );

    const result = await storeRegistrationFile({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "passport.pdf",
      bytes: bytes(),
      now: NOW,
    });

    expect(result).toEqual({
      ok: true,
      answer: {
        url: "https://store.private.blob.vercel-storage.com/x.pdf",
        name: "passport.pdf",
        sizeBytes: 12_345,
        contentType: "application/pdf",
      },
    });
  });

  /**
   * The attendee's own filename survives, and the unguessable storage pathname does not replace
   * it. `FileAnswer.name` is what the organizer reads in the dashboard and what the download is
   * called — `f_id_scan-9xQ.pdf` tells them nothing about whose passport they are looking at.
   */
  it("keeps the attendee's filename rather than the storage pathname", async () => {
    const result = await storeRegistrationFile({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "Aadhaar front and back.pdf",
      bytes: bytes(),
      now: NOW,
    });

    expect(result.ok && result.answer.name).toBe("Aadhaar front and back.pdf");
    expect(result.ok && result.answer.name).not.toContain("f_id_scan-9xQ");
  });

  it("reports the size storage actually wrote, not the size that was sent", async () => {
    // An image is re-encoded on the way in, so the two genuinely differ. `FileAnswer.sizeBytes`
    // is re-validated against `MAX_FILE_BYTES` at `/api/checkout/hold`, so a stale number here
    // would fail a submission for a file that was stored perfectly well.
    upload.mockResolvedValue(storedOk({ sizeBytes: 900 }));
    const result = await storeRegistrationFile({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "scan.jpg",
      bytes: bytes(500_000),
      now: NOW,
    });
    expect(result.ok && result.answer.sizeBytes).toBe(900);
  });

  /**
   * The end-to-end property, and the reason the return type is `FileAnswer` rather than something
   * bespoke: the client drops this straight into its answer map and posts it to
   * `/api/checkout/hold`, where the *same* schema every hand-written payload meets re-validates
   * it from scratch. If what this returns cannot survive that trip, an attendee uploads a file,
   * waits, and is then told at submit that their answer is invalid — with nothing to change.
   *
   * Worth knowing what this does *not* prove: `FIELD_VALIDATORS.FILE` also refines on
   * `isAllowedFileName()`, and nothing in `storeRegistrationFile()` applies that to the name it
   * echoes back. A filename carrying a path separator, or one over `MAX_FILE_NAME_LENGTH`, is
   * stored and then refused at submit.
   */
  it("returns an answer the form engine's own FILE validator accepts", async () => {
    const field: FormFieldDef = {
      id: "f_id_scan",
      label: "ID proof",
      helpText: null,
      type: "FILE",
      scope: "PER_TICKET",
      required: true,
      sortOrder: 0,
      options: [],
      maxLength: null,
      ticketTypeIds: [],
      archivedAt: null,
    };

    const result = await storeRegistrationFile({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "passport.pdf",
      bytes: bytes(),
      now: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const parsed = buildFieldSchema([field]).safeParse({ f_id_scan: result.answer });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.f_id_scan).toEqual(result.answer);
  });

  it("uses the real clock when no `now` is supplied, so the route need not pass one", async () => {
    db.events = [{ id: "ev_live", status: "PUBLISHED", endsAt: new Date(Date.now() + 60_000) }];
    const result = await storeRegistrationFile({
      eventId: "ev_live",
      fieldId: "f_id_scan",
      fileName: "passport.pdf",
      bytes: bytes(),
    });
    expect(result.ok).toBe(true);
  });
});
