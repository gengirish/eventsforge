"use client";

import { DateEcho } from "@/components/dashboard/date-echo";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, TicketPercent } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import {
  formatPaise,
  isoToZonedInput,
  paiseToRupeeInput,
  rupeesToPaise,
  zonedInputToIso,
} from "@/components/format";
import { Field, FormError, SelectInput, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { EmptyState } from "@/components/dashboard/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import type { PromoDto } from "@/app/api/_dto";
import { promoCreateSchema, promoUpdateSchema } from "@/lib/validations";

/**
 * Promo codes, edited inline on the event page.
 *
 * `src/lib/promo.ts` has redeemed codes since it shipped; nothing has ever created one, so a
 * code could only be inserted by hand in SQL. This is the screen.
 *
 * Three things it exists to get right:
 *
 *   1. **Percent in whole percent, stored in basis points.** `valueBps` is what the column
 *      holds and 1000 = 10%, which is not what anybody types. The box says "%", accepts up to
 *      two decimals, and multiplies by 100 — the same posture as the rupees/paise conversion in
 *      `tier-editor.tsx`, and for the same reason: the storage unit is right for arithmetic and
 *      wrong for a human.
 *   2. **`redemptions` is displayed and never edited.** It is written by the conditional UPDATE
 *      inside `redeemPromoCode()`, which is what makes the cap hold under concurrency. There is
 *      no input for it here and `promoUpdateSchema` does not accept one.
 *   3. **Remaining, not just the cap.** "12 of 50 used" answers the question; "cap 50" does
 *      not. The number comes from the API's `redemptionsRemaining` rather than being subtracted
 *      here — one place to remember that `null` means unlimited rather than zero.
 */

// ─────────────────────────────────────────────────────────────────────────────
// One code's form
// ─────────────────────────────────────────────────────────────────────────────

type PromoDraft = {
  code: string;
  type: "PERCENT" | "FLAT" | "FLAT_PER_TICKET";
  minQuantity: string;
  percent: string;
  amountRupees: string;
  maxRedemptions: string;
  startsAt: string;
  endsAt: string;
  active: boolean;
};

type PromoFieldErrors = Partial<Record<keyof PromoDraft, string>>;

function draftFrom(promo: PromoDto | undefined, timezone: string): PromoDraft {
  return {
    code: promo?.code ?? "",
    type: promo?.type ?? "PERCENT",
    // bps → percent for display. `10` rather than `10.00`, because a whole percent is the
    // common case and trailing zeros in an input box invite an organizer to "correct" them.
    percent: promo?.valueBps != null ? String(promo.valueBps / 100) : "10",
    amountRupees: promo?.valuePaise != null ? paiseToRupeeInput(promo.valuePaise) : "100",
    // Blank means unlimited, the same convention the capacity boxes use.
    maxRedemptions: promo?.maxRedemptions != null ? String(promo.maxRedemptions) : "",
    // Blank means no minimum.
    minQuantity: promo?.minQuantity != null ? String(promo.minQuantity) : "",
    startsAt: promo?.startsAt ? isoToZonedInput(promo.startsAt, timezone) : "",
    endsAt: promo?.endsAt ? isoToZonedInput(promo.endsAt, timezone) : "",
    active: promo?.active ?? true,
  };
}

/**
 * Percent → basis points, in integer space.
 *
 * Two decimals is the resolution the column has (1 bps = 0.01%), so more than that is refused
 * rather than rounded — silently turning `7.125%` into `7.13%` on a code an organizer is about
 * to print is the kind of thing nobody notices until a buyer does the arithmetic.
 *
 * `Math.round` on the product rather than a bare multiply: `7.35 * 100` is `734.9999…` in
 * IEEE-754, and `Math.trunc` would store 734 bps for a code the organizer typed as 7.35%.
 */
function percentToBps(value: string): { ok: true; bps: number } | { ok: false; error: string } {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return { ok: false, error: "Enter a percentage, up to two decimal places" };
  }
  const bps = Math.round(Number(trimmed) * 100);
  if (bps < 1) return { ok: false, error: "A discount of zero is not a discount" };
  if (bps > 10_000) return { ok: false, error: "A discount cannot exceed 100%" };
  return { ok: true, bps };
}

