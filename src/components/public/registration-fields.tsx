"use client";

import type { FormFieldDef } from "@/lib/registration-forms";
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
