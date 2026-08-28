import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PrismaClient, RegistrationField } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ALLOWED_FILE_EXTENSIONS,
  FIELD_TYPES,
  FORM_SNAPSHOT_VERSION,
  MAX_FILE_BYTES,
  buildAnswerRows,
  buildFieldSchema,
  describeFieldEditConflict,
  normalizeE164,
  parseAnswers,
  renderAnswers,
  restoreForm,
  snapshotForm,
  toFormFieldDef,
  usedOptionValues,
  validateSubmission,
  type FormFieldDef,
  type ValidatedSubmission,
} from "@/lib/registration-forms";

/**
 * Registration-form engine. Phase 4's deliverable.
 *
 * The suite is in two halves.
 *
 * **Pure** (always runs): the validation, snapshot and scoping rules. These need no database —
 * the whole point of `buildFieldSchema` is that it is a pure function of the field list, so a
 * test that needed a database to exercise it would be testing the wrong thing.
 *
 * **Real Postgres** (`describe.skipIf(!DATABASE_URL)`): everything touching persistence —
 * idempotent answer writes against the two unique constraints, and the gate itself, which is
 * only meaningful with real rows: archive a field mid-sale, then render a prior order.
 * BLUEPRINT.md §8: tests that need a real dependency skip rather than fail when it is absent.
 *
 * Run the database half with:
 *   npx dotenv -e .env.local -- vitest run tests/unit/registration-forms.test.ts
 *
 * ── What "client and server cannot disagree" is tested as ────────────────────
 *
 * Not "both call the same function" — that is trivially true by inspection and would still be
 * true if the client shipped a stale copy. The test builds the field definitions **twice**: once
 * the way the server has them (Prisma rows through `toFormFieldDef`) and once the way a browser
 * has them (the same objects after a JSON round trip through the API), then asserts the two
 * schemas return byte-identical verdicts for every payload in a table that covers every
 * `FieldType`. A divergence in serialisation — a Date that stringifies, a `Json?` column that
 * arrives as something other than an array — fails here rather than at a buyer's checkout.
 */

