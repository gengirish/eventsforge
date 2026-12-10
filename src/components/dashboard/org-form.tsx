"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertTriangle } from "lucide-react";
import type { PaymentMode } from "@prisma/client";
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
import { ImageUploadField } from "@/components/dashboard/image-upload-field";
import type { OrgWithCollection } from "@/components/dashboard/data";
import type { OrganiserWhatsAppStatus } from "@/lib/whatsapp-dashboard";
import type { WhatsAppSwitchView } from "@/lib/whatsapp-switch-rules";
import { formatDateTime12 } from "@/components/format";
import {
  SAME_VPA_CODE,
  SAME_VPA_MESSAGE,
  optionalPhoneSchema,
  orgUpdateSchema,
  sameVpa,
} from "@/lib/validations";
import { Checkbox } from "@/components/ui/checkbox";
import { isValidVpa } from "@/lib/upi";
import { GATEWAY_LABELS, RAZORPAY_CONNECT_LABELS } from "@/lib/constants";
import {
  gatewayFeeBearerText,
  gatewayFeeRateText,
  gatewayFeeSourceText,
} from "@/components/dashboard/gateway-fee-text";

/**
 * Organization profile and payout settings. `PUT /api/org`, OWNER only.
 *
 * `slug` is still not here: it is edited in its own card, `OrgSlugCard` -> `PUT /api/org/slug`
 * (QA D10), which records the old slug so every shared link keeps redirecting. A slug change must
 * never ride along with this form's whole-field-set save.
 *
 * The fee rate is **shown, never edited, here.** It applies only to IntelliForge Razorpay
 * (GATEWAY) events and is set by the platform operator, at platform or organization level
 * (`POST /api/admin/fees`, src/lib/platform-fees.ts); `PUT /api/org` refuses the fields. An
 * organizer setting their own take rate would be a self-granted discount.
 *
 * **Collection is not payout, and the two sections below are deliberately separate cards.**
 * `payoutVpa` (in "Fees and payouts") is where WE send the organizer their settlement — read by
 * one human at invoice time, masked below OWNER. `collectionVpa` (in "Direct UPI collection") is
 * where a BUYER sends money — printed on the public checkout page and encoded into the UPI
 * intent link every anonymous visitor's phone opens. Writing one into the other sends a buyer's
 * money to the wrong place or publishes a settlement address that was never meant to be public;
 * CLAUDE.md is explicit that the two must never be conflated, which is why they do not even share
 * a `Field` row here despite both holding a UPI id in the same shape.
 *
 * `collectionVpa` / `collectionVpaName` / `defaultPaymentMode` / `brandColor` all now live in
 * `OrgDto` and `orgUpdateSchema` (`src/app/api/_dto.ts`, `src/lib/validations.ts` — `ef-api`'s).
 * `brandColor` is validated through `orgUpdateSchema` itself, the same as every other field in
 * this form. `collectionVpa` still gets its own `isValidVpa` check below and is merged into the
 * request body by hand rather than routed through `orgUpdateSchema.safeParse()` — that predates
 * `ef-api` widening the schema to include it and is safe to leave as is (the two checks agree on
 * the identical regex), but a future edit collapsing it into the schema call is not wrong either.
 */

