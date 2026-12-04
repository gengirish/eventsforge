"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronUp, ClipboardList, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Field, FormError, SelectInput, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { EmptyState } from "@/components/dashboard/states";
import { FieldInput } from "@/components/public/registration-fields";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import type { FieldSemantic, FieldType } from "@prisma/client";
import type { TierDto } from "@/app/api/_dto";
import {
  fieldCreateSchema,
  fieldUpdateSchema,
  isChoiceField,
  MAX_OPTIONS_PER_FIELD,
  type FormFieldDef,
} from "@/lib/registration-forms";

/**
 * The registration form builder.
 *
 * `src/lib/registration-forms.ts` has been a complete engine since it shipped — ten field types,
 * per-order/per-ticket scoping, per-tier gating, snapshotting, generated Zod — and
 * `/api/events/[id]/fields` has exposed all of it. What did not exist was a screen, so an
 * organizer configured a form by hand-writing API calls. A running event asks a dozen questions
 * per participant; that is a dozen curl commands.
 *
 * ── Four things this component exists to get right ────────────────────────────────────────
 *
 * 1. **Archive, never delete.** The route has no DELETE, deliberately: a hard delete cascades to
 *    `RegistrationAnswer` and orphans everything already collected. The only removal offered
 *    here is Archive, and the copy says what it does.
 *
 * 2. **The dangerous edits are pre-empted, and the server still refuses them.** Once a field has
 *    answers, its type and scope are locked (`describeFieldEditConflict()`) — the controls are
 *    disabled here so an organizer is not invited to make a change that will bounce. The
 *    disabling is a courtesy; the 409 is the guard, and its message is rendered verbatim because
 *    it names the option that is in use.
 *
 * 3. **Scope is described, not named.** `PER_TICKET` and `PER_ORDER` are the column values and
 *    they say nothing to anyone. "Ask for every ticket" versus "ask once for the whole order" is
 *    the same distinction in words that make the consequence visible — an emergency contact
 *    collected once per order belongs to the buyer, not to the person who will need it.
 *
 * 4. **The preview is the real renderer.** `FieldInput` is on CLAUDE.md's one-definition list
 *    and is what checkout and the transfer claim page use. A hand-built preview would be a third
 *    definition, and the entire value of a preview is that it shows what the buyer will see.
 */

const TYPE_LABELS: Record<FieldType, string> = {
  TEXT: "Short text",
  TEXTAREA: "Long text",
  EMAIL: "Email address",
  PHONE: "Phone number",
  NUMBER: "Number",
  SELECT: "Choose one",
  MULTISELECT: "Choose several",
  CHECKBOX: "Tick box",
  DATE: "Date",
  FILE: "File upload",
};

/**
 * Only one live field per event may hold each of these, so a duplicate is refused by
 * `RegistrationField_one_live_semantic_per_event` and named by the route. Ordered by how often
 * an event actually needs one.
 */
const SEMANTIC_OPTIONS: [FieldSemantic, string][] = [
  ["DATE_OF_BIRTH", "Date of birth"],
  ["TSHIRT_SIZE", "T-shirt size"],
  ["GENDER", "Gender"],
  ["BLOOD_GROUP", "Blood group"],
  ["EMERGENCY_CONTACT_NAME", "Emergency contact name"],
  ["EMERGENCY_CONTACT_PHONE", "Emergency contact phone"],
];

const TYPE_ORDER: FieldType[] = [
  "TEXT",
  "TEXTAREA",
  "EMAIL",
  "PHONE",
  "NUMBER",
  "DATE",
  "SELECT",
  "MULTISELECT",
  "CHECKBOX",
  "FILE",
];

// ─────────────────────────────────────────────────────────────────────────────
// One field's form
// ─────────────────────────────────────────────────────────────────────────────