const RAW_DATABASE_URL = process.env.DATABASE_URL;
const TAG = `forms-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

let fieldSeq = 0;

/** A field definition as the server holds it. */
function def(overrides: Partial<FormFieldDef> & Pick<FormFieldDef, "type">): FormFieldDef {
  fieldSeq += 1;
  return {
    id: `fld_${String(fieldSeq).padStart(3, "0")}`,
    label: `Field ${fieldSeq}`,
    helpText: null,
    scope: "PER_TICKET",
    required: false,
    sortOrder: fieldSeq,
    options: [],
    maxLength: null,
    ticketTypeIds: [],
    archivedAt: null,
    ...overrides,
  };
}

/**
 * The same definitions after a trip through `NextResponse.json` and `fetch().json()`. This is
 * literally what the browser holds — if the wire format lost or reshaped anything, the schema
 * built from this diverges from the server's and the agreement test fails.
 */
function overTheWire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A `RegistrationField` row as Prisma returns it, for `toFormFieldDef`. */
function row(field: FormFieldDef, eventId = "evt_test"): RegistrationField {
  return {
    id: field.id,
    eventId,
    label: field.label,
    helpText: field.helpText,
    type: field.type,
    scope: field.scope,
    required: field.required,
    sortOrder: field.sortOrder,
    options: field.options.length > 0 ? field.options : null,
    maxLength: field.maxLength,
    ticketTypeIds: field.ticketTypeIds,
    archivedAt: field.archivedAt ? new Date(field.archivedAt) : null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    /*
     * `null` because `FormFieldDef` deliberately does not carry it. `FieldSemantic` says what a
     * field *means* and never changes how its answer is validated, stored or rendered — so it
     * has no business in the definition the form engine and the checkout renderer share. If it
     * ever appears in `FormFieldDef`, that is the moment to ask what rule needed it there.
     */
    semantic: null,
    // Same reasoning as `semantic`: a per-option cap is a property of the *event's supply*, not
    // of how one answer is rendered or validated, so it stays off `FormFieldDef`.
    optionLimits: null,
  };
}

const okFile = { url: "https://blob.example/x", name: "waiver.pdf", sizeBytes: 1024, contentType: "application/pdf" };

// ─────────────────────────────────────────────────────────────────────────────
// 1. The headline property — one schema, two callers, one verdict
// ─────────────────────────────────────────────────────────────────────────────

describe("buildFieldSchema: client and server cannot disagree", () => {
  /** One field of every `FieldType`, so the table below exercises all ten. */
  const fields: FormFieldDef[] = [
    def({ type: "TEXT", label: "Full name", required: true, maxLength: 20 }),
    def({ type: "TEXTAREA", label: "Notes" }),
    def({ type: "EMAIL", label: "Contact email", required: true }),
    def({ type: "PHONE", label: "Mobile", required: true }),
    def({ type: "NUMBER", label: "Age" }),
    def({ type: "SELECT", label: "T-shirt size", options: ["S", "M", "L"], required: true }),
    def({ type: "MULTISELECT", label: "Dietary needs", options: ["Vegan", "Jain", "Halal"] }),
    def({ type: "CHECKBOX", label: "Medical declaration", required: true }),
    def({ type: "DATE", label: "Date of birth" }),
    def({ type: "FILE", label: "ID proof" }),
  ];

  const byLabel = (label: string) => fields.find((f) => f.label === label)!.id;

  const complete: Record<string, unknown> = {
    [byLabel("Full name")]: "Asha Menon",
    [byLabel("Contact email")]: "Asha@Example.COM",
    [byLabel("Mobile")]: "98765 43210",
    [byLabel("T-shirt size")]: "M",
    [byLabel("Medical declaration")]: true,
  };

  const payloads: { name: string; payload: unknown }[] = [
    { name: "complete minimal", payload: complete },
    { name: "empty object", payload: {} },
    { name: "null", payload: null },
    { name: "every field answered", payload: {
        ...complete,
        [byLabel("Notes")]: "  vegetarian, aisle seat  ",
        [byLabel("Age")]: "34",
        [byLabel("Dietary needs")]: ["Halal", "Vegan"],
        [byLabel("Date of birth")]: "1992-03-04",
        [byLabel("ID proof")]: okFile,
      } },
    { name: "missing every required field", payload: { [byLabel("Notes")]: "hi" } },
    { name: "required checkbox left unticked", payload: { ...complete, [byLabel("Medical declaration")]: false } },
    { name: "select outside options", payload: { ...complete, [byLabel("T-shirt size")]: "XXL" } },
    { name: "multiselect outside options", payload: { ...complete, [byLabel("Dietary needs")]: ["Vegan", "Pescatarian"] } },
    { name: "text over maxLength", payload: { ...complete, [byLabel("Full name")]: "x".repeat(21) } },
    { name: "bad email", payload: { ...complete, [byLabel("Contact email")]: "not-an-email" } },
    { name: "unreachable phone", payload: { ...complete, [byLabel("Mobile")]: "12345" } },
    { name: "NaN number", payload: { ...complete, [byLabel("Age")]: NaN } },
    { name: "Infinity number", payload: { ...complete, [byLabel("Age")]: Infinity } },
    { name: "non-numeric number", payload: { ...complete, [byLabel("Age")]: "thirty" } },
    { name: "impossible date", payload: { ...complete, [byLabel("Date of birth")]: "1992-02-30" } },
    { name: "oversized file", payload: { ...complete, [byLabel("ID proof")]: { ...okFile, sizeBytes: MAX_FILE_BYTES + 1 } } },
    { name: "executable file", payload: { ...complete, [byLabel("ID proof")]: { ...okFile, name: "payload.exe" } } },
    { name: "blank strings everywhere", payload: Object.fromEntries(fields.map((f) => [f.id, ""])) },
    { name: "unknown keys", payload: { ...complete, not_a_field: "smuggled", __proto__: "x" } },
  ];

  it("covers every FieldType in the Prisma enum", () => {
    expect(new Set(fields.map((f) => f.type))).toEqual(new Set(FIELD_TYPES));
  });

  it.each(payloads)("$name → identical verdict on both sides", ({ payload }) => {
    // Server: Prisma rows, normalised the way every route does it.
    const serverFields = fields.map((f) => toFormFieldDef(row(f)));
    // Client: the same definitions after the API serialised them and the browser parsed them.
    const clientFields = overTheWire(serverFields);

    const server = buildFieldSchema(serverFields).safeParse(payload ?? {});
    const client = buildFieldSchema(clientFields).safeParse(payload ?? {});

    expect(client.success).toBe(server.success);
    if (server.success && client.success) {
      expect(client.data).toEqual(server.data);
    } else if (!server.success && !client.success) {
      expect(client.error.issues.map((i) => [i.path.join("."), i.message])).toEqual(
        server.error.issues.map((i) => [i.path.join("."), i.message])
      );
    }
  });

  it("required-field failures name the field the buyer saw, on both sides", () => {
    const serverFields = fields.map((f) => toFormFieldDef(row(f)));
    const clientFields = overTheWire(serverFields);

    const s = parseAnswers(serverFields, {});
    const c = parseAnswers(clientFields, {});

    expect(s.ok).toBe(false);
    expect(c.ok).toBe(false);
    if (s.ok || c.ok) return;

    expect(c.issues).toEqual(s.issues);
    expect(s.issues.map((i) => i.message)).toContain("Full name is required");
    expect(s.issues.map((i) => i.message)).toContain("Medical declaration must be accepted to continue");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Per-type rules
// ─────────────────────────────────────────────────────────────────────────────

describe("field validation rules", () => {
  const parse = (field: FormFieldDef, value: unknown) =>
    buildFieldSchema([field]).safeParse({ [field.id]: value });

  it("a SELECT value outside options is rejected, whatever the client rendered", () => {
    const f = def({ type: "SELECT", label: "Size", options: ["S", "M", "L"] });
    expect(parse(f, "M").success).toBe(true);
    expect(parse(f, "XXL").success).toBe(false);
    // Case and whitespace are not a licence to invent an option either.
    expect(parse(f, "m").success).toBe(false);
    expect(parse(f, ["M"]).success).toBe(false);
  });

  it("a MULTISELECT rejects unlisted values, repeats, and normalises to option order", () => {
    const f = def({ type: "MULTISELECT", options: ["Vegan", "Jain", "Halal"] });
    const ok = parse(f, ["Halal", "Vegan"]);
    expect(ok.success).toBe(true);
    // Stored in the organizer's option order, so two identical answers compare equal.
    expect(ok.success && ok.data[f.id]).toEqual(["Vegan", "Halal"]);
    expect(parse(f, ["Vegan", "Paleo"]).success).toBe(false);
    expect(parse(f, ["Vegan", "Vegan"]).success).toBe(false);
  });

  it("a required CHECKBOX must be ticked, not merely present", () => {
    const required = def({ type: "CHECKBOX", label: "Waiver", required: true });
    expect(parse(required, true).success).toBe(true);
    expect(parse(required, false).success).toBe(false);
    expect(parse(required, undefined).success).toBe(false);
    expect(buildFieldSchema([required]).safeParse({}).success).toBe(false);

    const result = parse(required, false);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toBe("Waiver must be accepted to continue");
    }

    // An optional consent box left unticked is a real answer of "no", not a blank.
    const optional = def({ type: "CHECKBOX", required: false });
    const unticked = parse(optional, false);
    expect(unticked.success).toBe(true);
    expect(unticked.success && unticked.data[optional.id]).toBe(false);
  });

  it("NUMBER rejects NaN and Infinity and non-numeric strings", () => {
    const f = def({ type: "NUMBER" });
    expect(parse(f, 34).success).toBe(true);
    expect(parse(f, "34").success).toBe(true);
    expect(parse(f, NaN).success).toBe(false);
    expect(parse(f, Infinity).success).toBe(false);
    expect(parse(f, -Infinity).success).toBe(false);
    expect(parse(f, "thirty").success).toBe(false);
    expect(parse(f, "0x10").success).toBe(false);
    expect(parse(f, "1e999").success).toBe(false);
    expect(parse(f, "1".repeat(40)).success).toBe(false);
  });

  it("maxLength is enforced on text, and never exceeds the type's own ceiling", () => {
    const capped = def({ type: "TEXT", maxLength: 5 });
    expect(parse(capped, "12345").success).toBe(true);
    expect(parse(capped, "123456").success).toBe(false);

    // A field claiming a 1,000,000-character cap still cannot exceed the TEXT ceiling.
    const absurd = def({ type: "TEXT", maxLength: 1_000_000 });
    expect(parse(absurd, "x".repeat(501)).success).toBe(false);
  });

  it("PHONE normalises to E.164", () => {
    const f = def({ type: "PHONE" });
    for (const input of [
      "9876543210",
      "09876543210",
      "+91 98765 43210",
      "+91-98765-43210",
      "0091 9876543210",
      "  +919876543210  ",
    ]) {
      const r = parse(f, input);
      expect(r.success, `${input} should normalise`).toBe(true);
      expect(r.success && r.data[f.id]).toBe("+919876543210");
    }

    expect(parse(f, "12345").success).toBe(false);
    expect(parse(f, "not a phone").success).toBe(false);
    expect(normalizeE164("98765 43210")).toBe("+919876543210");
  });

  it("EMAIL is lowercased and trimmed so one attendee is one row", () => {
    const f = def({ type: "EMAIL" });
    const r = parse(f, "  Asha.Menon@Example.COM ");
    expect(r.success && r.data[f.id]).toBe("asha.menon@example.com");
    expect(parse(f, "asha@").success).toBe(false);
  });

  it("DATE accepts a calendar date and rejects one that does not exist", () => {
    const f = def({ type: "DATE" });
    expect(parse(f, "1992-03-04").success).toBe(true);
    // A native datetime picker's value is truncated to the day.
    const dt = parse(f, "1992-03-04T00:00:00.000Z");
    expect(dt.success && dt.data[f.id]).toBe("1992-03-04");
    expect(parse(f, "1992-02-30").success).toBe(false);
    expect(parse(f, "04/03/1992").success).toBe(false);
  });

  it("FILE references over 5 MB or with a disallowed extension are rejected", () => {
    const f = def({ type: "FILE", label: "ID proof" });

    expect(parse(f, okFile).success).toBe(true);
    expect(parse(f, { ...okFile, sizeBytes: MAX_FILE_BYTES }).success).toBe(true);

    // 6 MB.
    expect(parse(f, { ...okFile, sizeBytes: 6 * 1024 * 1024 }).success).toBe(false);
    expect(parse(f, { ...okFile, sizeBytes: 0 }).success).toBe(false);

    // The extension allowlist. A content-type claiming to be a PDF changes nothing — the
    // filename is not evidence either way, which is why the upload route re-checks the bytes.
    expect(parse(f, { ...okFile, name: "payload.exe" }).success).toBe(false);
    expect(parse(f, { ...okFile, name: "payload.exe", contentType: "application/pdf" }).success).toBe(false);
    expect(parse(f, { ...okFile, name: "noextension" }).success).toBe(false);
    expect(parse(f, { ...okFile, name: "../../etc/passwd.pdf" }).success).toBe(false);

    // A bare URL is not a reference — size and name are what make it checkable.
    expect(parse(f, "https://blob.example/x").success).toBe(false);

    for (const ext of ALLOWED_FILE_EXTENSIONS) {
      expect(parse(f, { ...okFile, name: `scan.${ext}` }).success, ext).toBe(true);
      expect(parse(f, { ...okFile, name: `SCAN.${ext.toUpperCase()}` }).success, ext).toBe(true);
    }
  });

  it("a SELECT with no configured options can never be satisfied by an invented value", () => {
    const f = def({ type: "SELECT", options: [] });
    expect(parse(f, "anything").success).toBe(false);
  });

  it("archived fields are excluded from the live form but re-includable for history", () => {
    const live = def({ type: "TEXT", required: true });
    const gone = def({ type: "TEXT", required: true, archivedAt: "2026-05-01T00:00:00.000Z" });

    expect(buildFieldSchema([live, gone]).safeParse({ [live.id]: "x" }).success).toBe(true);
    expect(
      buildFieldSchema([live, gone], { includeArchived: true }).safeParse({ [live.id]: "x" }).success
    ).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Scope routing and tier scoping
// ─────────────────────────────────────────────────────────────────────────────

describe("scope routing and ticketTypeIds", () => {
  const TIER_A = "tier_a";
  const TIER_B = "tier_b";

  it("a field bound to tier A is not required when only tier B is in the cart", () => {
    const vipOnly = def({
      type: "TEXT",
      label: "Dinner preference",
      required: true,
      scope: "PER_TICKET",
      ticketTypeIds: [TIER_A],
    });
    const everyone = def({ type: "TEXT", label: "Full name", required: true, scope: "PER_TICKET" });
    const fields = [vipOnly, everyone];

    // GA only: the VIP question is not on the form at all.
    const gaOnly = validateSubmission(fields, {
      tickets: [{ ticketTypeId: TIER_B, answers: { [everyone.id]: "Asha" } }],
    });
    expect(gaOnly.ok).toBe(true);

    // The same payload against a VIP seat is refused, because there the field does apply.
    const vip = validateSubmission(fields, {
      tickets: [{ ticketTypeId: TIER_A, answers: { [everyone.id]: "Asha" } }],
    });
    expect(vip.ok).toBe(false);
    if (!vip.ok) {
      expect(vip.issues.map((i) => i.message)).toContain("Dinner preference is required");
      expect(vip.issues[0].ticketIndex).toBe(0);
    }

    // A mixed cart: required on the VIP seat, absent on the GA seat, in one order.
    const mixed = validateSubmission(fields, {
      tickets: [
        { ticketTypeId: TIER_A, answers: { [everyone.id]: "Asha", [vipOnly.id]: "Jain thali" } },
        { ticketTypeId: TIER_B, answers: { [everyone.id]: "Ravi" } },
      ],
    });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.value.tickets[0].answers[vipOnly.id]).toBe("Jain thali");
      expect(mixed.value.tickets[1].answers[vipOnly.id]).toBeUndefined();
    }
  });

  it("an empty ticketTypeIds means every tier", () => {
    const f = def({ type: "TEXT", required: true, ticketTypeIds: [] });
    const r = validateSubmission([f], { tickets: [{ ticketTypeId: "anything", answers: {} }] });
    expect(r.ok).toBe(false);
  });

  it("PER_ORDER answers attach to the order and PER_TICKET answers to each ticket", () => {
    const company = def({ type: "TEXT", label: "Company", scope: "PER_ORDER", required: true });
    const gst = def({ type: "TEXT", label: "GSTIN", scope: "PER_ORDER" });
    const name = def({ type: "TEXT", label: "Attendee name", scope: "PER_TICKET", required: true });
    const size = def({ type: "SELECT", label: "Size", scope: "PER_TICKET", options: ["S", "M"], required: true });
    const fields = [company, gst, name, size];

    const submission = validateSubmission(fields, {
      order: { [company.id]: "Acme Ltd", [gst.id]: "29ABCDE1234F1Z5" },
      tickets: Array.from({ length: 4 }, (_, i) => ({
        ticketTypeId: TIER_A,
        answers: { [name.id]: `Attendee ${i + 1}`, [size.id]: i % 2 === 0 ? "S" : "M" },
      })),
    });
    expect(submission.ok).toBe(true);
    if (!submission.ok) return;

    const rows = buildAnswerRows({
      orderId: "ord_1",
      fields,
      submission: submission.value,
      ticketIds: ["tkt_1", "tkt_2", "tkt_3", "tkt_4"],
    });

    // BLUEPRINT.md §4.5's arithmetic: 4 tickets × 2 per-ticket fields = 8 ticket rows,
    // plus 2 per-order rows. Never 2, never 40.
    const perTicket = rows.filter((r) => r.ticketId !== null);
    const perOrder = rows.filter((r) => r.orderId !== null);
    expect(perTicket).toHaveLength(8);
    expect(perOrder).toHaveLength(2);

    // Exactly one parent per row — never both, never neither.
    for (const r of rows) {
      expect(Number(r.orderId !== null) + Number(r.ticketId !== null)).toBe(1);
    }

    // Each ticket got its own two answers, in its own name.
    expect(perTicket.filter((r) => r.ticketId === "tkt_3")).toHaveLength(2);
    expect(perTicket.find((r) => r.ticketId === "tkt_3" && r.fieldId === name.id)?.value).toBe(
      "Attendee 3"
    );
  });

  it("a blank optional field produces no row rather than an empty one", () => {
    const gst = def({ type: "TEXT", label: "GSTIN", scope: "PER_ORDER" });
    const s = validateSubmission([gst], { order: { [gst.id]: "   " }, tickets: [] });
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(buildAnswerRows({ orderId: "o", fields: [gst], submission: s.value, ticketIds: [] })).toHaveLength(0);
  });

  it("misaligned ticket ids are a programming error and throw", () => {
    const name = def({ type: "TEXT", scope: "PER_TICKET" });
    const submission: ValidatedSubmission = {
      order: {},
      tickets: [{ ticketTypeId: "t", answers: { [name.id]: "Asha" } }],
    };
    expect(() =>
      buildAnswerRows({ orderId: "o", fields: [name], submission, ticketIds: ["a", "b"] })
    ).toThrow(/ticket ids/);
    expect(() =>
      buildAnswerRows({ orderId: "o", fields: [], submission, ticketIds: ["a"] })
    ).toThrow(/no definition/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Snapshot and restore
// ─────────────────────────────────────────────────────────────────────────────

describe("snapshotForm / restoreForm", () => {
  it("survives the field being archived, renamed, reordered and re-optioned", () => {
    const size = def({ type: "SELECT", label: "T-shirt size", options: ["S", "M", "L"], sortOrder: 0 });
    const name = def({ type: "TEXT", label: "Full name", sortOrder: 1 });

    const snapshot = snapshotForm([size, name]);
    const stored = overTheWire(snapshot); // as it lands in Order.formSnapshot (Json)

    // Three months of organizer edits: renamed, options culled, reordered, archived.
    const mutated: FormFieldDef[] = [
      { ...size, label: "Merch size", options: ["M"], sortOrder: 9, archivedAt: "2026-06-01T00:00:00.000Z" },
      { ...name, label: "Name", sortOrder: 0 },
    ];

    // Rendering this order off the *live* list loses the answer two different ways: the field is
    // gone from the form entirely, and forcing it back in rejects the value because "L" is no
    // longer an option. Either way the export would be wrong.
    const live = buildFieldSchema(mutated).safeParse({ [size.id]: "L" });
    expect(live.success && live.data[size.id]).toBeUndefined();
    expect(buildFieldSchema(mutated, { includeArchived: true }).safeParse({ [size.id]: "L" }).success).toBe(false);

    // The restored form still validates the answer the attendee actually gave, under the label
    // and the order they actually saw.
    const restored = restoreForm(stored);
    expect(restored.fields.map((f) => f.label)).toEqual(["T-shirt size", "Full name"]);
    const replayed = buildFieldSchema(restored.fields).safeParse({ [size.id]: "L" });
    expect(replayed.success).toBe(true);
    expect(replayed.success && replayed.data[size.id]).toBe("L");
  });

  it("scopes to the cart's tiers so a GA buyer's export carries no VIP column", () => {
    const ga = def({ type: "TEXT", label: "Name" });
    const vip = def({ type: "TEXT", label: "Dinner preference", ticketTypeIds: ["tier_a"] });

    const snapshot = snapshotForm([ga, vip], { ticketTypeIds: ["tier_b"] });
    expect(snapshot.fields.map((f) => f.id)).toEqual([ga.id]);
    expect(snapshot.ticketTypeIds).toEqual(["tier_b"]);
  });

  it("excludes fields already archived when the buyer saw the form", () => {
    const live = def({ type: "TEXT" });
    const gone = def({ type: "TEXT", archivedAt: "2026-01-01T00:00:00.000Z" });
    expect(snapshotForm([live, gone]).fields.map((f) => f.id)).toEqual([live.id]);
  });

  it("carries a version marker and refuses one it does not understand", () => {
    const snapshot = snapshotForm([def({ type: "TEXT" })]);
    expect(snapshot.version).toBe(FORM_SNAPSHOT_VERSION);

    expect(() => restoreForm({ ...snapshot, version: 99 })).toThrow(/version 99/);
    expect(() => restoreForm({ nonsense: true })).toThrow(/not a readable form snapshot/);
    expect(() => restoreForm("[]")).toThrow(/not a readable form snapshot/);
  });

  it("an order with no snapshot restores to an empty form rather than throwing", () => {
    expect(restoreForm(null).fields).toEqual([]);
    expect(restoreForm(undefined).fields).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Rendering an old order
// ─────────────────────────────────────────────────────────────────────────────

describe("renderAnswers", () => {
  it("renders every stored type through the snapshot, in the order the buyer saw", () => {
    const fields = [
      def({ type: "TEXT", label: "Name", sortOrder: 0 }),
      def({ type: "MULTISELECT", label: "Diet", options: ["Vegan", "Jain"], sortOrder: 1 }),
      def({ type: "CHECKBOX", label: "Waiver", sortOrder: 2 }),
      def({ type: "NUMBER", label: "Age", sortOrder: 3 }),
      def({ type: "FILE", label: "ID", sortOrder: 4 }),
      def({ type: "TEXT", label: "Never answered", sortOrder: 5 }),
    ];
    const snapshot = restoreForm(overTheWire(snapshotForm(fields)));

    const rendered = renderAnswers(snapshot, [
      { fieldId: fields[0].id, value: "Asha", valueJson: null },
      { fieldId: fields[1].id, value: null, valueJson: ["Vegan", "Jain"] },
      { fieldId: fields[2].id, value: "true", valueJson: null },
      { fieldId: fields[3].id, value: "34", valueJson: null },
      { fieldId: fields[4].id, value: okFile.url, valueJson: { name: okFile.name, sizeBytes: 1024, contentType: "application/pdf" } },
      { fieldId: "fld_deleted_elsewhere", value: "orphaned", valueJson: null },
    ]);

    expect(rendered.map((r) => [r.label, r.display])).toEqual([
      ["Name", "Asha"],
      ["Diet", "Vegan; Jain"],
      ["Waiver", "Yes"],
      ["Age", "34"],
      ["ID", okFile.url],
      ["Never answered", ""],
      [`Unknown field (fld_deleted_elsewhere)`, "orphaned"],
    ]);

    // Nothing is dropped: an answer with no matching snapshot field is flagged, not discarded.
    expect(rendered.at(-1)?.orphan).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Edit guards
// ─────────────────────────────────────────────────────────────────────────────

describe("describeFieldEditConflict", () => {
  const current = { type: "SELECT" as const, scope: "PER_TICKET" as const, options: ["S", "M", "L"] };

  it("allows anything while the field has no answers", () => {
    expect(
      describeFieldEditConflict({
        current,
        next: { type: "TEXT", scope: "PER_ORDER", options: [] },
        answerCount: 0,
        usedOptionValues: [],
      })
    ).toBeNull();
  });

  it("locks type and scope once answers exist", () => {
    expect(
      describeFieldEditConflict({ current, next: { type: "TEXT" }, answerCount: 3, usedOptionValues: ["S"] })?.code
    ).toBe("TYPE_LOCKED");
    expect(
      describeFieldEditConflict({ current, next: { scope: "PER_ORDER" }, answerCount: 3, usedOptionValues: ["S"] })?.code
    ).toBe("SCOPE_LOCKED");
    // Setting them to their current values is not a change.
    expect(
      describeFieldEditConflict({ current, next: { type: "SELECT", scope: "PER_TICKET" }, answerCount: 3, usedOptionValues: [] })
    ).toBeNull();
  });

  it("refuses to remove an option somebody has already chosen, but allows adding", () => {
    expect(
      describeFieldEditConflict({ current, next: { options: ["S", "M"] }, answerCount: 3, usedOptionValues: ["L"] })?.code
    ).toBe("OPTION_IN_USE");
    expect(
      describeFieldEditConflict({ current, next: { options: ["S", "M"] }, answerCount: 3, usedOptionValues: ["S"] })
    ).toBeNull();
    expect(
      describeFieldEditConflict({ current, next: { options: ["S", "M", "L", "XL"] }, answerCount: 3, usedOptionValues: ["L"] })
    ).toBeNull();
  });

  it("reads used option values out of both answer columns", () => {
    expect(usedOptionValues("SELECT", [{ fieldId: "f", value: "L", valueJson: null }])).toEqual(["L"]);
    expect(
      usedOptionValues("MULTISELECT", [{ fieldId: "f", value: null, valueJson: ["Vegan", "Jain"] }])
    ).toEqual(["Vegan", "Jain"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Structural invariants a later phase could break without noticing
// ─────────────────────────────────────────────────────────────────────────────

describe("registration-forms.ts structural invariants", () => {
  const source = readFileSync(join(process.cwd(), "src/lib/registration-forms.ts"), "utf8");

  it("imports nothing at runtime except zod, so it is safe in a client bundle", () => {
    const imports = [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+"([^"]+)";/gm)].map(
      (m) => ({ typeOnly: Boolean(m[1]), from: m[2] })
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const imp of imports) {
      if (imp.from === "zod") continue;
      expect(imp.typeOnly, `${imp.from} must be a type-only import`).toBe(true);
    }
  });

  it("opens no transaction of its own — the caller owns the boundary", () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\$transaction/);
    expect(code).not.toMatch(/from "@\/lib\/prisma"/);
  });

  it("has exactly one schema builder, so there is no second copy to drift", () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code.match(/export function build\w*Schema/g)).toEqual(["export function buildFieldSchema"]);
    // Every per-type validator is reached through the enum-keyed record, never an if-chain.
    expect(code).toContain("FIELD_VALIDATORS: Record<FieldType,");
    expect(code).toContain("FIELD_VALIDATORS[field.type](field)");
  });

  it("the API route never hard-deletes a field", () => {
    const route = readFileSync(
      join(process.cwd(), "src/app/api/events/[id]/fields/route.ts"),
      "utf8"
    );
    const code = route.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/export const DELETE/);
    expect(code).not.toMatch(/registrationField\.delete/);
    expect(code).not.toMatch(/registrationField\.deleteMany/);
    expect(code).toContain("archivedAt");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Real Postgres — persistence, idempotency, and the phase gate
// ─────────────────────────────────────────────────────────────────────────────

let prisma: PrismaClient;
let forms: typeof import("@/lib/registration-forms");
let orgId: string;

describe.skipIf(!RAW_DATABASE_URL)("registration forms (real Postgres)", () => {
  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    forms = await import("@/lib/registration-forms");

    // Neon suspends idle compute; the first statement of a run can take ~25s or fail outright.
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await prisma.$queryRaw`SELECT 1`;
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
    if (lastError) throw lastError;

    const org = await prisma.organization.create({
      data: { name: TAG, slug: TAG },
      select: { id: true },
    });
    orgId = org.id;
  }, 120_000);

  afterAll(async () => {
    // One delete; every fixture row hangs off the org by an ON DELETE CASCADE FK.
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma?.$disconnect();
  }, 60_000);

  /** A published event with one tier and the given fields. */
  async function makeEvent(
    specs: Array<Partial<FormFieldDef> & Pick<FormFieldDef, "type" | "label">>
  ) {
    const slug = `${TAG}-${Math.random().toString(36).slice(2, 10)}`;
    const event = await prisma.event.create({
      data: {
        orgId,
        slug,
        title: `Form fixture ${slug}`,
        status: "PUBLISHED",
        publishedAt: new Date(),
        startsAt: new Date(Date.now() + 7 * 86_400_000),
        endsAt: new Date(Date.now() + 8 * 86_400_000),
      },
      select: { id: true },
    });

    const tier = await prisma.ticketType.create({
      data: { eventId: event.id, name: "General", pricePaise: 50_000, quantityTotal: 100 },
      select: { id: true },
    });

    const fields: RegistrationField[] = [];
    for (const [i, spec] of specs.entries()) {
      fields.push(
        await prisma.registrationField.create({
          data: {
            eventId: event.id,
            label: spec.label,
            type: spec.type,
            scope: spec.scope ?? "PER_TICKET",
            required: spec.required ?? false,
            sortOrder: spec.sortOrder ?? i,
            options: spec.options && spec.options.length > 0 ? spec.options : undefined,
            maxLength: spec.maxLength ?? null,
            ticketTypeIds: spec.ticketTypeIds ?? [],
          },
        })
      );
    }

    return { eventId: event.id, tierId: tier.id, fields };
  }

  /** A PAID order with `count` tickets, as phase 5 will mint them. */
  async function makeOrder(
    eventId: string,
    tierId: string,
    count: number,
    formSnapshot: unknown
  ) {
    const reference = `EF-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const order = await prisma.order.create({
      data: {
        orgId,
        eventId,
        reference,
        status: "PAID",
        buyerName: "Asha Menon",
        buyerEmail: `${reference.toLowerCase()}@example.com`,
        subtotalPaise: 50_000 * count,
        totalPaise: 50_000 * count,
        formSnapshot: formSnapshot as never,
      },
      select: { id: true },
    });

    const ticketIds: string[] = [];
    for (let i = 0; i < count; i++) {
      const ticket = await prisma.ticket.create({
        data: {
          orgId,
          eventId,
          orderId: order.id,
          ticketTypeId: tierId,
          token: `${TAG}-tok-${Math.random().toString(36).slice(2, 12)}-${i}`,
          code: `${reference}-${String(i + 1).padStart(2, "0")}`,
          attendeeName: `Attendee ${i + 1}`,
        },
        select: { id: true },
      });
      ticketIds.push(ticket.id);
    }

    return { orderId: order.id, ticketIds };
  }

  it(
    "a 4-ticket order with 2 per-ticket fields writes 8 rows, and a retry writes 8 again",
    async () => {
      const { eventId, tierId, fields } = await makeEvent([
        { type: "TEXT", label: "Company", scope: "PER_ORDER", required: true },
        { type: "TEXT", label: "Attendee name", scope: "PER_TICKET", required: true },
        { type: "SELECT", label: "T-shirt size", scope: "PER_TICKET", required: true, options: ["S", "M", "L"] },
      ]);

      const defs = fields.map(forms.toFormFieldDef);
      const [company, name, size] = defs;

      const submission = forms.validateSubmission(defs, {
        order: { [company.id]: "Acme Ltd" },
        tickets: Array.from({ length: 4 }, (_, i) => ({
          ticketTypeId: tierId,
          answers: { [name.id]: `Attendee ${i + 1}`, [size.id]: "M" },
        })),
      });
      expect(submission.ok).toBe(true);
      if (!submission.ok) return;

      const snapshot = forms.snapshotForm(defs, { ticketTypeIds: [tierId] });
      const { orderId, ticketIds } = await makeOrder(eventId, tierId, 4, snapshot);

      const rows = forms.buildAnswerRows({ orderId, fields: defs, submission: submission.value, ticketIds });
      expect(rows).toHaveLength(9); // 1 per-order + 4 tickets × 2 per-ticket

      await forms.persistAnswers(prisma, rows);

      const countRows = () =>
        prisma.registrationAnswer.count({ where: { field: { eventId } } });
      expect(await countRows()).toBe(9);
      expect(
        await prisma.registrationAnswer.count({ where: { field: { eventId }, ticketId: { not: null } } })
      ).toBe(8);
      expect(
        await prisma.registrationAnswer.count({ where: { field: { eventId }, orderId: { not: null } } })
      ).toBe(1);

      // The retry phase 5 will actually make: Razorpay's webhook racing the client callback,
      // both calling markOrderPaid. Idempotent means "the same rows", not "an error nobody sees".
      await forms.persistAnswers(prisma, rows);
      await forms.persistAnswers(prisma, rows);
      expect(await countRows()).toBe(9);

      // A retry carrying a corrected answer converges rather than duplicating.
      const corrected = rows.map((r) =>
        r.fieldId === size.id && r.ticketId === ticketIds[0] ? { ...r, value: "L" } : r
      );
      await forms.persistAnswers(prisma, corrected);
      expect(await countRows()).toBe(9);
      const updated = await prisma.registrationAnswer.findFirst({
        where: { fieldId: size.id, ticketId: ticketIds[0] },
        select: { value: true },
      });
      expect(updated?.value).toBe("L");
    },
    120_000
  );

  it(
    "concurrent retries of the same write do not duplicate or deadlock",
    async () => {
      const { eventId, tierId, fields } = await makeEvent([
        { type: "TEXT", label: "Attendee name", scope: "PER_TICKET", required: true },
      ]);
      const defs = fields.map(forms.toFormFieldDef);

      const submission = forms.validateSubmission(defs, {
        tickets: [{ ticketTypeId: tierId, answers: { [defs[0].id]: "Asha" } }],
      });
      expect(submission.ok).toBe(true);
      if (!submission.ok) return;

      const { orderId, ticketIds } = await makeOrder(eventId, tierId, 1, forms.snapshotForm(defs));
      const rows = forms.buildAnswerRows({ orderId, fields: defs, submission: submission.value, ticketIds });

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => forms.persistAnswers(prisma, rows))
      );
      // A P2002 loser is acceptable behaviour under a genuine race; a duplicate row is not.
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      expect(await prisma.registrationAnswer.count({ where: { field: { eventId } } })).toBe(1);
    },
    120_000
  );

  // ───────────────────────────────────────────────────────────────────────────
  // The gate
  // ───────────────────────────────────────────────────────────────────────────

  it(
    "GATE: archive a field mid-sale, then export a prior order — the answers still render",
    async () => {
      const { eventId, tierId, fields } = await makeEvent([
        { type: "TEXT", label: "Full name", scope: "PER_TICKET", required: true, sortOrder: 0 },
        { type: "SELECT", label: "T-shirt size", scope: "PER_TICKET", required: true, options: ["S", "M", "L"], sortOrder: 1 },
      ]);
      const defs = fields.map(forms.toFormFieldDef);
      const [name, size] = defs;

      // ── Sale ──
      const snapshot = forms.snapshotForm(defs, { ticketTypeIds: [tierId] });
      const submission = forms.validateSubmission(defs, {
        tickets: [{ ticketTypeId: tierId, answers: { [name.id]: "Asha Menon", [size.id]: "L" } }],
      });
      expect(submission.ok).toBe(true);
      if (!submission.ok) return;

      const { orderId, ticketIds } = await makeOrder(eventId, tierId, 1, snapshot);
      await forms.persistAnswers(
        prisma,
        forms.buildAnswerRows({ orderId, fields: defs, submission: submission.value, ticketIds })
      );

      // ── Mid-sale, the organizer edits the form ──
      // Archives the size question, and renames + reorders the other. Nothing is deleted, so
      // nothing is orphaned; but the live form no longer describes what this buyer filled in.
      await prisma.registrationField.update({
        where: { id: size.id },
        data: { archivedAt: new Date() },
      });
      await prisma.registrationField.update({
        where: { id: name.id },
        data: { label: "Participant name", sortOrder: 7 },
      });

      const liveFields = (
        await prisma.registrationField.findMany({ where: { eventId, archivedAt: null } })
      ).map(forms.toFormFieldDef);
      expect(liveFields.map((f) => f.label)).toEqual(["Participant name"]);

      // ── The export, three months later ──
      const order = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { formSnapshot: true },
      });
      const restored = forms.restoreForm(order.formSnapshot);
      const stored = await prisma.registrationAnswer.findMany({
        where: { ticketId: ticketIds[0] },
        select: { fieldId: true, value: true, valueJson: true },
      });

      const rendered = forms.renderAnswers(restored, stored, { scope: "PER_TICKET" });
      expect(rendered.map((r) => [r.label, r.display])).toEqual([
        ["Full name", "Asha Menon"], // the label the attendee actually read, not "Participant name"
        ["T-shirt size", "L"], // archived on the live form, still in the export
      ]);
      expect(rendered.every((r) => !r.orphan)).toBe(true);
      expect(forms.csvColumns(restored, { scope: "PER_TICKET" }).map((c) => c.header)).toEqual([
        "Full name",
        "T-shirt size",
      ]);

      // And the order still re-validates against the form it was taken under, even though that
      // form no longer exists — which is what makes a re-export or a correction possible.
      const revalidated = forms.buildFieldSchema(restored.fields, {
        scope: "PER_TICKET",
        includeArchived: true,
      }).safeParse({ [name.id]: "Asha Menon", [size.id]: "L" });
      expect(revalidated.success).toBe(true);

      // The live form cannot answer for this order at all: the archived field is not in it, so
      // its answer is stripped rather than validated, and the remaining field now reports itself
      // under the *new* label. Rendering this order off the live list is what produces the CSV
      // that does not match what people filled in.
      expect(liveFields.some((f) => f.id === size.id)).toBe(false);
      const liveVerdict = forms.parseAnswers(liveFields, { [size.id]: "L" });
      expect(liveVerdict.ok).toBe(false);
      if (!liveVerdict.ok) {
        expect(liveVerdict.issues.map((i) => i.message)).toEqual([
          "Participant name is required",
        ]);
      }
    },
    120_000
  );

  it(
    "the archived field's answers are still reachable from the database, not just the snapshot",
    async () => {
      const { eventId, tierId, fields } = await makeEvent([
        { type: "TEXT", label: "Emergency contact", scope: "PER_TICKET", required: true },
      ]);
      const defs = fields.map(forms.toFormFieldDef);
      const submission = forms.validateSubmission(defs, {
        tickets: [{ ticketTypeId: tierId, answers: { [defs[0].id]: "Ravi 9876543210" } }],
      });
      expect(submission.ok).toBe(true);
      if (!submission.ok) return;

      const { orderId, ticketIds } = await makeOrder(eventId, tierId, 1, forms.snapshotForm(defs));
      await forms.persistAnswers(
        prisma,
        forms.buildAnswerRows({ orderId, fields: defs, submission: submission.value, ticketIds })
      );

      await prisma.registrationField.update({
        where: { id: defs[0].id },
        data: { archivedAt: new Date() },
      });

      // Archiving is a column, not a delete: the row and its answers are both still there.
      expect(await prisma.registrationField.count({ where: { eventId } })).toBe(1);
      expect(await prisma.registrationAnswer.count({ where: { fieldId: defs[0].id } })).toBe(1);
    },
    120_000
  );
});
