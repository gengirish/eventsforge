"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { FeeBearer } from "@prisma/client";
import { api } from "@/components/api-client";
import {
  Field,
  FormError,
  SelectInput,
  SubmitButton,
  fieldA11y,
} from "@/components/dashboard/form-parts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { OrgDto } from "@/app/api/_dto";
import { orgUpdateSchema } from "@/lib/validations";

/**
 * Organization profile and payout settings. `PUT /api/org`, OWNER only.
 *
 * `slug` is still not here and still not editable: it is the public /o/[orgSlug] URL that has
 * already been shared, and changing it breaks every link. That is a support action.
 *
 * The fee rates **are** editable now. Two things to understand before using them:
 *
 *   1. **They apply to new orders only.** Every Order snapshots `platformFeeBpsSnapshot` and
 *      `feeBearerSnapshot` at creation, and CLAUDE.md forbids recomputing a historical fee from
 *      current settings — an organizer disputing an old invoice must get the number they were
 *      actually charged.
 *   2. **`feeBearer` decides who feels it.** BUYER adds the fee on top of the ticket price;
 *      ORGANIZER absorbs it out of the payout. Changing the rate with ORGANIZER selected
 *      quietly changes what the organizer nets per ticket.
 */

type Draft = {
  name: string;
  about: string;
  logoUrl: string;
  website: string;
  supportEmail: string;
  supportPhone: string;
  feeBearer: FeeBearer;
  platformFeeBps: string;
  platformFeeFlatRupees: string;
  payoutAccountName: string;
  payoutAccountLast4: string;
  payoutIfsc: string;
  payoutVpa: string;
};

type FieldErrors = Partial<Record<keyof Draft, string>>;