type FieldDraft = {
  label: string;
  helpText: string;
  type: FieldType;
  /** `""` is "no meaning" — the select's empty option. Sent as `null`. */
  semantic: "" | FieldSemantic;
  perTicket: boolean;
  required: boolean;
  options: string[];
  /** option → cap, as typed. `""` means uncapped; parsed on submit. */
  optionLimits: Record<string, string>;
  ticketTypeIds: string[];
};

type FieldErrors = Partial<Record<keyof FieldDraft, string>>;

/**
 * `semantic` is passed separately rather than read off `field`, because `FormFieldDef` does not
 * carry it — see `loadEventFields()` for why that separation is deliberate.
 */
function draftFrom(
  field: FormFieldDef | undefined,
  semantic: FieldSemantic | null,
  optionLimits: Record<string, number> | null
): FieldDraft {
  return {
    label: field?.label ?? "",
    helpText: field?.helpText ?? "",
    semantic: semantic ?? "",
    type: field?.type ?? "TEXT",
    // Per-ticket is the default because most questions are about the person attending. A form
    // that asks the buyer once for everybody's t-shirt size is the common configuration mistake.
    perTicket: field ? field.scope === "PER_TICKET" : true,
    required: field?.required ?? false,
    options: field?.options ?? [],
    optionLimits: Object.fromEntries(
      Object.entries(optionLimits ?? {}).map(([k, v]) => [k, String(v)])
    ),
    ticketTypeIds: field?.ticketTypeIds ?? [],
  };
}

