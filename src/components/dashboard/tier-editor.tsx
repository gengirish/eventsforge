"use client";

import { DateEcho } from "@/components/dashboard/date-echo";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Ticket } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import {
  formatCapacity,
  formatPaise,
  isUnlimitedCapacity,
  isoToZonedInput,
  paiseToRupeeInput,
  rupeesToPaise,
  zonedInputToIso,
} from "@/components/format";
import { Field, FormError, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { EmptyState } from "@/components/dashboard/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import type { EventDto, TierDto } from "@/app/api/_dto";
import { UNLIMITED_CAPACITY } from "@/lib/constants";
import { committedSeats } from "@/lib/plan-limits";
import { tierCreateSchema, tierUpdateSchema } from "@/lib/validations";

/**
 * Ticket types, edited inline on the event page.
 *
 * Two things this component exists to get right:
 *
 *   1. **Rupees in, paise out.** The price field is rupees because that is what a human types.
 *      `rupeesToPaise` is the only conversion, it refuses more than two decimals, and it
 *      rounds — a float never reaches `pricePaise`.
 *   2. **The capacity 409 is shown verbatim.** Reducing `quantityTotal` below
 *      `quantitySold + quantityHeld` comes back as "Capacity cannot go below 35 — 30 sold and
 *      5 currently held". Those numbers are the entire value of the message, so it is rendered
 *      as-is rather than replaced with "Could not save".
 *
 * `quantityHeld` / `quantitySold` are read-only everywhere here. Only `src/lib/inventory.ts`
 * (phase 3) writes them, and `tierUpdateSchema` does not even accept them.
 */

// ─────────────────────────────────────────────────────────────────────────────
// One tier's form
// ─────────────────────────────────────────────────────────────────────────────

type TierDraft = {
  name: string;
  groupName: string;
  description: string;
  priceRupees: string;
  quantityTotal: string;
  minPerOrder: string;
  maxPerOrder: string;
  minAgeYears: string;
  salesStartAt: string;
  salesEndAt: string;
  includesMeal: boolean;
  inviteOnly: boolean;
};

type TierFieldErrors = Partial<Record<keyof TierDraft, string>>;

function draftFrom(tier: TierDto | undefined, timezone: string): TierDraft {
  return {
    name: tier?.name ?? "",
    groupName: tier?.groupName ?? "",
    description: tier?.description ?? "",
    priceRupees: tier ? paiseToRupeeInput(tier.pricePaise) : "0",
    // Blank round-trips as "unlimited" rather than showing the organizer a bare 1000000 they
    // did not type and would have to know the meaning of.
    quantityTotal: tier ? (isUnlimitedCapacity(tier.quantityTotal) ? "" : String(tier.quantityTotal)) : "100",
    minPerOrder: String(tier?.minPerOrder ?? 1),
    maxPerOrder: String(tier?.maxPerOrder ?? 10),
    // Blank means no floor, matching the nullable column. "0" would be a floor of zero, which
    // is the same thing in practice but reads as a deliberate setting.
    minAgeYears: tier?.minAgeYears != null ? String(tier.minAgeYears) : "",
    salesStartAt: tier?.salesStartAt ? isoToZonedInput(tier.salesStartAt, timezone) : "",
    salesEndAt: tier?.salesEndAt ? isoToZonedInput(tier.salesEndAt, timezone) : "",
    includesMeal: tier?.includesMeal ?? false,
    inviteOnly: tier?.inviteOnly ?? false,
  };
}

function wholeNumber(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  return Number(value.trim());
}

function TierForm({
  eventId,
  timezone,
  tier,
  groupOptions,
  hasDateOfBirthField,
  seatCap = null,
  onDone,
  onCancel,
}: {
  eventId: string;
  timezone: string;
  tier?: TierDto;
  /** The plan's seats-per-event ceiling, or `null` when unlimited. On a capped plan a blank box
   *  cannot mean "unlimited", so it is refused here rather than earning the server's 409. */
  seatCap?: number | null;
  /** Group names already used on this event, offered as suggestions. */
  groupOptions: string[];
  /** Whether any live field carries the DATE_OF_BIRTH semantic — an age floor needs one. */
  hasDateOfBirthField: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const router = useRouter();
  const isEdit = Boolean(tier);
  const uid = tier ? `tier-${tier.id}` : "tier-new";
  const [draft, setDraft] = useState<TierDraft>(() => draftFrom(tier, timezone));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<TierFieldErrors>({});
  const groupOptionsId = `${uid}-group-options`;

  function set<K extends keyof TierDraft>(key: K, value: TierDraft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});

    const next: TierFieldErrors = {};

    const price = rupeesToPaise(draft.priceRupees);
    if (!price.ok) next.priceRupees = price.error;

    // Blank means unlimited, the same convention `event-composer.tsx`'s Capacity row uses. One
    // rule in both places, or an organizer learns it on create and is refused on edit.
    const blank = draft.quantityTotal.trim() === "";
    const quantityTotal = blank ? UNLIMITED_CAPACITY : wholeNumber(draft.quantityTotal);
    if (seatCap !== null && blank) {
      next.quantityTotal = `Enter how many tickets — your plan allows up to ${seatCap} seats per event`;
    } else if (quantityTotal === null) {
      next.quantityTotal =
        seatCap === null
          ? "Enter a whole number of tickets, or leave it blank for unlimited"
          : "Enter a whole number of tickets";
    }

    const minPerOrder = wholeNumber(draft.minPerOrder);
    if (minPerOrder === null) next.minPerOrder = "Enter a whole number";

    const maxPerOrder = wholeNumber(draft.maxPerOrder);
    if (maxPerOrder === null) next.maxPerOrder = "Enter a whole number";

    // Blank is "no floor" and must stay null, not become 0.
    const minAgeRaw = draft.minAgeYears.trim();
    const minAgeYears = minAgeRaw === "" ? null : wholeNumber(minAgeRaw);
    if (minAgeYears === null && minAgeRaw !== "") {
      next.minAgeYears = "Enter a whole number of years, or leave it blank";
    }

    const salesStartAt = draft.salesStartAt
      ? zonedInputToIso(draft.salesStartAt, timezone)
      : null;
    const salesEndAt = draft.salesEndAt ? zonedInputToIso(draft.salesEndAt, timezone) : null;
    if (draft.salesStartAt && !salesStartAt) next.salesStartAt = "That date could not be read";
    if (draft.salesEndAt && !salesEndAt) next.salesEndAt = "That date could not be read";

    if (Object.keys(next).length > 0) {
      setFieldErrors(next);
      return;
    }

    const payload = {
      ...(isEdit ? { id: tier!.id } : {}),
      name: draft.name.trim(),
      description: draft.description.trim(),
      // Empty means ungrouped. `nullable()` on the route turns "" into null, so an emptied box
      // clears the heading rather than creating one named empty string.
      groupName: draft.groupName.trim(),
      pricePaise: price.ok ? price.paise : 0,
      quantityTotal: quantityTotal!,
      minPerOrder: minPerOrder!,
      maxPerOrder: maxPerOrder!,
      minAgeYears,
      salesStartAt,
      salesEndAt,
      includesMeal: draft.includesMeal,
      inviteOnly: draft.inviteOnly,
    };

    const parsed = (isEdit ? tierUpdateSchema : tierCreateSchema).safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "");
      const map: Record<string, keyof TierDraft> = {
        name: "name",
        description: "description",
        groupName: "groupName",
        pricePaise: "priceRupees",
        quantityTotal: "quantityTotal",
        minPerOrder: "minPerOrder",
        maxPerOrder: "maxPerOrder",
        minAgeYears: "minAgeYears",
        salesStartAt: "salesStartAt",
        salesEndAt: "salesEndAt",
      };
      const key = map[path];
      if (key && issue) setFieldErrors({ [key]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    setPending(true);
    const res = isEdit
      ? await api.patch<TierDto>(`/api/events/${eventId}/tiers`, parsed.data)
      : await api.post<TierDto>(`/api/events/${eventId}/tiers`, parsed.data);

    setPending(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      // The capacity conflict lands here. Its text carries the sold and held counts, so it is
      // shown exactly as the API wrote it.
      setError(res.error);
      return;
    }

    toast.success(isEdit ? "Ticket type saved" : "Ticket type added");
    onDone();
    router.refresh();
  }

  const floor = tier ? tier.quantitySold + tier.quantityHeld : 0;

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      // Named so the two forms on this page — the event's and each tier's — are separately
      // addressable to a screen reader and to a test. "Description" appears in both.
      aria-label={isEdit ? `Edit ticket type ${tier!.name}` : "New ticket type"}
      className="space-y-4 rounded-lg border border-border p-4"
    >
      <FormError message={error} />

      <div className="grid gap-4 sm:grid-cols-2">
        <Field id={`${uid}-name`} label="Name" required error={fieldErrors.name}>
          <Input
            {...fieldA11y(`${uid}-name`, false, fieldErrors.name)}
            value={draft.name}
            onChange={(e) => set("name", e.target.value)}
            placeholder="Early Bird"
            disabled={pending}
          />
        </Field>

        <Field
          id={`${uid}-group`}
          label="Group"
          hint="Optional heading on the public list. Tiers sharing a spelling group together."
          error={fieldErrors.groupName}
        >
          <Input
            {...fieldA11y(`${uid}-group`, true, fieldErrors.groupName)}
            value={draft.groupName}
            onChange={(e) => set("groupName", e.target.value)}
            placeholder="No group"
            // Existing group names as suggestions rather than a dropdown. The match is by exact
            // string, so the failure this prevents is a typo splitting one group into two — but
            // a closed list would also stop an organizer naming a new group, which is the more
            // common action on an event with none.
            list={groupOptionsId}
            disabled={pending}
          />
          {groupOptions.length > 0 ? (
            <datalist id={groupOptionsId}>
              {groupOptions.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          ) : null}
        </Field>

        <Field
          id={`${uid}-price`}
          label="Price (₹)"
          required
          hint="In rupees. Use 0 for a free ticket."
          error={fieldErrors.priceRupees}
        >
          <Input
            {...fieldA11y(`${uid}-price`, true, fieldErrors.priceRupees)}
            inputMode="decimal"
            value={draft.priceRupees}
            onChange={(e) => set("priceRupees", e.target.value)}
            disabled={pending}
          />
        </Field>
      </div>

      <Field id={`${uid}-description`} label="Description" error={fieldErrors.description}>
        <Input
          {...fieldA11y(`${uid}-description`, false, fieldErrors.description)}
          value={draft.description}
          onChange={(e) => set("description", e.target.value)}
          placeholder="Includes race kit and finisher medal"
          disabled={pending}
        />
      </Field>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          id={`${uid}-quantity`}
          label="Capacity"
          required
          hint={
            tier && floor > 0
              ? `Cannot go below ${floor} — ${tier.quantitySold} sold, ${tier.quantityHeld} held`
              : seatCap === null
                ? "Total tickets in this tier. Leave blank for unlimited."
                : `Total tickets in this tier. Your plan allows ${seatCap} across all ticket types.`
          }
          error={fieldErrors.quantityTotal}
        >
          <Input
            {...fieldA11y(`${uid}-quantity`, true, fieldErrors.quantityTotal)}
            inputMode="numeric"
            value={draft.quantityTotal}
            onChange={(e) => set("quantityTotal", e.target.value)}
            placeholder={seatCap === null ? "Unlimited" : undefined}
            disabled={pending}
          />
        </Field>

        <Field id={`${uid}-min`} label="Min per order" error={fieldErrors.minPerOrder}>
          <Input
            {...fieldA11y(`${uid}-min`, false, fieldErrors.minPerOrder)}
            inputMode="numeric"
            value={draft.minPerOrder}
            onChange={(e) => set("minPerOrder", e.target.value)}
            disabled={pending}
          />
        </Field>

        <Field id={`${uid}-max`} label="Max per order" error={fieldErrors.maxPerOrder}>
          <Input
            {...fieldA11y(`${uid}-max`, false, fieldErrors.maxPerOrder)}
            inputMode="numeric"
            value={draft.maxPerOrder}
            onChange={(e) => set("maxPerOrder", e.target.value)}
            disabled={pending}
          />
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          id={`${uid}-min-age`}
          label="Minimum age"
          hint="Optional. In whole years, measured on the day of the event."
          error={fieldErrors.minAgeYears}
        >
          <Input
            {...fieldA11y(`${uid}-min-age`, true, fieldErrors.minAgeYears)}
            inputMode="numeric"
            value={draft.minAgeYears}
            onChange={(e) => set("minAgeYears", e.target.value)}
            placeholder="No limit"
            disabled={pending}
          />
          {/*
            An age floor is checked against the answer to the question marked as the date of
            birth. Without one there is nothing to check, and the checkout silently admits
            everybody — so the gap is stated here rather than discovered at a gate.

            Deliberately a warning and not a refusal: the two are usually configured minutes
            apart, and blocking the tier until the question exists would force an order of work
            on the organizer for no safety gain.
          */}
          {draft.minAgeYears.trim() !== "" && !hasDateOfBirthField ? (
            <p
              role="alert"
              className="mt-1.5 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-3 py-2 text-xs text-[var(--warning)]"
            >
              No registration question on this event is marked as the date of birth, so this age
              limit cannot be checked and nobody will be refused. Add a Date question and set
              &ldquo;What this is&rdquo; to Date of birth.
            </p>
          ) : null}
        </Field>

        <Field
          id={`${uid}-sales-start`}
          label="Sales start"
          hint={`Optional. Local time in ${timezone}.`}
          error={fieldErrors.salesStartAt}
        >
          <Input
            {...fieldA11y(`${uid}-sales-start`, true, fieldErrors.salesStartAt)}
            type="datetime-local"
            value={draft.salesStartAt}
            onChange={(e) => set("salesStartAt", e.target.value)}
            disabled={pending}
          />
          <DateEcho value={draft.salesStartAt} />
        </Field>

        <Field
          id={`${uid}-sales-end`}
          label="Sales end"
          hint={`Optional. Local time in ${timezone}.`}
          error={fieldErrors.salesEndAt}
        >
          <Input
            {...fieldA11y(`${uid}-sales-end`, true, fieldErrors.salesEndAt)}
            type="datetime-local"
            value={draft.salesEndAt}
            onChange={(e) => set("salesEndAt", e.target.value)}
            disabled={pending}
          />
          <DateEcho value={draft.salesEndAt} />
        </Field>
      </div>

      {/*
        The meal rail. Ticking this mints one coupon per ticket sold on this tier, at payment
        time, with its own QR redeemed once at a food counter.

        It is NOT the same as selling a separate free "food" tier — that mints an ordinary
        ticket with an *entry* QR, consumes inventory, and creates no coupon, so the counter
        refuses it while the door lets it through.

        Read at mint time only: un-ticking it later stops new coupons and cannot retract ones
        already issued, which is why the hint says so rather than leaving an organizer to
        discover it after a refund argument.
      */}
      <label className="flex items-start gap-3 rounded-[var(--radius-base)] border border-[var(--line)] p-3">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--violet-glow)]"
          checked={draft.includesMeal}
          onChange={(e) => set("includesMeal", e.target.checked)}
          disabled={pending}
        />
        <span className="text-sm">
          <span className="font-medium">Includes a meal</span>
          <span className="block text-[var(--ink-muted)]">
            Every ticket on this tier gets a separate meal coupon QR, collected once at the food
            counter. Turning this off later stops new coupons but does not cancel ones already
            issued.
          </span>
        </span>
      </label>

      {/*
        The comp-invite rail. Ticking this takes the tier off sale entirely — not "unlisted",
        which is what `hidden` means and which `takeHold()` has never refused. An `inviteOnly`
        tier is refused by the hold statement itself, so the only way onto it is the Invite
        someone card below, and a ₹0 crew tier stops being a giveaway anyone holding its id can
        claim.

        Price is not forced to ₹0 here, because this flag and the price are separate facts and
        an organizer may be part-way through either. `inviteAttendee()` refuses a paid tier at
        the point it matters, with a message that says why.
      */}
      <label className="flex items-start gap-3 rounded-[var(--radius-base)] border border-[var(--line)] p-3">
        <input
          type="checkbox"
          className="mt-1 size-4 accent-[var(--violet-glow)]"
          checked={draft.inviteOnly}
          onChange={(e) => set("inviteOnly", e.target.checked)}
          disabled={pending}
        />
        <span className="text-sm">
          <span className="font-medium">Invitation only</span>
          <span className="block text-[var(--ink-muted)]">
            Nobody can buy this tier, even with a direct link. Use it for hosts, volunteers and
            guests, and issue seats from &ldquo;Invite someone&rdquo; below. Set the price to ₹0 —
            an invite is refused on a paid tier, because comping one would record a sale that
            never happened.
          </span>
        </span>
      </label>

      <div className="flex flex-wrap gap-2">
        <SubmitButton pending={pending}>
          {isEdit ? "Save ticket type" : "Add ticket type"}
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

function TierRow({
  tier,
  onEdit,
  onArchiveToggle,
  busy,
  expiredHeld = 0,
}: {
  tier: TierDto;
  onEdit: () => void;
  onArchiveToggle: () => void;
  busy: boolean;
  /** Of `tier.quantityHeld`, how many seats sit in holds already past expiry. */
  expiredHeld?: number;
}) {
  const archived = tier.archivedAt !== null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <p className="font-medium">{tier.name}</p>
          {archived ? <Badge variant="outline">Archived</Badge> : null}
          {tier.hidden ? <Badge variant="outline">Hidden</Badge> : null}
          {tier.inviteOnly ? <Badge variant="outline">Invite only</Badge> : null}
          {tier.groupName ? <Badge variant="outline">{tier.groupName}</Badge> : null}
          {tier.minAgeYears != null ? (
            <Badge variant="outline">{tier.minAgeYears}+</Badge>
          ) : null}
        </div>
        {/* A tier the composer created as "Unlimited" holds `UNLIMITED_CAPACITY`. Printing
            "999,993 of 1,000,000 available" would be true and useless, so both halves go
            through `formatCapacity` — the same predicate the composer and `/e/[slug]` use. */}
        <p className="mt-0.5 text-sm text-muted-foreground">
          {formatPaise(tier.pricePaise)} · {tier.quantitySold} sold · {tier.quantityHeld} held
          {/* A bare "1 held" read as a live checkout 45 days after it lapsed (QA D2). Say how
              much of it is expired, without releasing it — see `loadExpiredHeldByTier()`. */}
          {expiredHeld > 0 ? ` (${expiredHeld} in expired checkouts)` : null} ·{" "}
          {isUnlimitedCapacity(tier.quantityTotal)
            ? "unlimited capacity"
            : `${formatCapacity(tier.quantityAvailable)} of ${formatCapacity(tier.quantityTotal)} available`}
        </p>
      </div>
      <div className="flex gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onEdit} disabled={busy}>
          Edit
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onArchiveToggle}
          disabled={busy}
        >
          {archived ? "Restore" : "Archive"}
        </Button>
      </div>
    </div>
  );
}