/**
 * Contrast math for the brand-colour preview below, mirroring `src/components/brand.ts`'s WCAG
 * relative-luminance calculation exactly — but a separate, self-contained copy rather than an
 * import. `brand.ts` only exports `brandStyle()` / `brandForeground()` (a colour, not a ratio),
 * and it belongs to a different agent's ownership this wave; duplicating a dozen lines of pure
 * arithmetic here is cheaper than widening that file's exports for one advisory warning. If the
 * two ever need to be a single source of truth, `brand.ts` is where a shared `contrastRatio()`
 * export should land — not here.
 */
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function relativeLuminance(r: number, g: number, b: number): number {
  const channel = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function luminanceOf(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return relativeLuminance(r, g, b);
}

/** WCAG contrast ratio between two hex colours, 1 (identical) to 21 (black on white). */
function contrastRatio(hexA: string, hexB: string): number {
  const a = luminanceOf(hexA);
  const b = luminanceOf(hexB);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

/** The two overlay colours the product actually renders text in on top of an accent fill — a
 *  badge or avatar initial in pure white, or in the product's own canvas-dark ink (`#0a0b1e`,
 *  matching `brandForeground()`'s dark branch in `brand.ts` rather than pure black, so this
 *  warning is honest about what an attendee would actually see). */
const LIGHT_OVERLAY = "#ffffff";
const DARK_OVERLAY = "#0a0b1e";

/** WCAG 2.x's floor for large text / non-text UI contrast (§1.4.11) — the right bar for an
 *  *accent* colour that CLAUDE.md and `brand.ts` are both explicit never carries body text,
 *  rather than the 4.5:1 floor for small body copy this colour will never be used as. */
const MIN_ACCENT_CONTRAST = 3;

type Draft = {
  name: string;
  about: string;
  logoUrl: string;
  website: string;
  supportEmail: string;
  supportPhone: string;
  notificationPhone: string;
  whatsappEnabled: boolean;
  payoutAccountName: string;
  payoutAccountLast4: string;
  payoutIfsc: string;
  payoutVpa: string;
  collectionVpa: string;
  collectionVpaName: string;
  defaultPaymentMode: PaymentMode;
  brandColor: string;
};

type FieldErrors = Partial<Record<keyof Draft, string>>;

export function OrgForm({
  org,
  organiserWhatsApp,
}: {
  org: OrgWithCollection;
  /** Read server-side for the Settings page; absent elsewhere, which hides the paused notice. */
  organiserWhatsApp?: OrganiserWhatsAppStatus;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(() => ({
    name: org.name,
    about: org.about ?? "",
    logoUrl: org.logoUrl ?? "",
    website: org.website ?? "",
    supportEmail: org.supportEmail ?? "",
    supportPhone: org.supportPhone ?? "",
    notificationPhone: org.notifications?.notificationPhone ?? "",
    whatsappEnabled: org.notifications?.whatsapp?.orgEnabled ?? false,
    payoutAccountName: org.finance?.payoutAccountName ?? "",
    payoutAccountLast4: org.finance?.payoutAccountLast4 ?? "",
    payoutIfsc: org.finance?.payoutIfsc ?? "",
    payoutVpa: org.finance?.payoutVpa ?? "",
    collectionVpa: org.collectionVpa ?? "",
    collectionVpaName: org.collectionVpaName ?? "",
    defaultPaymentMode: org.defaultPaymentMode,
    brandColor: org.brandColor ?? "",
  }));
  const [pending, setPending] = useState(false);
  /**
   * True while branding bytes are in flight. It gates the submit button, and that is not
   * cosmetic: without it an organizer can pick a logo and hit Save a second later, the form
   * saves the *old* URL, and the upload then writes the new one into `draft` — leaving the
   * field showing a URL that is not in the database, with nothing to indicate the mismatch.
   */
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  /**
   * QA D4: "Yes, these are intentionally the same". Asked only while the payout and collection
   * UPI ids are equal, and on every save while they are — the server refuses the save otherwise
   * (`SAME_VPA`). Never pre-ticked, even when the stored values already match: an org that set
   * them equal by accident is exactly who this question is for.
   */
  const [sameVpaAck, setSameVpaAck] = useState(false);
  const [sameVpaError, setSameVpaError] = useState<string | null>(null);
  const vpasEqual = sameVpa(draft.payoutVpa, draft.collectionVpa);

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  /**
   * Show what Save will store. Routed through `optionalPhoneSchema` — the *same* definition
   * `orgUpdateSchema.supportPhone` is built from and the server parses — so this box can never
   * rewrite a number into something the request would then reject.
   *
   * Silent on failure: `onSubmit` already reports a bad number against the field, and shouting at
   * someone who tabbed out of a half-typed number is worse than saying nothing. Blank stays blank
   * — clearing the field is how a support phone is removed.
   */
  function normalizeSupportPhone() {
    const parsed = optionalPhoneSchema.safeParse(draft.supportPhone.trim());
    if (!parsed.success || !parsed.data) return;
    set("supportPhone", parsed.data);
  }

  /** Same as `normalizeSupportPhone()`, for the private WhatsApp alert number. */
  function normalizeNotificationPhone() {
    const parsed = optionalPhoneSchema.safeParse(draft.notificationPhone.trim());
    if (!parsed.success || !parsed.data) return;
    set("notificationPhone", parsed.data);
  }

  // The STOP notice applies to the number that replied STOP. Typing a different number is how an
  // owner moves alerts elsewhere, so the notice stands down as soon as the box no longer holds it.
  const alertsPaused =
    !!organiserWhatsApp?.paused &&
    organiserWhatsApp.phone !== null &&
    draft.notificationPhone.trim() === organiserWhatsApp.phone;

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});
    setSameVpaError(null);

    const parsed = orgUpdateSchema.safeParse({
      name: draft.name.trim(),
      about: draft.about.trim(),
      logoUrl: draft.logoUrl.trim(),
      website: draft.website.trim(),
      supportEmail: draft.supportEmail.trim(),
      supportPhone: draft.supportPhone.trim(),
      // Only an OWNER is shown the field; anyone else leaves the column untouched (undefined).
      ...(org.notifications
        ? {
            notificationPhone: draft.notificationPhone.trim(),
            // Sent only when the server told us the stored value, so a stale page can never
            // switch WhatsApp off by defaulting the box to unticked.
            ...(org.notifications.whatsapp ? { whatsappEnabled: draft.whatsappEnabled } : {}),
          }
        : {}),
      payoutAccountName: draft.payoutAccountName.trim(),
      payoutAccountLast4: draft.payoutAccountLast4.trim(),
      payoutIfsc: draft.payoutIfsc.trim(),
      payoutVpa: draft.payoutVpa.trim(),
      // Validated by `orgUpdateSchema` itself against the identical `^#[0-9a-fA-F]{6}$` the DB
      // CHECK enforces, so a value accepted here can never fail at the database.
      brandColor: draft.brandColor.trim(),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "") as keyof Draft;
      if (issue && path in draft) setFieldErrors({ [path]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    // Validated here rather than through the `orgUpdateSchema.safeParse()` call above (see the
    // file header) with the same shape check `src/lib/upi.ts` runs server-side, then merged into
    // the request body by hand.
    const collectionVpa = draft.collectionVpa.trim().toLowerCase();
    if (collectionVpa && !isValidVpa(collectionVpa)) {
      setFieldErrors({ collectionVpa: "Use a UPI id like name@bank" });
      return;
    }
    // The server enforces the same rule (`SAME_VPA`); asking here keeps the save one click.
    if (vpasEqual && !sameVpaAck) {
      setSameVpaError(SAME_VPA_MESSAGE);
      return;
    }

    // The box shows what was sent, whether or not the field was ever blurred — `supportPhone` is
    // normalised by the schema above, and a form that posts one number while displaying another
    // is a support ticket waiting to happen.
    if (typeof parsed.data.supportPhone === "string") {
      set("supportPhone", parsed.data.supportPhone);
    }
    if (typeof parsed.data.notificationPhone === "string") {
      set("notificationPhone", parsed.data.notificationPhone);
    }

    setPending(true);
    const res = await api.put<unknown>("/api/org", {
      ...parsed.data,
      collectionVpa,
      collectionVpaName: draft.collectionVpaName.trim(),
      defaultPaymentMode: draft.defaultPaymentMode,
      // Sent only while the two are equal, so a stale tick never confirms a later, different pair.
      ...(vpasEqual && sameVpaAck ? { acknowledgeSameVpa: true } : {}),
    });
    setPending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/settings");
        return;
      }
      if (res.code === SAME_VPA_CODE) {
        setSameVpaError(res.error);
        return;
      }
      setError(res.error);
      return;
    }

    // The confirmation covered this save only: the next save asks again (QA D4 owner rule).
    setSameVpaAck(false);
    toast.success("Organization updated");
    router.refresh();
  }

  const normalizedBrandColor = draft.brandColor.trim().toLowerCase();
  const brandColorValid = HEX_COLOR_RE.test(normalizedBrandColor);
  // The contrast a badge fill in this colour would actually have, against whichever of the two
  // real overlay colours the product would pick — the same choice `brandForeground()` makes.
  // Warned here, at the point of choosing, rather than left for an attendee squinting at a
  // page to discover — this field's whole reason for existing per the task brief.
  const brandContrast = brandColorValid
    ? Math.max(
        contrastRatio(normalizedBrandColor, LIGHT_OVERLAY),
        contrastRatio(normalizedBrandColor, DARK_OVERLAY)
      )
    : null;
  const brandContrastLow = brandContrast !== null && brandContrast < MIN_ACCENT_CONTRAST;
  const brandOverlayText =
    brandColorValid &&
    contrastRatio(normalizedBrandColor, LIGHT_OVERLAY) >= contrastRatio(normalizedBrandColor, DARK_OVERLAY)
      ? LIGHT_OVERLAY
      : DARK_OVERLAY;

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

            <ImageUploadField
              id="org-form-logo"
              label="Logo"
              hint="Upload a PNG, JPEG or WebP — or paste a URL if you host it yourself."
              helpTo="organizers/branding-and-organization-settings"
              value={draft.logoUrl}
              onChange={(url) => set("logoUrl", url)}
              endpoint="/api/org/logo"
              error={fieldErrors.logoUrl}
              disabled={pending}
              onUploadingChange={setUploading}
              previewShape="square"
            />
          </div>

          <Field
            id="org-form-brand-color"
            label="Brand colour"
            hint="An accent colour for your public pages — badges, borders, highlights. Never used for body text. #rrggbb, e.g. #f59e0b."
            error={fieldErrors.brandColor}
          >
            <div className="flex flex-wrap items-center gap-3">
              <Input
                {...fieldA11y("org-form-brand-color", true, fieldErrors.brandColor)}
                value={draft.brandColor}
                onChange={(e) => set("brandColor", e.target.value)}
                placeholder="#f59e0b"
                maxLength={7}
                spellCheck={false}
                autoComplete="off"
                disabled={pending}
                className="max-w-[10rem] font-mono"
              />
              {/* A literal preview of organizer-supplied data, not a design token — the same
                  posture `brand.ts`'s `brandStyle()` takes for setting this colour on a real
                  page, so this is not the "no inline style for anything themeable" rule CLAUDE.md
                  sets for the app's own tokens. Guarded on `brandColorValid` so an in-progress,
                  not-yet-valid keystroke never paints a swatch from a string that is not a colour. */}
              <span
                aria-hidden="true"
                title="Preview"
                className="size-9 shrink-0 rounded-[var(--radius-base)] border border-[var(--line)]"
                style={{ backgroundColor: brandColorValid ? normalizedBrandColor : "transparent" }}
              />
              {brandColorValid ? (
                <span
                  aria-hidden="true"
                  title="Text on this colour, as the product would actually render it"
                  className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-base)] text-xs font-semibold"
                  style={{ backgroundColor: normalizedBrandColor, color: brandOverlayText }}
                >
                  Aa
                </span>
              ) : null}
            </div>
            {brandContrastLow ? (
              <p
                role="alert"
                className="mt-1.5 flex items-start gap-1.5 text-xs text-[var(--warning)]"
              >
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                This colour is hard to read against both light and dark text (contrast{" "}
                {brandContrast?.toFixed(1)}:1, WCAG wants at least {MIN_ACCENT_CONTRAST}:1) —
                attendees may struggle to read anything it highlights. Consider a stronger colour.
              </p>
            ) : null}
          </Field>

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

            {/*
              Ten digits is what an organizer knows their own number as, so that is what the hint
              asks for. `orgUpdateSchema` normalises it into E.164 on Save and the blur handler
              writes the result back into the box — the number is printed on a public event page,
              so an organizer must be able to see what will actually be shown.
            */}
            <Field
              id="org-form-support-phone"
              label="Support phone"
              hint="10 digits is fine — e.g. 9876543210. Stored as +919876543210."
              error={fieldErrors.supportPhone}
            >
              <Input
                {...fieldA11y("org-form-support-phone", true, fieldErrors.supportPhone)}
                type="tel"
                inputMode="numeric"
                maxLength={24}
                placeholder="9876543210"
                value={draft.supportPhone}
                onChange={(e) => set("supportPhone", e.target.value)}
                onBlur={() => normalizeSupportPhone()}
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
            The platform fee on IntelliForge Razorpay events, and where their payouts are sent.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {org.finance?.gatewayFee ? (
            <p className="text-sm">
              IntelliForge Razorpay events:{" "}
              <span className="numeric font-medium">{gatewayFeeRateText(org.finance.gatewayFee)}</span>,{" "}
              {gatewayFeeBearerText(org.finance.feeBearer)}. This is{" "}
              {gatewayFeeSourceText(org.finance.gatewayFee.source)}, set by IntelliForge.
            </p>
          ) : null}
          <p className="text-sm text-[var(--ink-muted)]">
            Direct UPI and Your Razorpay account events carry no platform fee. A rate change applies
            to new orders only; orders already placed keep the fee they were charged.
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
            helpTo="organizers/getting-paid-through-razorpay"
            error={fieldErrors.payoutVpa}
          >
            <Input
              {...fieldA11y("org-form-payout-vpa", true, fieldErrors.payoutVpa)}
              value={draft.payoutVpa}
              // Lowercased as you type, matching what the server stores. Doing it only on
              // submit would show one string in the field and save a different one.
              onChange={(e) => {
                set("payoutVpa", e.target.value.toLowerCase());
                // A tick confirmed the pair as it was; any edit makes it a different pair.
                setSameVpaAck(false);
              }}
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

      {/*
        A SEPARATE card, deliberately never merged with "Fees and payouts" above even though
        both hold a UPI id in the same shape. That one is where WE pay YOU — masked below OWNER,
        read by one human at invoice time. This one is where a BUYER pays YOU directly: printed
        on the public checkout page and encoded into the UPI link every anonymous visitor's phone
        opens. Writing a settlement address in here would publish it to the internet; writing
        this one into the payout field above would misdirect every future settlement.
      */}
      <Card>
        <CardHeader>
          <CardTitle>Direct UPI collection</CardTitle>
          <CardDescription>
            Where <strong>buyers</strong> send money on events using the direct-UPI rail. This is
            shown publicly on checkout and encoded into the QR every buyer scans — it is not the
            payout account above, and the two must never hold the same value by accident.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="org-form-collection-vpa"
              label="Collection UPI id (VPA)"
              hint="Shown to every buyer at checkout. Required before any event can sell on the direct-UPI rail."
              helpTo="organizers/getting-paid-to-your-upi-id"
              error={fieldErrors.collectionVpa}
            >
              <Input
                {...fieldA11y("org-form-collection-vpa", true, fieldErrors.collectionVpa)}
                value={draft.collectionVpa}
                onChange={(e) => {
                  set("collectionVpa", e.target.value.toLowerCase());
                  setSameVpaAck(false);
                  if (fieldErrors.collectionVpa) setFieldErrors((f) => ({ ...f, collectionVpa: undefined }));
                }}
                placeholder="events@okhdfcbank"
                inputMode="email"
                autoComplete="off"
                spellCheck={false}
                disabled={pending}
              />
            </Field>

            <Field
              id="org-form-collection-vpa-name"
              label="UPI account holder name"
              hint="Shown to buyers under your organization's name as the name their UPI app may show. Their app displays whatever their bank has on file."
              error={fieldErrors.collectionVpaName}
            >
              <Input
                {...fieldA11y("org-form-collection-vpa-name", true, fieldErrors.collectionVpaName)}
                value={draft.collectionVpaName}
                onChange={(e) => set("collectionVpaName", e.target.value)}
                placeholder="Your Organization Name"
                maxLength={120}
                disabled={pending}
              />
            </Field>
          </div>

          {vpasEqual ? (
            <div
              role="group"
              aria-labelledby="org-form-same-vpa-title"
              className="space-y-3 rounded-[var(--radius-lg)] border border-[var(--warning)] p-3"
            >
              <p id="org-form-same-vpa-title" className="flex items-start gap-2 text-sm">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                <span>
                  This is the same UPI id as your payout account under Fees and payouts. That is
                  fine if you use one UPI id for everything — but it will be shown to every buyer
                  at checkout.
                </span>
              </p>
              <div className="flex items-center gap-3">
                <Checkbox
                  id="org-form-same-vpa-ack"
                  checked={sameVpaAck}
                  onCheckedChange={(v) => {
                    setSameVpaAck(v === true);
                    if (v === true) setSameVpaError(null);
                  }}
                  aria-invalid={sameVpaError ? true : undefined}
                  aria-describedby={sameVpaError ? "org-form-same-vpa-error" : undefined}
                  disabled={pending}
                />
                <label htmlFor="org-form-same-vpa-ack" className="text-sm">
                  Yes, these are intentionally the same
                </label>
              </div>
              {sameVpaError ? (
                <p id="org-form-same-vpa-error" role="alert" className="text-sm text-[var(--critical)]">
                  {sameVpaError}
                </p>
              ) : null}
            </div>
          ) : null}

          <Field
            id="org-form-default-payment-mode"
            label="Default payment rail for new events"
            hint="Only seeds new events — changing this never moves an event that already exists."
            helpTo="organizers/choosing-how-buyers-pay"
            error={fieldErrors.defaultPaymentMode}
          >
            <SelectInput
              {...fieldA11y("org-form-default-payment-mode", true, fieldErrors.defaultPaymentMode)}
              value={draft.defaultPaymentMode}
              onChange={(e) => set("defaultPaymentMode", e.target.value as PaymentMode)}
              disabled={pending}
            >
              <option value="UPI_VPA">Direct UPI — you confirm each payment by hand</option>
              <option value="GATEWAY">{GATEWAY_LABELS.long}</option>
              <option
                value="RAZORPAY_CONNECT"
                disabled={
                  !org.razorpayConnect.configured && draft.defaultPaymentMode !== "RAZORPAY_CONNECT"
                }
              >
                {org.razorpayConnect.configured || draft.defaultPaymentMode === "RAZORPAY_CONNECT"
                  ? RAZORPAY_CONNECT_LABELS.long
                  : RAZORPAY_CONNECT_LABELS.unavailable}
              </option>
            </SelectInput>
          </Field>

          <p className="text-xs text-[var(--ink-muted)]">
            An event on the direct-UPI rail with no collection UPI id set here cannot be
            published — there would be nowhere for a buyer&rsquo;s payment to go.
          </p>
        </CardContent>
      </Card>

      {org.notifications ? (
        <Card>
          <CardHeader>
            <CardTitle>WhatsApp</CardTitle>
            <CardDescription>
              Tickets, event reminders and changes on WhatsApp for buyers who ask for them at
              checkout, and an alert to you for every new booking.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {org.notifications.whatsapp ? (
              <WhatsAppSwitchRow
                view={org.notifications.whatsapp}
                checked={draft.whatsappEnabled}
                onChange={(v) => set("whatsappEnabled", v)}
                disabled={pending}
              />
            ) : null}

            <Field
              id="org-form-notification-phone"
              label="Your WhatsApp number"
              hint="Private — never shown to buyers, unlike the support phone above. An Indian mobile, e.g. +91 98765 43210. Leave blank for no new-booking alerts. Reply STOP to any alert to pause them."
              error={fieldErrors.notificationPhone}
            >
              <Input
                {...fieldA11y("org-form-notification-phone", false, fieldErrors.notificationPhone)}
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                value={draft.notificationPhone}
                onChange={(e) => {
                  set("notificationPhone", e.target.value);
                  if (fieldErrors.notificationPhone) setFieldErrors((f) => ({ ...f, notificationPhone: undefined }));
                }}
                onBlur={normalizeNotificationPhone}
                placeholder="+91 98765 43210"
                disabled={pending}
              />
            </Field>

            {alertsPaused ? (
              <div
                role="status"
                className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-4 py-3 text-sm"
              >
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                <p>
                  <strong>Paused.</strong> This number replied STOP
                  {organiserWhatsApp?.pausedAt
                    ? ` on ${formatDateTime12(organiserWhatsApp.pausedAt, "Asia/Kolkata")}`
                    : ""}
                  , so new-booking alerts are not being sent to it. To get alerts on another
                  number, enter it above and save.
                </p>
              </div>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <SubmitButton pending={pending || uploading}>Save organization</SubmitButton>
    </form>
  );
}

/**
 * The owner's own WhatsApp switch, and — when something above it is closed — why ticking it is not
 * enough on its own. The notice reads the *saved* state (`view`), so it describes what is true now,
 * not what the unsaved box would make true.
 */
function WhatsAppSwitchRow({
  view,
  checked,
  onChange,
  disabled,
}: {
  view: WhatsAppSwitchView;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled: boolean;
}) {
  const platformOff = !view.deploymentEnabled || !view.platformEnabled;
  const notice = platformOff
    ? "WhatsApp is paused across EventsForge at the moment, so nothing is sent even with this switched on. Your choice is kept for when it resumes."
    : view.orgBlocked
      ? "IntelliForge has turned WhatsApp off for your organization, so nothing is sent even with this switched on. Contact support to have it reviewed."
      : null;
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
        <Checkbox
          id="org-form-whatsapp-enabled"
          checked={checked}
          onCheckedChange={(v) => onChange(v === true)}
          aria-describedby="org-form-whatsapp-enabled-hint"
          disabled={disabled}
          className="mt-0.5"
        />
        <div>
          <label htmlFor="org-form-whatsapp-enabled" className="text-sm font-medium">
            Send WhatsApp messages for this organization
          </label>
          <p id="org-form-whatsapp-enabled-hint" className="text-xs text-[var(--ink-muted)]">
            Off by default. Buyers still choose for themselves at checkout; nobody gets a WhatsApp
            they did not ask for. Email is sent either way.
          </p>
        </div>
      </div>
      {notice ? (
        <div
          role="status"
          className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-4 py-3 text-sm"
        >
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
          <p>{notice}</p>
        </div>
      ) : null}
    </div>
  );
}