function FieldForm({
  eventId,
  field,
  tiers,
  semantic,
  optionLimits,
  hasAnswers,
  fileQuestions = true,
  onDone,
  onCancel,
}: {
  eventId: string;
  field?: FormFieldDef;
  /** `OrgDto.planLimits.fileQuestions`. When false, "File upload" is offered disabled — except on
   *  a question that already is one, which stays editable (the server refuses only a change
   *  INTO a file upload). */
  fileQuestions?: boolean;
  tiers: TierDto[];
  /** This field's stored meaning, or null. Not on `FormFieldDef` by design. */
  semantic: FieldSemantic | null;
  /** Stored per-option caps, or null. Also off `FormFieldDef`, for the same reason. */
  optionLimits: Record<string, number> | null;
  /** Locks type and scope. Sourced from the server's answer count, never guessed here. */
  hasAnswers: boolean;
  onDone: (saved: FormFieldDef) => void;
  onCancel: () => void;
}) {
  const router = useRouter();
  const isEdit = Boolean(field);
  const uid = field ? `field-${field.id}` : "field-new";
  const [draft, setDraft] = useState<FieldDraft>(() =>
    draftFrom(field, semantic, optionLimits)
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [newOption, setNewOption] = useState("");

  function set<K extends keyof FieldDraft>(key: K, value: FieldDraft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  const choice = isChoiceField(draft.type);

  function addOption() {
    const value = newOption.trim();
    if (!value) return;
    // A duplicate option is not a validation error worth a message — it is a mis-click, and the
    // list already shows the value. Silently ignoring it keeps the box clearing on Enter, which
    // is what makes typing ten options bearable.
    if (draft.options.includes(value)) {
      setNewOption("");
      return;
    }
    if (draft.options.length >= MAX_OPTIONS_PER_FIELD) {
      setFieldErrors((e) => ({ ...e, options: `At most ${MAX_OPTIONS_PER_FIELD} options` }));
      return;
    }
    set("options", [...draft.options, value]);
    setNewOption("");
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});

    const body = {
      label: draft.label,
      helpText: draft.helpText.trim() === "" ? null : draft.helpText,
      type: draft.type,
      scope: draft.perTicket ? ("PER_TICKET" as const) : ("PER_ORDER" as const),
      required: draft.required,
      semantic: draft.semantic === "" ? null : draft.semantic,
      // Options are sent only for the types that may carry them. `optionsMatchType` refuses a
      // non-empty list on any other type, so a field switched from SELECT to TEXT while its old
      // options sat in state would otherwise be refused for a reason the organizer cannot see.
      options: choice ? draft.options : [],
      /*
       * Only caps for options that still exist, and only real numbers. A blank box means
       * uncapped, so it is omitted entirely rather than sent as 0 — which would be a cap of
       * nothing and refuse every buyer.
       */
      optionLimits: choice
        ? Object.fromEntries(
            draft.options
              .map((o) => [o, Number(draft.optionLimits[o] ?? "")] as const)
              .filter(([, n]) => Number.isInteger(n) && n >= 0 && draft.optionLimits)
              .filter(([o]) => (draft.optionLimits[o] ?? "").trim() !== "")
          )
        : null,
      ticketTypeIds: draft.ticketTypeIds,
    };

    // The same schemas the route parses — client and server cannot disagree about what a valid
    // field is, which is the property `registration-forms.ts` exists to hold.
    const parsed = isEdit
      ? fieldUpdateSchema.safeParse({ ...body, id: field!.id })
      : fieldCreateSchema.safeParse(body);

    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "");
      const map: Record<string, keyof FieldDraft> = {
        label: "label",
        helpText: "helpText",
        type: "type",
        options: "options",
        semantic: "semantic",
        ticketTypeIds: "ticketTypeIds",
      };
      const key = map[path];
      if (key && issue) setFieldErrors({ [key]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    setPending(true);
    // Both single-field operations answer with the field itself; only `reorder` answers with a
    // list (see `move()` below). The generics say so rather than guessing one shape for all three.
    const res = isEdit
      ? await api.patch<FormFieldDef>(`/api/events/${eventId}/fields`, parsed.data)
      : await api.post<FormFieldDef>(`/api/events/${eventId}/fields`, parsed.data);

    setPending(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      // `describeFieldEditConflict()`'s 409 names the option attendees have already chosen.
      // That string is the entire value of the message, so it is shown exactly as written.
      setError(res.error);
      return;
    }

    toast.success(isEdit ? "Question saved" : "Question added");
    onDone(res.data);
    router.refresh();
  }

  /** The definition the live preview renders, built from the draft rather than from the server. */
  const previewDef: FormFieldDef = {
    id: `${uid}-preview`,
    label: draft.label || "Untitled question",
    helpText: draft.helpText.trim() === "" ? null : draft.helpText,
    type: draft.type,
    scope: draft.perTicket ? "PER_TICKET" : "PER_ORDER",
    required: draft.required,
    sortOrder: 0,
    options: choice ? draft.options : [],
    maxLength: null,
    ticketTypeIds: draft.ticketTypeIds,
    archivedAt: null,
  };

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label={isEdit ? `Edit question ${field!.label}` : "New question"}
      className="space-y-4 rounded-lg border border-border p-4"
    >
      <FormError message={error} />

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          id={`${uid}-label`}
          label="Question"
          required
          hint="What the attendee sees above the box."
          error={fieldErrors.label}
        >
          <Input
            {...fieldA11y(`${uid}-label`, true, fieldErrors.label)}
            value={draft.label}
            onChange={(e) => set("label", e.target.value)}
            placeholder="T-shirt size"
            disabled={pending}
          />
        </Field>

        <Field
          id={`${uid}-type`}
          label="Answer type"
          required
          hint={
            hasAnswers
              ? "Locked — this question already has answers. Archive it and add a new one to change the type."
              : undefined
          }
        >
          <SelectInput
            {...fieldA11y(`${uid}-type`, hasAnswers)}
            value={draft.type}
            onChange={(e) => set("type", e.target.value as FieldType)}
            // Pre-empting `TYPE_LOCKED`. The server refuses it regardless; disabling stops an
            // organizer filling in a form that is going to bounce.
            disabled={pending || hasAnswers}
          >
            {TYPE_ORDER.map((t) => {
              const notInPlan = t === "FILE" && !fileQuestions && field?.type !== "FILE";
              return (
                <option key={t} value={t} disabled={notInPlan}>
                  {notInPlan ? `${TYPE_LABELS[t]} (not in your plan)` : TYPE_LABELS[t]}
                </option>
              );
            })}
          </SelectInput>
        </Field>

        <Field
          id={`${uid}-meaning`}
          label="What this is"
          hint="Optional. Lets us apply rules that need to find a specific answer — like an age limit reading a date of birth."
          error={fieldErrors.semantic}
        >
          <SelectInput
            {...fieldA11y(`${uid}-meaning`, true, fieldErrors.semantic)}
            value={draft.semantic}
            onChange={(e) => set("semantic", e.target.value as FieldDraft["semantic"])}
            disabled={pending}
          >
            {/*
              Not a second answer type. This never changes how an answer is validated, stored or
              rendered — `type` above decides all three. It only lets a rule find *this* field
              without matching on its wording, which an organizer retypes.
            */}
            <option value="">Nothing in particular</option>
            {SEMANTIC_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectInput>
        </Field>

        <Field
          id={`${uid}-help`}
          label="Help text"
          hint="Optional. A line under the box — sizing charts, what ID to bring."
          error={fieldErrors.helpText}
        >
          <Input
            {...fieldA11y(`${uid}-help`, true, fieldErrors.helpText)}
            value={draft.helpText}
            onChange={(e) => set("helpText", e.target.value)}
            disabled={pending}
          />
        </Field>

        <Field
          id={`${uid}-scope`}
          label="Ask this"
          required
          hint={
            hasAnswers
              ? "Locked — answers are attached to whichever of the two this already was."
              : "Per ticket for anything about the person attending."
          }
        >
          <SelectInput
            {...fieldA11y(`${uid}-scope`, true)}
            value={draft.perTicket ? "PER_TICKET" : "PER_ORDER"}
            onChange={(e) => set("perTicket", e.target.value === "PER_TICKET")}
            disabled={pending || hasAnswers}
          >
            {/* The consequence, not the enum. A per-order emergency contact is the buyer's, and
                the buyer is often not the person who will need one. */}
            <option value="PER_TICKET">For every ticket</option>
            <option value="PER_ORDER">Once for the whole order</option>
          </SelectInput>
        </Field>
      </div>

      {choice ? (
        <div className="space-y-2">
          <Field id={`${uid}-options`} label="Options" required error={fieldErrors.options}>
            <div className="flex gap-2">
              <Input
                {...fieldA11y(`${uid}-options`, false, fieldErrors.options)}
                value={newOption}
                onChange={(e) => setNewOption(e.target.value)}
                onKeyDown={(e) => {
                  // Enter adds the option instead of submitting the form. Ten options behind ten
                  // round trips to a mouse is the difference between a usable builder and one an
                  // organizer abandons.
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addOption();
                  }
                }}
                placeholder="Add an option and press Enter"
                disabled={pending}
              />
              <Button type="button" variant="outline" onClick={addOption} disabled={pending}>
                Add
              </Button>
            </div>
          </Field>

          {/*
            One row per option: the value, an optional cap, and a remove button.

            The cap is **approximate on purpose** and the hint says so. Making it exact would mean
            counting answers inside the tier lock at payment time, and that lock is deliberately
            as short as four statements — overselling a seat means somebody paid and cannot get
            in, while overselling size M means ordering six more mediums.
          */}
          <ul className="space-y-2">
            {draft.options.map((opt) => (
              <li key={opt} className="flex flex-wrap items-center gap-2">
                <span className="min-w-[8rem] flex-1 rounded-[var(--radius-base)] border border-[var(--line)] px-2.5 py-1.5 text-sm">
                  {opt}
                </span>
                <Input
                  inputMode="numeric"
                  className="w-28"
                  aria-label={`Limit for ${opt}`}
                  placeholder="No limit"
                  value={draft.optionLimits[opt] ?? ""}
                  onChange={(e) =>
                    set("optionLimits", { ...draft.optionLimits, [opt]: e.target.value })
                  }
                  disabled={pending}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="size-8 p-0"
                  aria-label={`Remove option ${opt}`}
                  onClick={() => {
                    // The cap goes with the option. Leaving it behind means it silently comes
                    // back into force if the option is ever re-added under the same name.
                    const nextLimits = { ...draft.optionLimits };
                    delete nextLimits[opt];
                    setDraft((d) => ({
                      ...d,
                      options: d.options.filter((o) => o !== opt),
                      optionLimits: nextLimits,
                    }));
                  }}
                  disabled={pending}
                >
                  <X aria-hidden="true" className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
          {draft.options.length > 0 ? (
            <p className="text-sm text-[var(--ink-muted)]">
              A limit is approximate — two people checking out at the same moment can both take
              the last one. Use it to size an order, not to guarantee a count.
            </p>
          ) : null}

          {/*
            Removing an option somebody has already chosen is refused by the server
            (`OPTION_IN_USE`). It is not disabled here, because this component does not know
            which options are in use — only the server does, and its message names them. Saying
            so up front is what keeps that 409 from reading as a bug.
          */}
          {hasAnswers ? (
            <p className="text-sm text-[var(--ink-muted)]">
              Adding options is always safe. Removing one an attendee has already chosen will be
              refused — the answer would drop out of every count.
            </p>
          ) : null}
        </div>
      ) : null}

      {tiers.length > 1 ? (
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Ask on which ticket types</legend>
          <p className="text-sm text-[var(--ink-muted)]">
            None selected means every type. A buyer only ever sees the questions for what is in
            their cart.
          </p>
          <div className="flex flex-wrap gap-2">
            {tiers.map((tier) => {
              const checked = draft.ticketTypeIds.includes(tier.id);
              return (
                <label
                  key={tier.id}
                  className="inline-flex items-center gap-2 rounded-[var(--radius-base)] border border-[var(--line)] px-2.5 py-1.5 text-sm"
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--violet-glow)]"
                    checked={checked}
                    onChange={(e) =>
                      set(
                        "ticketTypeIds",
                        e.target.checked
                          ? [...draft.ticketTypeIds, tier.id]
                          : draft.ticketTypeIds.filter((id) => id !== tier.id)
                      )
                    }
                    disabled={pending}
                  />
                  {tier.name}
                </label>
              );
            })}
          </div>
        </fieldset>
      ) : null}

      <label className="flex items-start gap-3 rounded-[var(--radius-base)] border border-[var(--line)] p-3">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--violet-glow)]"
          checked={draft.required}
          onChange={(e) => set("required", e.target.checked)}
          disabled={pending}
        />
        <span className="text-sm">
          <span className="font-medium">Required</span>
          <span className="block text-[var(--ink-muted)]">
            {draft.type === "CHECKBOX"
              ? // The one type where "required" means something other than "not blank". This is
                // what makes a waiver gate work, and it is worth saying out loud on the box that
                // sets it.
                "The buyer must tick this box to continue — which is what makes a consent or waiver question a real gate."
              : "Checkout will not continue until this is answered."}
          </span>
        </span>
      </label>

      {/*
        The live preview, rendered by the same `FieldInput` checkout uses. Read-only: it is a
        picture of the question, not a form, so its value is fixed and its `onChange` does
        nothing. Wrapping it in a plain div rather than a nested form — a form inside a form is
        invalid HTML and the inner one silently disappears.
      */}
      <div className="space-y-2 rounded-[var(--radius-base)] border border-dashed border-[var(--line)] p-3">
        <p className="text-sm font-medium text-[var(--ink-muted)]">What the buyer will see</p>
        <div aria-hidden="true" className="pointer-events-none opacity-90">
          <FieldInput field={previewDef} idPrefix={`${uid}-preview`} value={undefined} onChange={() => {}} />
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <SubmitButton pending={pending}>{isEdit ? "Save question" : "Add question"}</SubmitButton>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// The list
// ─────────────────────────────────────────────────────────────────────────────

function FieldRow({
  field,
  tiers,
  answerCount,
  onEdit,
  onArchiveToggle,
  onMove,
  canMoveUp,
  canMoveDown,
  busy,
}: {
  field: FormFieldDef;
  tiers: TierDto[];
  answerCount: number;
  onEdit: () => void;
  onArchiveToggle: () => void;
  onMove: (direction: -1 | 1) => void;
  canMoveUp: boolean;
  canMoveDown: boolean;
  busy: boolean;
}) {
  const archived = field.archivedAt !== null;
  const scopeLabel = field.scope === "PER_TICKET" ? "every ticket" : "once per order";
  const tierNames = field.ticketTypeIds
    .map((id) => tiers.find((t) => t.id === id)?.name)
    .filter((n): n is string => Boolean(n));

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-medium">{field.label}</p>
          {field.required ? <Badge variant="outline">Required</Badge> : null}
          {archived ? <Badge variant="outline">Archived</Badge> : null}
        </div>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {TYPE_LABELS[field.type]} · asked {scopeLabel}
          {tierNames.length > 0 ? ` · ${tierNames.join(", ")}` : " · all ticket types"}
          {/* The number that explains why Type and Scope are locked when they open the editor. */}
          {answerCount > 0
            ? ` · ${answerCount} ${answerCount === 1 ? "answer" : "answers"}`
            : null}
        </p>
      </div>
      <div className="flex gap-1">
        {/*
          Buttons rather than drag-and-drop. Reorder is a rare action, and a keyboard-accessible
          drag implementation is a great deal of code for a list that is usually under fifteen
          rows — DESIGN.md's rule against shipping a control that half works applies.
        */}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="size-8 p-0"
          aria-label={`Move ${field.label} up`}
          onClick={() => onMove(-1)}
          disabled={busy || !canMoveUp}
        >
          <ChevronUp aria-hidden="true" className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="size-8 p-0"
          aria-label={`Move ${field.label} down`}
          onClick={() => onMove(1)}
          disabled={busy || !canMoveDown}
        >
          <ChevronDown aria-hidden="true" className="size-4" />
        </Button>
        {/*
          `aria-label` names the question, while the visible text stays the verb. A form with a
          dozen questions otherwise presents a screen reader with "Edit, Edit, Edit…" and no way
          to tell which is which — the same reason the two move buttons above are named.
        */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`Edit ${field.label}`}
          onClick={onEdit}
          disabled={busy}
        >
          Edit
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`${archived ? "Restore" : "Archive"} ${field.label}`}
          onClick={onArchiveToggle}
          disabled={busy}
        >
          {archived ? "Restore" : "Archive"}
        </Button>
      </div>
    </div>
  );
}