function PromoForm({
  eventId,
  timezone,
  promo,
  onDone,
  onCancel,
}: {
  eventId: string;
  timezone: string;
  promo?: PromoDto;
  onDone: () => void;
  onCancel: () => void;
}) {
  const router = useRouter();
  const isEdit = Boolean(promo);
  const uid = promo ? `promo-${promo.id}` : "promo-new";
  const [draft, setDraft] = useState<PromoDraft>(() => draftFrom(promo, timezone));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<PromoFieldErrors>({});

  function set<K extends keyof PromoDraft>(key: K, value: PromoDraft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});

    const next: PromoFieldErrors = {};

    /*
     * Only the field belonging to the selected type is validated or sent. Validating both would
     * refuse a percent code because the (untouched, irrelevant) amount box is empty, and
     * sending both would put a number in a column the API is about to null anyway.
     */
    let valueBps: number | null = null;
    let valuePaise: number | null = null;

    if (draft.type === "PERCENT") {
      const pct = percentToBps(draft.percent);
      if (!pct.ok) next.percent = pct.error;
      else valueBps = pct.bps;
    } else {
      const amount = rupeesToPaise(draft.amountRupees);
      if (!amount.ok) next.amountRupees = amount.error;
      else if (amount.paise < 1) next.amountRupees = "A discount of zero is not a discount";
      else valuePaise = amount.paise;
    }

    let minQuantity: number | null = null;
    const minRaw = draft.minQuantity.trim();
    if (minRaw !== "") {
      if (!/^\d+$/.test(minRaw) || Number(minRaw) < 1 || Number(minRaw) > 100) {
        next.minQuantity = "Enter a whole number from 1 to 100, or leave it blank for no minimum";
      } else {
        minQuantity = Number(minRaw);
      }
    }

    let maxRedemptions: number | null = null;
    const capRaw = draft.maxRedemptions.trim();
    if (capRaw !== "") {
      if (!/^\d+$/.test(capRaw)) {
        next.maxRedemptions = "Enter a whole number, or leave it blank for unlimited";
      } else if (Number(capRaw) < 1) {
        next.maxRedemptions = "A cap of zero would make the code unusable — deactivate it instead";
      } else {
        maxRedemptions = Number(capRaw);
      }
    }

    const startsAt = draft.startsAt ? zonedInputToIso(draft.startsAt, timezone) : null;
    const endsAt = draft.endsAt ? zonedInputToIso(draft.endsAt, timezone) : null;
    if (draft.startsAt && !startsAt) next.startsAt = "That date could not be read";
    if (draft.endsAt && !endsAt) next.endsAt = "That date could not be read";

    if (Object.keys(next).length > 0) {
      setFieldErrors(next);
      return;
    }

    const body = {
      code: draft.code,
      type: draft.type,
      valueBps,
      valuePaise,
      // null (not omitted) so clearing the box on edit removes an existing minimum.
      minQuantity,
      maxRedemptions,
      startsAt,
      endsAt,
      active: draft.active,
    };

    // The same schemas the route parses, run here first. Client and server cannot disagree
    // about what a valid code is — the rule `registration-forms.ts` already applies to the
    // checkout form.
    const parsed = isEdit
      ? promoUpdateSchema.safeParse({ ...body, id: promo!.id })
      : promoCreateSchema.safeParse(body);

    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "");
      const map: Record<string, keyof PromoDraft> = {
        code: "code",
        valueBps: "percent",
        valuePaise: "amountRupees",
        minQuantity: "minQuantity",
        maxRedemptions: "maxRedemptions",
        startsAt: "startsAt",
        endsAt: "endsAt",
      };
      const key = map[path];
      if (key && issue) setFieldErrors({ [key]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    setPending(true);
    const res = isEdit
      ? await api.patch<PromoDto>(`/api/events/${eventId}/promos`, parsed.data)
      : await api.post<PromoDto>(`/api/events/${eventId}/promos`, parsed.data);

    setPending(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      // The duplicate-code 409 names the code, so it is shown exactly as the API wrote it.
      setError(res.error);
      return;
    }

    toast.success(isEdit ? "Promo code saved" : "Promo code created");
    onDone();
    router.refresh();
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label={isEdit ? `Edit promo code ${promo!.code}` : "New promo code"}
      className="space-y-4 rounded-lg border border-border p-4"
    >
      <FormError message={error} />

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          id={`${uid}-code`}
          label="Code"
          required
          hint="Letters, numbers and hyphens. Stored uppercase; buyers can type it in any case."
          error={fieldErrors.code}
        >
          <Input
            {...fieldA11y(`${uid}-code`, true, fieldErrors.code)}
            value={draft.code}
            // Uppercased as the organizer types, so what they see is what is stored and what a
            // poster should say. `promoCodeSchema` does the same on the way in — this is the
            // display half, not the control.
            onChange={(e) => set("code", e.target.value.toUpperCase())}
            placeholder="TEAM25"
            className="font-mono"
            disabled={pending}
          />
        </Field>

        <Field id={`${uid}-type`} label="Discount type" required>
          <SelectInput
            {...fieldA11y(`${uid}-type`)}
            value={draft.type}
            onChange={(e) => set("type", e.target.value as PromoDraft["type"])}
            disabled={pending}
          >
            <option value="PERCENT">Percentage off</option>
            <option value="FLAT">Fixed amount off</option>
            <option value="FLAT_PER_TICKET">Amount off per ticket (₹)</option>
          </SelectInput>
        </Field>

        {/*
          One value row, switched by the type above — not two rows with one disabled. A visible
          box that does nothing is a box somebody fills in, and the value it holds is then the
          one number on this form that will not be saved.
        */}
        {draft.type === "PERCENT" ? (
          <Field
            id={`${uid}-percent`}
            label="Percentage off (%)"
            required
            hint="Up to two decimals. 100% comps the ticket and skips the payment gateway."
            error={fieldErrors.percent}
          >
            <Input
              {...fieldA11y(`${uid}-percent`, true, fieldErrors.percent)}
              inputMode="decimal"
              value={draft.percent}
              onChange={(e) => set("percent", e.target.value)}
              placeholder="10"
              disabled={pending}
            />
          </Field>
        ) : (
          <Field
            id={`${uid}-amount`}
            label={draft.type === "FLAT_PER_TICKET" ? "Amount off per ticket (₹)" : "Amount off (₹)"}
            required
            hint={
              draft.type === "FLAT_PER_TICKET"
                ? "Taken off each ticket on a paid ticket type. Capped at the cart subtotal."
                : "Capped at the cart subtotal — a discount never makes a total negative."
            }
            error={fieldErrors.amountRupees}
          >
            <Input
              {...fieldA11y(`${uid}-amount`, true, fieldErrors.amountRupees)}
              inputMode="decimal"
              value={draft.amountRupees}
              onChange={(e) => set("amountRupees", e.target.value)}
              placeholder="100"
              disabled={pending}
            />
          </Field>
        )}

        <Field
          id={`${uid}-min`}
          label="Minimum tickets"
          hint="Counts tickets on paid ticket types. Below this, the code gives no discount."
          error={fieldErrors.minQuantity}
        >
          <Input
            {...fieldA11y(`${uid}-min`, true, fieldErrors.minQuantity)}
            inputMode="numeric"
            value={draft.minQuantity}
            onChange={(e) => set("minQuantity", e.target.value)}
            placeholder="No minimum"
            disabled={pending}
          />
        </Field>

        <Field
          id={`${uid}-cap`}
          label="Redemption limit"
          hint="Leave blank for unlimited."
          error={fieldErrors.maxRedemptions}
        >
          <Input
            {...fieldA11y(`${uid}-cap`, true, fieldErrors.maxRedemptions)}
            inputMode="numeric"
            value={draft.maxRedemptions}
            onChange={(e) => set("maxRedemptions", e.target.value)}
            placeholder="Unlimited"
            disabled={pending}
          />
        </Field>

        <Field
          id={`${uid}-starts`}
          label="Valid from"
          hint={`Optional. Local time in ${timezone}.`}
          error={fieldErrors.startsAt}
        >
          <Input
            {...fieldA11y(`${uid}-starts`, true, fieldErrors.startsAt)}
            type="datetime-local"
            value={draft.startsAt}
            onChange={(e) => set("startsAt", e.target.value)}
            disabled={pending}
          />
          <DateEcho value={draft.startsAt} />
        </Field>

        <Field
          id={`${uid}-ends`}
          label="Valid until"
          hint={`Optional. Local time in ${timezone}.`}
          error={fieldErrors.endsAt}
        >
          <Input
            {...fieldA11y(`${uid}-ends`, true, fieldErrors.endsAt)}
            type="datetime-local"
            value={draft.endsAt}
            onChange={(e) => set("endsAt", e.target.value)}
            disabled={pending}
          />
          <DateEcho value={draft.endsAt} />
        </Field>
      </div>

      <label className="flex items-start gap-3 rounded-[var(--radius-base)] border border-[var(--line)] p-3">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--violet-glow)]"
          checked={draft.active}
          onChange={(e) => set("active", e.target.checked)}
          disabled={pending}
        />
        <span className="text-sm">
          <span className="font-medium">Active</span>
          <span className="block text-[var(--ink-muted)]">
            Turning this off stops the code being accepted immediately. Orders that already used
            it keep their discount — nothing is retracted once money has moved.
          </span>
        </span>
      </label>

      <div className="flex flex-wrap gap-2">
        <SubmitButton pending={pending}>
          {isEdit ? "Save promo code" : "Create promo code"}
        </SubmitButton>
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

