"use client";

import { useUnsavedChangesGuard } from "@/components/dashboard/unsaved-changes";
import { DateEcho } from "@/components/dashboard/date-echo";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import type { EventCategory, PaymentMode } from "@prisma/client";
import { api } from "@/components/api-client";
import { isoToZonedInput, zonedInputToIso } from "@/components/format";
import { useMapPin } from "@/components/dashboard/use-map-pin";
import {
  Field,
  FormError,
  SelectInput,
  SubmitButton,
  fieldA11y,
} from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ImageUploadField } from "@/components/dashboard/image-upload-field";
import type { EventWithPaymentMode } from "@/components/dashboard/data";
import { CATEGORIES, CITIES, DEFAULT_TIMEZONE, RAZORPAY_CONNECT_LABELS } from "@/lib/constants";
import { HelpLink } from "@/components/help/help-link";
import { eventUpdateSchema } from "@/lib/validations";

/**
 * Edit an event. **Creating one is `event-composer.tsx`**, at `/dashboard/events/new`.
 *
 * This used to be one component for both, and the split is not a regression: the composer is a
 * deliberately smaller field set plus a first ticket type, and this form stays the surface that
 * carries *everything* an event has. So the two are not two copies of one form that could
 * drift — they answer different questions, and the pieces they genuinely share (the map pin
 * logic, the banner uploader, the Zod schemas) are imported rather than duplicated.
 *
 * Worth knowing before moving anything: `POST /api/org/event-banner` still belongs under
 * `/api/org` rather than `/api/events/[id]`, and the composer makes that *more* true, not less
 * — the banner is chosen before an event row exists.
 *
 * Times: the two `datetime-local` inputs hold **wall clock in the event's own timezone**, not
 * the organizer's. `zonedInputToIso` converts to the UTC instant the API stores, and changing
 * the timezone select keeps the wall clock and moves the instant — which is what someone
 * moving a 9am Bengaluru event to Dubai means by it.
 *
 * Categories and cities come from `src/lib/constants.ts`; nothing here is inlined.
 */

type Draft = {
  title: string;
  summary: string;
  description: string;
  bannerUrl: string;
  category: EventCategory;
  city: string;
  venueName: string;
  venueAddress: string;
  /** What the organizer pasted. Kept as typed so the field does not rewrite itself under them. */
  mapPin: string;
  timezone: string;
  startsAt: string;
  endsAt: string;
  registrationClosesAt: string;
  transfersEnabled: boolean;
  attendeeGroupUrl: string;
  paymentMode: PaymentMode;
};

function draftFrom(event: EventWithPaymentMode): Draft {
  const timezone = event.timezone || DEFAULT_TIMEZONE;
  return {
    title: event.title,
    summary: event.summary ?? "",
    description: event.description ?? "",
    bannerUrl: event.bannerUrl ?? "",
    category: event.category,
    city: event.city ?? "",
    venueName: event.venueName ?? "",
    venueAddress: event.venueAddress ?? "",
    mapPin:
      event.latitude != null && event.longitude != null
        ? `${event.latitude}, ${event.longitude}`
        : "",
    timezone,
    startsAt: isoToZonedInput(event.startsAt, timezone),
    endsAt: isoToZonedInput(event.endsAt, timezone),
    registrationClosesAt: event.registrationClosesAt
      ? isoToZonedInput(event.registrationClosesAt, timezone)
      : "",
    transfersEnabled: event.transfersEnabled,
    attendeeGroupUrl: event.attendeeGroupUrl ?? "",
    paymentMode: event.paymentMode,
  };
}

type FieldErrors = Partial<Record<keyof Draft, string>>;