export function FieldEditor({
  eventId,
  fields,
  tiers,
  answerCounts,
  semantics,
  optionLimits,
  fileQuestions = true,
}: {
  eventId: string;
  /** Whether the org's plan allows FILE questions. The server enforces it either way. */
  fileQuestions?: boolean;
  /** Includes archived fields — this is the screen that unarchives one. */
  fields: FormFieldDef[];
  tiers: TierDto[];
  /** Answers per field id. Decides which edits are locked; sourced from the database. */
  answerCounts: Record<string, number>;
  /** Stored meaning per field id — see `loadEventFields()`. */
  semantics: Record<string, FieldSemantic | null>;
  /** Stored per-option caps per field id. */
  optionLimits: Record<string, Record<string, number> | null>;
}) {
  const router = useRouter();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  // Questions created in this session. `router.refresh()` is asynchronous, so the moment the form
  // closes `fields` is still the pre-save list and the card flashed "No questions yet" — and
  // stayed that way whenever the refresh was slow. The create response is the new row, so show
  // it now; once the refreshed prop carries the same id the server copy wins.
  const [added, setAdded] = useState<FormFieldDef[]>([]);
  const allFields = [...fields, ...added.filter((a) => !fields.some((f) => f.id === a.id))];

  const live = allFields.filter((f) => f.archivedAt === null);

  async function toggleArchive(field: FormFieldDef) {
    if (busyId) return;
    setListError(null);
    setBusyId(field.id);
    const res = await api.patch<FormFieldDef>(`/api/events/${eventId}/fields`, {
      id: field.id,
      archived: field.archivedAt === null,
    });
    setBusyId(null);
    if (!res.ok) {
      setListError(res.error);
      return;
    }
    toast.success(field.archivedAt === null ? "Question archived" : "Question restored");
    router.refresh();
  }

  /**
   * Reorder is sent as the **whole live order**, which is what `fieldReorderSchema` takes —
   * `sortOrder` becomes the array index server-side. Sending one field's new index instead
   * would leave the server to infer where everything else went, and two organizers reordering
   * at once would interleave into an order neither chose.
   *
   * Archived fields are excluded from the array. They are off the live form, so their position
   * in it is not a thing that exists.
   */
  async function move(field: FormFieldDef, direction: -1 | 1) {
    if (busyId) return;
    const index = live.findIndex((f) => f.id === field.id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= live.length) return;

    const next = [...live];
    [next[index], next[target]] = [next[target]!, next[index]!];

    setListError(null);
    setBusyId(field.id);
    const res = await api.patch<{ fields: FormFieldDef[] }>(`/api/events/${eventId}/fields`, {
      reorder: next.map((f) => f.id),
    });
    setBusyId(null);
    if (!res.ok) {
      setListError(res.error);
      return;
    }
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ClipboardList aria-hidden="true" className="size-4" />
          Registration questions
        </CardTitle>
        <CardDescription>
          What buyers are asked at checkout. Answers appear on the attendee list and in its
          export.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <FormError message={listError} />

        {allFields.length === 0 && !adding ? (
          <EmptyState
            title="No questions yet"
            description="Checkout collects a name, email and phone number without any of these. Add a question for anything else you need — a t-shirt size, a date of birth, an emergency contact, a waiver to tick."
            helpTo="organizers/registration-questions"
            action={
              <Button type="button" onClick={() => setAdding(true)}>
                <Plus aria-hidden="true" className="size-4" />
                Add question
              </Button>
            }
          />
        ) : null}

        {allFields.map((field) => {
          const liveIndex = live.findIndex((f) => f.id === field.id);
          return editingId === field.id ? (
            <FieldForm
              key={field.id}
              eventId={eventId}
              field={field}
              tiers={tiers}
              fileQuestions={fileQuestions}
              semantic={semantics[field.id] ?? null}
              optionLimits={optionLimits[field.id] ?? null}
              hasAnswers={(answerCounts[field.id] ?? 0) > 0}
              onDone={() => setEditingId(null)}
              onCancel={() => setEditingId(null)}
            />
          ) : (
            <FieldRow
              key={field.id}
              field={field}
              tiers={tiers}
              answerCount={answerCounts[field.id] ?? 0}
              busy={busyId === field.id}
              canMoveUp={liveIndex > 0}
              canMoveDown={liveIndex >= 0 && liveIndex < live.length - 1}
              onMove={(d) => void move(field, d)}
              onEdit={() => {
                setAdding(false);
                setEditingId(field.id);
              }}
              onArchiveToggle={() => void toggleArchive(field)}
            />
          );
        })}

        {adding ? (
          <>
            <Separator />
            <FieldForm
              eventId={eventId}
              tiers={tiers}
              fileQuestions={fileQuestions}
              semantic={null}
              optionLimits={null}
              hasAnswers={false}
              onDone={(saved) => {
                setAdded((a) => [...a, saved]);
                setAdding(false);
              }}
              onCancel={() => setAdding(false)}
            />
          </>
        ) : allFields.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setEditingId(null);
              setAdding(true);
            }}
          >
            <Plus aria-hidden="true" className="size-4" />
            Add question
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
