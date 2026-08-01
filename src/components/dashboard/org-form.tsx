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
 * `slug`, `platformFeeBps` and `platformFeeFlatPaise` are not here and are not editable:
 * the handle is the public /o/[orgSlug] URL that has already been shared, and the fee rates are
 * a platform setting, not a self-serve one. Rendering them as disabled inputs would imply they
 * are one support ticket away from changing; they are read-only facts, so they are shown as
 * text on the billing page instead.
 */

type Draft = {
  name: string;
  about: string;
  logoUrl: string;
  website: string;
  supportEmail: string;
  supportPhone: string;
  feeBearer: FeeBearer;
  payoutAccountName: string;
  payoutAccountLast4: string;
  payoutIfsc: string;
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
    payoutAccountName: org.finance?.payoutAccountName ?? "",
    payoutAccountLast4: org.finance?.payoutAccountLast4 ?? "",
    payoutIfsc: org.finance?.payoutIfsc ?? "",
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
      payoutAccountName: draft.payoutAccountName.trim(),
      payoutAccountLast4: draft.payoutAccountLast4.trim(),
      payoutIfsc: draft.payoutIfsc.trim(),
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
        </CardContent>
      </Card>

      <SubmitButton pending={pending}>Save organization</SubmitButton>
    </form>
  );
}