export function OrgForm({ org }: { org: OrgDto }) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(() => ({
    name: org.name,
    about: org.about ?? "",
    logoUrl: org.logoUrl ?? "",
    website: org.website ?? "",
    supportEmail: org.supportEmail ?? "",
    supportPhone: org.supportPhone ?? "",
    feeBearer: org.finance?.feeBearer ?? "BUYER",
    platformFeeBps: String(org.finance?.platformFeeBps ?? 0),
    // Rupees in the input, paise on the wire — the same convention the tier editor uses, so an
    // organizer never types a number in a unit they do not think in.
    platformFeeFlatRupees: ((org.finance?.platformFeeFlatPaise ?? 0) / 100).toFixed(2),
    payoutAccountName: org.finance?.payoutAccountName ?? "",
    payoutAccountLast4: org.finance?.payoutAccountLast4 ?? "",
    payoutIfsc: org.finance?.payoutIfsc ?? "",
    payoutVpa: org.finance?.payoutVpa ?? "",
  }));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});

    const parsed = orgUpdateSchema.safeParse({
      name: draft.name.trim(),
      about: draft.about.trim(),
      logoUrl: draft.logoUrl.trim(),
      website: draft.website.trim(),
      supportEmail: draft.supportEmail.trim(),
      supportPhone: draft.supportPhone.trim(),
      feeBearer: draft.feeBearer,
      platformFeeBps: Number(draft.platformFeeBps || 0),
      platformFeeFlatPaise: Math.round(Number(draft.platformFeeFlatRupees || 0) * 100),
      payoutAccountName: draft.payoutAccountName.trim(),
      payoutAccountLast4: draft.payoutAccountLast4.trim(),
      payoutIfsc: draft.payoutIfsc.trim(),
      payoutVpa: draft.payoutVpa.trim(),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "") as keyof Draft;
      if (issue && path in draft) setFieldErrors({ [path]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    setPending(true);
    const res = await api.put<OrgDto>("/api/org", parsed.data);
    setPending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/settings");
        return;
      }
      setError(res.error);
      return;
    }

    toast.success("Organization updated");
    router.refresh();
  }

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label="Organization settings"
      className="space-y-6"
    >
      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
          <CardDescription>
            Shown to attendees on your public page, /o/{org.slug}.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <FormError message={error} />

          <Field id="org-form-name" label="Name" required error={fieldErrors.name}>
            <Input
              {...fieldA11y("org-form-name", false, fieldErrors.name)}
              value={draft.name}
              onChange={(e) => set("name", e.target.value)}
              disabled={pending}
            />
          </Field>

          <Field id="org-form-about" label="About" error={fieldErrors.about}>
            <Textarea
              {...fieldA11y("org-form-about", false, fieldErrors.about)}
              value={draft.about}
              onChange={(e) => set("about", e.target.value)}
              rows={4}
              disabled={pending}
            />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="org-form-website" label="Website" error={fieldErrors.website}>
              <Input
                {...fieldA11y("org-form-website", false, fieldErrors.website)}
                type="url"
                value={draft.website}
                onChange={(e) => set("website", e.target.value)}
                placeholder="https://…"
                disabled={pending}
              />
            </Field>

            <Field id="org-form-logo" label="Logo URL" error={fieldErrors.logoUrl}>
              <Input
                {...fieldA11y("org-form-logo", false, fieldErrors.logoUrl)}
                type="url"
                value={draft.logoUrl}
                onChange={(e) => set("logoUrl", e.target.value)}
                placeholder="https://…"
                disabled={pending}
              />
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="org-form-support-email"
              label="Support email"
              error={fieldErrors.supportEmail}
            >
              <Input
                {...fieldA11y("org-form-support-email", false, fieldErrors.supportEmail)}
                type="email"
                value={draft.supportEmail}
                onChange={(e) => set("supportEmail", e.target.value)}
                disabled={pending}
              />
            </Field>

            <Field
              id="org-form-support-phone"
              label="Support phone"
              hint="E.164 format, e.g. +919876543210"
              error={fieldErrors.supportPhone}
            >
              <Input
                {...fieldA11y("org-form-support-phone", true, fieldErrors.supportPhone)}
                type="tel"
                value={draft.supportPhone}
                onChange={(e) => set("supportPhone", e.target.value)}
                disabled={pending}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Fees and payouts</CardTitle>
          <CardDescription>
            Who absorbs the platform fee, and where settlements are sent.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <Field
            id="org-form-fee-bearer"
            label="Platform fee is paid by"
            error={fieldErrors.feeBearer}
          >
            <SelectInput
              {...fieldA11y("org-form-fee-bearer", false, fieldErrors.feeBearer)}
              value={draft.feeBearer}
              onChange={(e) => set("feeBearer", e.target.value as FeeBearer)}
              disabled={pending}
            >
              <option value="BUYER">The buyer — added on top of the ticket price</option>
              <option value="ORGANIZER">Us — deducted from the payout</option>
            </SelectInput>
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="org-form-fee-bps"
              label="Percentage fee (basis points)"
              hint="300 = 3%. Applies per order."
              error={fieldErrors.platformFeeBps}
            >
              <Input
                {...fieldA11y("org-form-fee-bps", false, fieldErrors.platformFeeBps)}
                type="number"
                inputMode="numeric"
                min={0}
                max={2500}
                step={1}
                value={draft.platformFeeBps}
                onChange={(e) => set("platformFeeBps", e.target.value)}
                disabled={pending}
              />
            </Field>

            <Field
              id="org-form-fee-flat"
              label="Flat fee per paid ticket (₹)"
              hint="Charged only on tickets with a price above ₹0."
              error={fieldErrors.platformFeeFlatRupees}
            >
              <Input
                {...fieldA11y("org-form-fee-flat", false, fieldErrors.platformFeeFlatRupees)}
                type="number"
                inputMode="decimal"
                min={0}
                max={100}
                step="0.01"
                value={draft.platformFeeFlatRupees}
                onChange={(e) => set("platformFeeFlatRupees", e.target.value)}
                disabled={pending}
              />
            </Field>
          </div>

          {/*
            The consequence, stated where the change is made rather than in a doc nobody opens.
            A fee edit that silently repriced past orders would be the expensive kind of
            surprise, so the guarantee that it does not is worth a line of UI.
          */}
          <p className="text-xs text-[var(--ink-muted)]">
            Fee changes apply to new orders only. Orders already placed keep the rate they were
            priced at.
          </p>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field
              id="org-form-payout-name"
              label="Account name"
              error={fieldErrors.payoutAccountName}
            >
              <Input
                {...fieldA11y("org-form-payout-name", false, fieldErrors.payoutAccountName)}
                value={draft.payoutAccountName}
                onChange={(e) => set("payoutAccountName", e.target.value)}
                disabled={pending}
              />
            </Field>

            <Field
              id="org-form-payout-last4"
              label="Account last 4"
              error={fieldErrors.payoutAccountLast4}
            >
              <Input
                {...fieldA11y("org-form-payout-last4", false, fieldErrors.payoutAccountLast4)}
                inputMode="numeric"
                maxLength={4}
                value={draft.payoutAccountLast4}
                onChange={(e) => set("payoutAccountLast4", e.target.value)}
                disabled={pending}
              />
            </Field>

            <Field id="org-form-payout-ifsc" label="IFSC" error={fieldErrors.payoutIfsc}>
              <Input
                {...fieldA11y("org-form-payout-ifsc", false, fieldErrors.payoutIfsc)}
                value={draft.payoutIfsc}
                onChange={(e) => set("payoutIfsc", e.target.value.toUpperCase())}
                placeholder="HDFC0001234"
                disabled={pending}
              />
            </Field>
          </div>

          <Field
            id="org-form-payout-vpa"
            label="UPI id (VPA)"
            hint="Either this or the bank details above is enough to be paid."
            error={fieldErrors.payoutVpa}
          >
            <Input
              {...fieldA11y("org-form-payout-vpa", true, fieldErrors.payoutVpa)}
              value={draft.payoutVpa}
              // Lowercased as you type, matching what the server stores. Doing it only on
              // submit would show one string in the field and save a different one.
              onChange={(e) => set("payoutVpa", e.target.value.toLowerCase())}
              placeholder="name@okhdfcbank"
              inputMode="email"
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
            />
          </Field>

          {/*
            Said where the value is entered, because this is the one field on the page whose
            typo costs money rather than a re-save: the format check cannot tell your VPA from
            a stranger's, and a completed UPI transfer cannot be recalled.
          */}
          <p className="text-xs text-[var(--ink-muted)]">
            We only check the shape of a UPI id, not who owns it. Confirm the payee name your
            UPI app shows before sending — a completed transfer cannot be reversed.
          </p>
        </CardContent>
      </Card>

      <SubmitButton pending={pending}>Save organization</SubmitButton>
    </form>
  );
}