export function EventForm({
  event,
  orgHasCollectionVpa = false,
  razorpayConnect = { configured: false, connected: false },
}: {
  event: EventWithPaymentMode;
  /** Whether `Organization.collectionVpa` is set. Publishing a UPI_VPA event with none configured
   * is refused server-side; this only warns *before* that refusal, at the point the organizer is
   * choosing the rail rather than after they hit "Publish" at the top of the page. */
  orgHasCollectionVpa?: boolean;
  /** `OrgDto.razorpayConnect`'s every-admin fields. Publishing a `RAZORPAY_CONNECT` event with no
   * live connection is a 409 `GATEWAY_NOT_CONNECTED`; this warns at the point of choosing. */
  razorpayConnect?: { configured: boolean; connected: boolean };
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(event));
  const [pending, setPending] = useState(false);
  // The last saved (or opened) state; a successful save moves it, so the guard goes quiet.
  const [baseline, setBaseline] = useState(() => JSON.stringify(draftFrom(event)));
  useUnsavedChangesGuard(!pending && JSON.stringify(draft) !== baseline);
  /**
   * True while banner bytes are in flight — gates Save so the form cannot persist the previous
   * URL a moment before the upload overwrites `draft` with the new one. See `ImageUploadField`.
   */
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  /** The pasted pin, parsed on every keystroke, plus the one server round trip a short link
   *  needs. Shared with `event-composer.tsx` — see `use-map-pin.ts` for why it is not inline. */
  const mapPin = useMapPin({
    value: draft.mapPin,
    onChange: (next) => set("mapPin", next),
    disabled: pending,
  });

  // Straight from the runtime's own tz database, which is exactly what `timezoneSchema`
  // validates against — so anything offered here is something the API will accept.
  const zones = useMemo(() => {
    try {
      return Intl.supportedValuesOf("timeZone");
    } catch {
      return [DEFAULT_TIMEZONE];
    }
  }, []);

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});

    const next: FieldErrors = {};
    if (!draft.startsAt) next.startsAt = "Pick a start date and time";
    if (!draft.endsAt) next.endsAt = "Pick an end date and time";
    const startsAt = draft.startsAt ? zonedInputToIso(draft.startsAt, draft.timezone) : null;
    const endsAt = draft.endsAt ? zonedInputToIso(draft.endsAt, draft.timezone) : null;
    if (draft.startsAt && !startsAt) next.startsAt = "That date could not be read";
    if (draft.endsAt && !endsAt) next.endsAt = "That date could not be read";
    if (Object.keys(next).length > 0) {
      setFieldErrors(next);
      return;
    }

    const payload = {
      title: draft.title.trim(),
      summary: draft.summary.trim(),
      description: draft.description.trim(),
      bannerUrl: draft.bannerUrl.trim(),
      category: draft.category,
      city: draft.city,
      venueName: draft.venueName.trim(),
      venueAddress: draft.venueAddress.trim(),
      // Null when the field is empty, so clearing the pin genuinely clears it rather than
      // leaving whichever coordinates were saved last.
      ...mapPin.coords,
      timezone: draft.timezone,
      startsAt: startsAt!,
      endsAt: endsAt!,
      isOnline: false,
      // Empty means no deadline. `null` rather than `undefined`, so clearing the box actually
      // clears the column instead of leaving whatever was there.
      registrationClosesAt: draft.registrationClosesAt
        ? zonedInputToIso(draft.registrationClosesAt, draft.timezone)
        : null,
      transfersEnabled: draft.transfersEnabled,
      // Empty clears it — the route maps "" to null, same as every optional text field here.
      attendeeGroupUrl: draft.attendeeGroupUrl.trim(),
      paymentMode: draft.paymentMode,
    };

    // The route handler's own schema. Whatever this rejects, the API would have rejected.
    const parsed = eventUpdateSchema.safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "") as keyof Draft;
      if (issue && path in draft) setFieldErrors({ [path]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    setPending(true);
    const res = await api.patch<EventWithPaymentMode>(`/api/events/${event.id}`, parsed.data);

    if (!res.ok) {
      setPending(false);
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      // 409 "That event URL is already taken" and 403 "You do not have access to this action"
      // both arrive here with a sentence worth reading; neither is a generic failure.
      setError(res.error);
      return;
    }

    setPending(false);
    setBaseline(JSON.stringify(draft));
    toast.success("Event saved");
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Event details</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate aria-label="Event details" className="space-y-5">
          <FormError message={error} />

          <Field id="event-title" label="Title" required error={fieldErrors.title}>
            <Input
              {...fieldA11y("event-title", false, fieldErrors.title)}
              value={draft.title}
              onChange={(e) => set("title", e.target.value)}
              placeholder="Bengaluru Half Marathon 2026"
              disabled={pending}
            />
          </Field>

          <Field
            id="event-summary"
            label="Summary"
            hint="One line, shown in listings and search results."
            error={fieldErrors.summary}
          >
            <Input
              {...fieldA11y("event-summary", true, fieldErrors.summary)}
              value={draft.summary}
              onChange={(e) => set("summary", e.target.value)}
              maxLength={300}
              disabled={pending}
            />
          </Field>

          <Field id="event-description" label="Description" error={fieldErrors.description}>
            <Textarea
              {...fieldA11y("event-description", false, fieldErrors.description)}
              value={draft.description}
              onChange={(e) => set("description", e.target.value)}
              rows={6}
              disabled={pending}
            />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="event-category" label="Category" required error={fieldErrors.category}>
              <SelectInput
                {...fieldA11y("event-category", false, fieldErrors.category)}
                value={draft.category}
                onChange={(e) => set("category", e.target.value as EventCategory)}
                disabled={pending}
              >
                {CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </SelectInput>
            </Field>

            <Field id="event-city" label="City" error={fieldErrors.city}>
              <SelectInput
                {...fieldA11y("event-city", false, fieldErrors.city)}
                value={draft.city}
                onChange={(e) => set("city", e.target.value)}
                disabled={pending}
              >
                <option value="">Not set</option>
                {CITIES.map((c) => (
                  <option key={c.slug} value={c.slug}>
                    {c.label}, {c.state}
                  </option>
                ))}
              </SelectInput>
            </Field>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="event-venue" label="Venue" error={fieldErrors.venueName}>
              <Input
                {...fieldA11y("event-venue", false, fieldErrors.venueName)}
                value={draft.venueName}
                onChange={(e) => set("venueName", e.target.value)}
                placeholder="Kanteerava Stadium"
                disabled={pending}
              />
            </Field>

            <Field
              id="event-venue-address"
              label="Venue address"
              error={fieldErrors.venueAddress}
            >
              <Input
                {...fieldA11y("event-venue-address", false, fieldErrors.venueAddress)}
                value={draft.venueAddress}
                onChange={(e) => set("venueAddress", e.target.value)}
                disabled={pending}
              />
            </Field>
          </div>

          {/*
            A dropped pin, which beats a typed venue name.
            
            `venueQuery()` already prefers coordinates over the address text — a name is a search
            string, and Google resolves "Artillery Centre" to whatever it decides that means,
            which need not be the gate attendees should walk to. Until now the preference was
            unreachable: the API and the schema took latitude/longitude and no form offered them.
            
            Parsed as you type, offline. Geocoding an address would be a billed call and a network
            dependency on submit; reading numbers already present in a pasted URL is neither.
          */}
          <Field
            id="event-map-pin"
            label="Google Maps pin"
            hint="Paste a Google Maps link, or type 17.385, 78.486. Optional — the address is used when this is empty."
            error={fieldErrors.mapPin}
          >
            <Input
              {...fieldA11y("event-map-pin", false, fieldErrors.mapPin)}
              value={draft.mapPin}
              onChange={(e) => set("mapPin", e.target.value)}
              placeholder="https://www.google.com/maps/place/..."
              disabled={pending}
            />
          </Field>
          {mapPin.feedback ? (
            <div className="flex flex-wrap items-center gap-2">
              <p
                className={
                  mapPin.feedback.tone === "ok"
                    ? "text-sm text-[var(--positive)]"
                    : "text-sm text-[var(--warning)]"
                }
                role="status"
              >
                {mapPin.feedback.message}
              </p>
              {mapPin.canResolve ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void mapPin.resolve()}
                  disabled={mapPin.resolving || pending}
                  aria-busy={mapPin.resolving}
                >
                  {mapPin.resolving ? (
                    <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                  ) : null}
                  Resolve this link
                </Button>
              ) : null}
            </div>
          ) : null}

          <Field
            id="event-timezone"
            label="Timezone"
            required
            hint="The venue's own timezone. Times below are entered and displayed in it."
            error={fieldErrors.timezone}
          >
            <Input
              {...fieldA11y("event-timezone", true, fieldErrors.timezone)}
              list="event-timezone-options"
              value={draft.timezone}
              onChange={(e) => set("timezone", e.target.value)}
              disabled={pending}
            />
            <datalist id="event-timezone-options">
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="event-starts-at"
              label="Starts"
              required
              hint={`Local time in ${draft.timezone}`}
              error={fieldErrors.startsAt}
            >
              <Input
                {...fieldA11y("event-starts-at", true, fieldErrors.startsAt)}
                type="datetime-local"
                value={draft.startsAt}
                onChange={(e) => set("startsAt", e.target.value)}
                disabled={pending}
              />
              <DateEcho value={draft.startsAt} />
            </Field>

            <Field
              id="event-ends-at"
              label="Ends"
              required
              hint={`Local time in ${draft.timezone}`}
              error={fieldErrors.endsAt}
            >
              <Input
                {...fieldA11y("event-ends-at", true, fieldErrors.endsAt)}
                type="datetime-local"
                value={draft.endsAt}
                onChange={(e) => set("endsAt", e.target.value)}
                disabled={pending}
              />
              <DateEcho value={draft.endsAt} />
            </Field>
          </div>

          <Field
            id="event-registration-closes-at"
            label="Registration closes"
            hint={`Optional. Local time in ${draft.timezone}. Leave blank to sell until the event ends.`}
            error={fieldErrors.registrationClosesAt}
          >
            <Input
              {...fieldA11y("event-registration-closes-at", true, fieldErrors.registrationClosesAt)}
              type="datetime-local"
              value={draft.registrationClosesAt}
              onChange={(e) => set("registrationClosesAt", e.target.value)}
              disabled={pending}
            />
            <DateEcho value={draft.registrationClosesAt} />
          </Field>

          {/*
            One switch for the whole event, rather than a per-ticket-type one. A policy that
            applies to some tiers and not others is a policy an organizer has to explain at the
            gate, and `Ticket` carries no tier-level transfer rule to enforce it with anyway.
          */}
          <label className="flex items-start gap-3 rounded-[var(--radius-base)] border border-[var(--line)] p-3">
            <input
              type="checkbox"
              className="mt-1 size-4 accent-[var(--violet-glow)]"
              checked={draft.transfersEnabled}
              onChange={(e) => set("transfersEnabled", e.target.checked)}
              disabled={pending}
            />
            <span className="text-sm">
              <span className="font-medium">Allow ticket transfers</span>
              <span className="block text-[var(--ink-muted)]">
                Holders can pass their ticket to somebody else, once each. Turning this off stops
                new transfers; one already sent and waiting to be claimed still goes through,
                because the recipient has already been told it is coming.
              </span>
            </span>
          </label>

          {/*
            Ticket holders only — see `Event.attendeeGroupUrl`. The hint says where it appears
            *and* where it does not, because the organizer's real worry is the second half: a
            group invite on the public page lets anybody join without paying.
          */}
          <Field
            id="event-attendee-group-url"
            label="Attendee group link"
            hint="Optional. A WhatsApp (or Telegram) group invite. Shown only to confirmed ticket holders — in their ticket email and on their ticket page — never on the public event page."
            error={fieldErrors.attendeeGroupUrl}
          >
            <Input
              {...fieldA11y("event-attendee-group-url", true, fieldErrors.attendeeGroupUrl)}
              type="url"
              inputMode="url"
              value={draft.attendeeGroupUrl}
              onChange={(e) => set("attendeeGroupUrl", e.target.value)}
              placeholder="https://chat.whatsapp.com/…"
              autoComplete="off"
              spellCheck={false}
              disabled={pending}
            />
          </Field>

          <Field
            id="event-payment-mode"
            label="How buyers pay"
            helpTo="organizers/choosing-how-buyers-pay"
            error={fieldErrors.paymentMode}
          >
            <SelectInput
              {...fieldA11y("event-payment-mode", true, fieldErrors.paymentMode)}
              value={draft.paymentMode}
              onChange={(e) => set("paymentMode", e.target.value as PaymentMode)}
              disabled={pending}
            >
              <option value="UPI_VPA">Direct UPI — money goes straight to you, you confirm each payment by hand</option>
              {event.paymentMode === "GATEWAY" ? (
                <option value="GATEWAY" disabled>
                  Razorpay gateway (retired — choose another rail)
                </option>
              ) : null}
              <option
                value="RAZORPAY_CONNECT"
                disabled={!razorpayConnect.configured && draft.paymentMode !== "RAZORPAY_CONNECT"}
              >
                {razorpayConnect.configured || draft.paymentMode === "RAZORPAY_CONNECT"
                  ? RAZORPAY_CONNECT_LABELS.long
                  : RAZORPAY_CONNECT_LABELS.unavailable}
              </option>
            </SelectInput>
            {draft.paymentMode === "GATEWAY" ? (
              <p
                role="alert"
                className="mt-1.5 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-3 py-2 text-xs text-[var(--warning)]"
              >
                The Razorpay gateway is retired. This event keeps selling on it for now, but
                should be switched to Direct UPI (add a UPI ID in Settings first) or Your Razorpay
                account. Once you switch, you cannot switch back.
              </p>
            ) : null}
            {draft.paymentMode === "UPI_VPA" && !orgHasCollectionVpa ? (
              <p
                role="alert"
                className="mt-1.5 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-3 py-2 text-xs text-[var(--warning)]"
              >
                Your organization has no collection UPI id set — add one in Settings before
                publishing, or this event cannot be published on the direct-UPI rail.
              </p>
            ) : null}
            {draft.paymentMode === "RAZORPAY_CONNECT" && !razorpayConnect.connected ? (
              <p
                role="alert"
                className="mt-1.5 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-3 py-2 text-xs text-[var(--warning)]"
              >
                {RAZORPAY_CONNECT_LABELS.notConnected}{" "}
                <HelpLink to="organizers/connect-razorpay" label="How connecting works" />
              </p>
            ) : null}
          </Field>

          <ImageUploadField
            id="event-banner"
            label="Banner image"
            hint="A wide image, 1200×630 or larger. Upload a PNG, JPEG or WebP — or paste a URL."
            value={draft.bannerUrl}
            onChange={(url) => set("bannerUrl", url)}
            endpoint="/api/org/event-banner"
            error={fieldErrors.bannerUrl}
            disabled={pending}
            onUploadingChange={setUploading}
            previewShape="wide"
          />

          <SubmitButton pending={pending || uploading}>Save changes</SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}
