"use client";

import { useState } from "react";
import {
  ALLOWED_FILE_EXTENSIONS,
  MAX_FILE_BYTES,
  type FileAnswer,
  type FormFieldDef,
} from "@/lib/registration-forms";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

/**
 * Rendering for one `RegistrationField`, shared by every surface that collects answers.
 *
 * Extracted from `checkout-form.tsx` when ticket transfers arrived: the claim page has to ask
 * the incoming holder the same per-ticket questions checkout asked the original buyer, and a
 * second renderer would drift from this one. The field *types* are the contract
 * (`src/lib/registration-forms.ts` generates the matching Zod schema from the same definitions),
 * so a SELECT that renders as a text box on one surface and a dropdown on the other is a bug
 * waiting for whichever surface gets less traffic.
 */

export function Labelled({
  id,
  label,
  required = false,
  help,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  help?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-semibold">
        {label}
        {required ? <span className="text-[var(--critical)]"> *</span> : null}
      </label>
      {children}
      {/* Help sits under the input, not in the placeholder — a placeholder disappears the
          moment someone starts typing, which is exactly when they need the hint. */}
      {help ? <p className="text-xs text-[var(--ink-muted)]">{help}</p> : null}
    </div>
  );
}

export function FieldInput({
  field,
  idPrefix,
  value,
  onChange,
}: {
  field: FormFieldDef;
  idPrefix: string;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const id = `${idPrefix}-${field.id}`;
  const common = { id, name: field.id, required: field.required };
  // Unconditional per the rules of hooks — only the FILE case reads it, but a switch cannot
  // gate a hook. `null` for every other field type costs nothing.
  const [fileError, setFileError] = useState<string | null>(null);

  switch (field.type) {
    case "TEXTAREA":
      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <Textarea
            {...common}
            maxLength={field.maxLength ?? 5000}
            value={(value as string) ?? ""}
            onChange={(e) => onChange(e.target.value)}
          />
        </Labelled>
      );

    case "SELECT":
      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <select
            {...common}
            value={(value as string) ?? ""}
            onChange={(e) => onChange(e.target.value)}
            className="h-11 w-full rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] px-3 text-base focus-visible:border-[var(--line-strong)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
          >
            <option value="">Choose…</option>
            {field.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </Labelled>
      );

    case "MULTISELECT": {
      const selected = Array.isArray(value) ? (value as string[]) : [];
      return (
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-semibold">
            {field.label}
            {field.required ? <span className="text-[var(--critical)]"> *</span> : null}
          </legend>
          <div className="flex flex-wrap gap-2 pt-1">
            {field.options.map((o) => {
              const on = selected.includes(o);
              return (
                <label
                  key={o}
                  className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-base)] border px-3 text-sm ${
                    on
                      ? "border-[var(--line-strong)] bg-[var(--surface-sunk)] font-semibold"
                      : "border-[var(--line)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--ink)]"
                    checked={on}
                    onChange={(e) =>
                      onChange(
                        e.target.checked ? [...selected, o] : selected.filter((s) => s !== o)
                      )
                    }
                  />
                  {o}
                </label>
              );
            })}
          </div>
          {field.helpText ? (
            <p className="text-xs text-[var(--ink-muted)]">{field.helpText}</p>
          ) : null}
        </fieldset>
      );
    }

    case "CHECKBOX":
      return (
        <div className="space-y-1.5">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold">
            <input
              {...common}
              type="checkbox"
              className="size-4 accent-[var(--ink)]"
              checked={Boolean(value)}
              onChange={(e) => onChange(e.target.checked)}
            />
            {field.label}
            {field.required ? <span className="text-[var(--critical)]"> *</span> : null}
          </label>
          {field.helpText ? (
            <p className="text-xs text-[var(--ink-muted)]">{field.helpText}</p>
          ) : null}
        </div>
      );

    case "FILE": {
      /**
       * The value shape this case writes is deliberately NOT `FileAnswer` — that type names an
       * *uploaded* file, and this component never uploads (see the header comment: it is shared
       * with the transfer-claim page, and the two surfaces do not agree on when a POST to the
       * upload route is safe to fire — checkout batches it once at submit to stay inside the
       * route's 5/min-per-IP budget). So a freshly chosen file is held as `{ pending: File }`,
       * a shape that exists only on this side of the wire; whichever surface owns the submit
       * decides when — or whether — to turn it into a real `FileAnswer` by uploading it.
       *
       * `value` can therefore be `undefined` (nothing chosen), `{ pending: File }` (chosen,
       * not yet sent), or a `FileAnswer` (already uploaded — e.g. a retried submit after an
       * earlier field in the same form failed, so this one is not re-uploaded for nothing).
       */
      const pending =
        value && typeof value === "object" && "pending" in (value as Record<string, unknown>)
          ? (value as { pending: File }).pending
          : null;
      const uploaded =
        value && typeof value === "object" && "url" in (value as Record<string, unknown>)
          ? (value as FileAnswer)
          : null;
      const chosenName = pending?.name ?? uploaded?.name ?? null;

      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <input
            {...common}
            type="file"
            // `.pdf,.png,…` rather than MIME types: an OS file picker filters far more reliably
            // on extension, and the extension list is already the one users' names and
            // `isAllowedFileName()` share — no second list to drift.
            accept={ALLOWED_FILE_EXTENSIONS.map((ext) => `.${ext}`).join(",")}
            aria-invalid={fileError ? true : undefined}
            aria-describedby={fileError ? `${id}-error` : undefined}
            onChange={(e) => {
              const picked = e.target.files?.[0] ?? null;
              if (!picked) {
                setFileError(null);
                onChange(undefined);
                return;
              }
              // A pre-check only — the upload route re-measures the actual bytes and is the
              // authority (see `/api/checkout/upload`). This exists purely so a buyer who
              // picks a 40MB PDF finds out before a round trip, not after one.
              if (picked.size > MAX_FILE_BYTES) {
                setFileError(
                  `That file is larger than ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB`
                );
                // File inputs cannot be set to a chosen file programmatically, but they can be
                // cleared — leaving the oversized pick selected would show a filename next to
                // an error that says it was rejected.
                e.target.value = "";
                onChange(undefined);
                return;
              }
              setFileError(null);
              onChange({ pending: picked });
            }}
            className="block w-full text-sm text-[var(--ink-muted)] file:mr-3 file:h-9 file:cursor-pointer file:rounded-[var(--radius-base)] file:border file:border-[var(--line)] file:bg-[var(--surface-sunk)] file:px-3 file:text-sm file:font-semibold file:text-[var(--ink)]"
          />
          {chosenName ? (
            <p className="text-xs text-[var(--ink-muted)]">
              Selected: <span className="font-medium text-[var(--ink)]">{chosenName}</span>
            </p>
          ) : null}
          {fileError ? (
            <p id={`${id}-error`} className="text-xs text-[var(--critical)]">
              {fileError}
            </p>
          ) : null}
        </Labelled>
      );
    }

    default: {
      // TEXT, EMAIL, PHONE, NUMBER, DATE — all a single-line input, differing only in the
      // keyboard a phone should show and how the value is coerced.
      const type =
        field.type === "EMAIL"
          ? "email"
          : field.type === "PHONE"
            ? "tel"
            : field.type === "NUMBER"
              ? "number"
              : field.type === "DATE"
                ? "date"
                : "text";

      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <Input
            {...common}
            type={type}
            inputMode={field.type === "NUMBER" ? "numeric" : undefined}
            maxLength={field.type === "NUMBER" ? undefined : (field.maxLength ?? 500)}
            value={(value as string | number) ?? ""}
            onChange={(e) =>
              onChange(
                field.type === "NUMBER"
                  ? e.target.value === ""
                    ? undefined
                    : Number(e.target.value)
                  : e.target.value
              )
            }
          />
        </Labelled>
      );
    }
  }
}