/** The discount, in the unit the organizer chose rather than the one the column holds. */
function discountLabel(promo: PromoDto): string {
  const min = promo.minQuantity != null ? ` · min ${promo.minQuantity}` : "";
  if (promo.type === "PERCENT") {
    return promo.valueBps == null ? "No discount set" : `${promo.valueBps / 100}% off${min}`;
  }
  if (promo.valuePaise == null) return "No discount set";
  const per = promo.type === "FLAT_PER_TICKET" ? " per ticket" : "";
  return `${formatPaise(promo.valuePaise)} off${per}${min}`;
}

/**
 * Usage, as a sentence rather than a pair of numbers.
 *
 * `redemptionsRemaining` is null for an unlimited code, which is the case that would otherwise
 * render "12 of null used" or, worse, silently subtract to a negative.
 */
function usageLabel(promo: PromoDto): string {
  if (promo.maxRedemptions == null) {
    return promo.redemptions === 1 ? "1 use · unlimited" : `${promo.redemptions} uses · unlimited`;
  }
  return `${promo.redemptions} of ${promo.maxRedemptions} used · ${promo.redemptionsRemaining} left`;
}

function PromoRow({
  promo,
  onEdit,
  onToggleActive,
  busy,
}: {
  promo: PromoDto;
  onEdit: () => void;
  onToggleActive: () => void;
  busy: boolean;
}) {
  const exhausted = promo.redemptionsRemaining === 0;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-mono font-medium">{promo.code}</p>
          {!promo.active ? <Badge variant="outline">Inactive</Badge> : null}
          {/* Distinct from "Inactive": an exhausted code was switched off by its own cap, and
              re-activating it will not help. Collapsing the two sends an organizer to the
              wrong control. */}
          {promo.active && exhausted ? <Badge variant="outline">Fully redeemed</Badge> : null}
        </div>
        <p className="mt-0.5 text-sm text-muted-foreground">
          {discountLabel(promo)} · {usageLabel(promo)}
        </p>
      </div>
      <div className="flex gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onEdit} disabled={busy}>
          Edit
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onToggleActive} disabled={busy}>
          {promo.active ? "Deactivate" : "Activate"}
        </Button>
      </div>
    </div>
  );
}

