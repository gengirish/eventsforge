"use client";

import { useMemo, useState } from "react";
import { parseMapsLocation } from "@/lib/maps";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import type { EventCategory, PaymentMode } from "@prisma/client";
import { api } from "@/components/api-client";
import { isoToZonedInput, zonedInputToIso } from "@/components/format";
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
import { CATEGORIES, CITIES, DEFAULT_TIMEZONE } from "@/lib/constants";
import { eventCreateSchema, eventUpdateSchema } from "@/lib/validations";
import type { ResolveMapLinkDto } from "@/app/api/events/resolve-map-link/route";

/**
 * Create and edit an event. One component for both, because the field set is identical and two
 * copies would drift.
 *
 * Times: the two `datetime-local` inputs hold **wall clock in the event's own timezone**, not
 * the organizer's. `zonedInputToIso` converts to the UTC instant the API stores, and changing
 * the timezone select keeps the wall clock and moves the instant — which is what someone
 * moving a 9am Bengaluru event to Dubai means by it.
 *
 * Categories and cities come from `src/lib/constants.ts`; nothing here is inlined.
 *
 * **`paymentMode` is not yet in `eventCreateSchema` / `eventUpdateSchema`** (`src/lib/
 * validations.ts` — `ef-api`'s this wave), so it is merged into the request body after the
 * existing schema validates everything else, the same technique `OrgForm` uses for
 * `collectionVpa`. `ef-api` needs `POST /api/events` and `PATCH /api/events/[id]` to accept this
 * field verbatim, matching `Event.paymentMode`.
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
  paymentMode: PaymentMode;
};

function draftFrom(event: EventWithPaymentMode | undefined, orgDefaultPaymentMode: PaymentMode): Draft {
  const timezone = event?.timezone ?? DEFAULT_TIMEZONE;
  return {
    title: event?.title ?? "",
    summary: event?.summary ?? "",
    description: event?.description ?? "",
    bannerUrl: event?.bannerUrl ?? "",
    category: event?.category ?? "OTHER",
    city: event?.city ?? "",
    venueName: event?.venueName ?? "",
    venueAddress: event?.venueAddress ?? "",
    mapPin:
      event?.latitude != null && event?.longitude != null
        ? `${event.latitude}, ${event.longitude}`
        : "",
    timezone,
    startsAt: event ? isoToZonedInput(event.startsAt, timezone) : "",
    endsAt: event ? isoToZonedInput(event.endsAt, timezone) : "",
    paymentMode: event?.paymentMode ?? orgDefaultPaymentMode,
  };
}

type FieldErrors = Partial<Record<keyof Draft, string>>;

export function EventForm({
  event,
  orgDefaultPaymentMode = "UPI_VPA",
  orgHasCollectionVpa = false,
}: {
  event?: EventWithPaymentMode;
  /** Seeds the toggle for a *new* event — `Organization.defaultPaymentMode`. Irrelevant once
   * editing an existing one, which already has its own `paymentMode`. */
  orgDefaultPaymentMode?: PaymentMode;
  /** Whether `Organization.collectionVpa` is set. Publishing a UPI_VPA event with none configured
   * is refused server-side; this only warns *before* that refusal, at the point the organizer is
   * choosing the rail rather than after they hit "Publish" on the next screen. */
  orgHasCollectionVpa?: boolean;
}) {
  const router = useRouter();
  const isEdit = Boolean(event);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(event, orgDefaultPaymentMode));
  const [pending, setPending] = useState(false);
  /** True while `POST /api/events/resolve-map-link` is in flight for the "Resolve this link"
   * button below — a short link carries no coordinates until the server expands it. */
  const [resolvingPin, setResolvingPin] = useState(false);
  /**
   * True while banner bytes are in flight — gates Save so the form cannot persist the previous
   * URL a moment before the upload overwrites `draft` with the new one. See `ImageUploadField`.
   */
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  // Straight from the runtime's own tz database, which is exactly what `timezoneSchema`
  // validates against — so anything offered here is something the API will accept.
  /**
   * The pasted pin, parsed on every keystroke.
   *
   * `null` when the field is empty, which is the ordinary case and not an error — the address
   * text still works, it is just less precise.
   */
  const pin = useMemo(
    () => (draft.mapPin.trim() ? parseMapsLocation(draft.mapPin) : null),
    [draft.mapPin]
  );

  /**
   * What to say about it. A short link gets its own sentence on purpose: the fix an organizer
   * needs there ("open it, then copy the address bar") has nothing in common with "that is not a
   * map link", and one generic error would send them round the same loop twice.
   */
  const pinFeedback = useMemo((): { tone: "ok" | "warn"; message: string } | null => {
    if (!pin) return null;
    if (pin.ok) {
      return {
        tone: "ok",
        message: `Pin read: ${pin.latitude}, ${pin.longitude} — attendees get directions to this exact point.`,
      };
    }
    if (pin.reason === "SHORTLINK") {
      return {
        tone: "warn",
        message:
          "That is a short link, and it does not carry the location. Open it once, then copy the full address from the browser bar.",
      };
    }
    return {
      tone: "warn",
      message: "No coordinates in that. Paste a Google Maps link, or type latitude, longitude.",
    };
  }, [pin]);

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

  /**
   * "Resolve this link" — expands a `maps.app.goo.gl` short link server-side (SSRF surface, so
   * it is a route, not something done in this component) and writes the resulting coordinates
   * into `mapPin` as `lat, lng`. That is a deliberate, one-time overwrite the organizer asked
   * for by pressing the button — distinct from the `Draft.mapPin` comment's promise that the
   * field never rewrites itself *under* them on its own.
   */
  async function resolveShortLink() {
    if (resolvingPin || pending) return;
    const url = draft.mapPin.trim();
    if (!url) return;

    setResolvingPin(true);
    const res = await api.post<ResolveMapLinkDto>("/api/events/resolve-map-link", { url });
    setResolvingPin(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      toast.error(res.error);
      return;
    }

    if (res.data.status === "OK") {
      set("mapPin", `${res.data.latitude}, ${res.data.longitude}`);
      toast.success("Pin resolved");
    } else {
      toast.error(
        "That link expanded, but did not carry coordinates. Paste the full address instead, or type latitude, longitude."
      );
    }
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
      latitude: pin?.ok ? pin.latitude : null,
      longitude: pin?.ok ? pin.longitude : null,
      timezone: draft.timezone,
      startsAt: startsAt!,
      endsAt: endsAt!,
      isOnline: false,
    };

    // The route handler's own schema. Whatever this rejects, the API would have rejected.
    const parsed = (isEdit ? eventUpdateSchema : eventCreateSchema).safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "") as keyof Draft;
      if (issue && path in draft) setFieldErrors({ [path]: issue.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    // `paymentMode` is not in `eventCreateSchema` / `eventUpdateSchema` yet — merged in after
    // validation, same technique as `OrgForm`'s `collectionVpa` (see file header).
    const body = { ...parsed.data, paymentMode: draft.paymentMode };

    setPending(true);
    const res = isEdit
      ? await api.patch<EventWithPaymentMode>(`/api/events/${event!.id}`, body)
      : await api.post<EventWithPaymentMode>("/api/events", body);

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

    if (isEdit) {
      setPending(false);
      toast.success("Event saved");
      router.refresh();
    } else {
      toast.success("Draft created — add ticket types next");
      router.push(`/dashboard/events/${res.data.id}`);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{isEdit ? "Event details" : "New event"}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={onSubmit}
          noValidate
          aria-label={isEdit ? "Event details" : "New event"}
          className="space-y-5"
        >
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
          {pinFeedback ? (
            <div className="flex flex-wrap items-center gap-2">
              <p
                className={
                  pinFeedback.tone === "ok"
                    ? "text-sm text-[var(--positive)]"
                    : "text-sm text-[var(--warning)]"
                }
                role="status"
              >
                {pinFeedback.message}
              </p>
              {pin && !pin.ok && pin.reason === "SHORTLINK" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void resolveShortLink()}
                  disabled={resolvingPin || pending}
                  aria-busy={resolvingPin}
                >
                  {resolvingPin ? (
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
            </Field>
          </div>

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
              <option value="GATEWAY">Razorpay gateway — instant confirmation, a platform fee applies</option>
            </SelectInput>
            {draft.paymentMode === "UPI_VPA" && !orgHasCollectionVpa ? (
              <p
                role="alert"
                className="mt-1.5 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-3 py-2 text-xs text-[var(--warning)]"
              >
                Your organization has no collection UPI id set — add one in Settings before
                publishing, or this event cannot be published on the direct-UPI rail.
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

          <SubmitButton pending={pending || uploading}>
            {isEdit ? "Save changes" : "Create draft event"}
          </SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}