export function TierEditor({
  event,
  hasDateOfBirthField = false,
  seatCap = null,
  expiredHeldByTier = {},
}: {
  event: EventDto;
  /** From `loadEventFields()`. Drives the warning on the Minimum age row. */
  hasDateOfBirthField?: boolean;
  /** `OrgDto.planLimits.maxSeatsPerEvent`. The server enforces it either way. */
  seatCap?: number | null;
  /** From `loadExpiredHeldByTier()`: seats in ACTIVE holds already past expiry, per tier id. */
  expiredHeldByTier?: Record<string, number>;
}) {
  const router = useRouter();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  const active = event.tiers.filter((t) => t.archivedAt === null);

  // Every group name already in use, including on archived tiers — an organizer restoring one
  // should be offered the heading it used to sit under.
  const groupOptions = [
    ...new Set(event.tiers.map((t) => t.groupName).filter((g): g is string => Boolean(g))),
  ].sort();

  async function toggleArchive(tier: TierDto) {
    if (busyId) return;
    setListError(null);
    setBusyId(tier.id);
    const res = await api.patch<TierDto>(`/api/events/${event.id}/tiers`, {
      id: tier.id,
      archived: tier.archivedAt === null,
    });
    setBusyId(null);
    if (!res.ok) {
      setListError(res.error);
      return;
    }
    toast.success(tier.archivedAt === null ? "Ticket type archived" : "Ticket type restored");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Ticket aria-hidden="true" className="size-4" />
          Ticket types
        </CardTitle>
        {/* Only while it is true. With a live tier the sentence is stale advice, and it stayed on
            screen after publishing, where it reads as though something is still wrong. */}
        {active.length === 0 ? (
          <CardDescription>
            An event needs at least one ticket type before it can be published.
          </CardDescription>
        ) : null}
        {seatCap !== null ? (
          <CardDescription>
            Your plan allows up to {seatCap} seats per event, across all ticket types. This event
            has {committedSeats(event.tiers)}.
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        <FormError message={listError} />

        {event.tiers.length === 0 && !adding ? (
          <EmptyState
            title="No ticket types yet"
            description="Add the first tier — a name, a price in rupees, and how many seats it holds."
            helpTo="organizers/ticket-types-and-capacity"
            action={
              <Button type="button" onClick={() => setAdding(true)}>
                <Plus aria-hidden="true" className="size-4" />
                Add ticket type
              </Button>
            }
          />
        ) : null}

        {event.tiers.map((tier) =>
          editingId === tier.id ? (
            <TierForm
              key={tier.id}
              eventId={event.id}
              timezone={event.timezone}
              tier={tier}
              groupOptions={groupOptions}
              hasDateOfBirthField={hasDateOfBirthField}
              seatCap={seatCap}
              onDone={() => setEditingId(null)}
              onCancel={() => setEditingId(null)}
            />
          ) : (
            <TierRow
              key={tier.id}
              tier={tier}
              busy={busyId === tier.id}
              expiredHeld={expiredHeldByTier[tier.id] ?? 0}
              onEdit={() => {
                setAdding(false);
                setEditingId(tier.id);
              }}
              onArchiveToggle={() => void toggleArchive(tier)}
            />
          )
        )}

        {adding ? (
          <>
            <Separator />
            <TierForm
              eventId={event.id}
              timezone={event.timezone}
              groupOptions={groupOptions}
              hasDateOfBirthField={hasDateOfBirthField}
              seatCap={seatCap}
              onDone={() => setAdding(false)}
              onCancel={() => setAdding(false)}
            />
          </>
        ) : event.tiers.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setEditingId(null);
              setAdding(true);
            }}
          >
            <Plus aria-hidden="true" className="size-4" />
            Add ticket type
          </Button>
        ) : null}

        {active.length === 0 && event.tiers.length > 0 ? (
          <p className="text-sm text-muted-foreground">
            Every ticket type is archived. Restore one, or add another, before publishing.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