export function PromoEditor({
  eventId,
  timezone,
  promos,
}: {
  eventId: string;
  timezone: string;
  promos: PromoDto[];
}) {
  const router = useRouter();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  async function toggleActive(promo: PromoDto) {
    if (busyId) return;
    setListError(null);
    setBusyId(promo.id);
    const res = await api.patch<PromoDto>(`/api/events/${eventId}/promos`, {
      id: promo.id,
      active: !promo.active,
    });
    setBusyId(null);
    if (!res.ok) {
      setListError(res.error);
      return;
    }
    toast.success(promo.active ? "Promo code deactivated" : "Promo code activated");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <TicketPercent aria-hidden="true" className="size-4" />
          Promo codes
        </CardTitle>
        <CardDescription>
          Discounts buyers type at checkout. Codes here apply to this event only.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <FormError message={listError} />

        {promos.length === 0 && !adding ? (
          <EmptyState
            title="No promo codes yet"
            description="Create a code for a partner, a team booking or an early-bird push. A code is redeemed when the order is created, so an abandoned checkout releases it again."
            helpTo="organizers/promo-codes"
            action={
              <Button type="button" onClick={() => setAdding(true)}>
                <Plus aria-hidden="true" className="size-4" />
                Create promo code
              </Button>
            }
          />
        ) : null}

        {promos.map((promo) =>
          editingId === promo.id ? (
            <PromoForm
              key={promo.id}
              eventId={eventId}
              timezone={timezone}
              promo={promo}
              onDone={() => setEditingId(null)}
              onCancel={() => setEditingId(null)}
            />
          ) : (
            <PromoRow
              key={promo.id}
              promo={promo}
              busy={busyId === promo.id}
              onEdit={() => {
                setAdding(false);
                setEditingId(promo.id);
              }}
              onToggleActive={() => void toggleActive(promo)}
            />
          )
        )}

        {adding ? (
          <>
            <Separator />
            <PromoForm
              eventId={eventId}
              timezone={timezone}
              onDone={() => setAdding(false)}
              onCancel={() => setAdding(false)}
            />
          </>
        ) : promos.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setEditingId(null);
              setAdding(true);
            }}
          >
            <Plus aria-hidden="true" className="size-4" />
            Create promo code
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
