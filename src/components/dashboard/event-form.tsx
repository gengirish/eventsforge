"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import type { EventCategory } from "@prisma/client";
import { api } from "@/components/api-client";
import { isoToZonedInput, zonedInputToIso } from "@/components/format";
import {
  Field,
  FormError,
  SelectInput,
  SubmitButton,
  fieldA11y,
} from "@/components/dashboard/form-parts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { EventDto } from "@/app/api/_dto";
import { CATEGORIES, CITIES, DEFAULT_TIMEZONE } from "@/lib/constants";
import { eventCreateSchema, eventUpdateSchema } from "@/lib/validations";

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
  timezone: string;
  startsAt: string;
  endsAt: string;
};

function draftFrom(event: EventDto | undefined): Draft {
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
    timezone,
    startsAt: event ? isoToZonedInput(event.startsAt, timezone) : "",
    endsAt: event ? isoToZonedInput(event.endsAt, timezone) : "",
  };
}

type FieldErrors = Partial<Record<keyof Draft, string>>;

export function EventForm({ event }: { event?: EventDto }) {
  const router = useRouter();
  const isEdit = Boolean(event);
  const [draft, setDraft] = useState<Draft>(() => draftFrom(event));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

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

    setPending(true);
    const res = isEdit
      ? await api.patch<EventDto>(`/api/events/${event!.id}`, parsed.data)
      : await api.post<EventDto>("/api/events", parsed.data);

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
            id="event-banner"
            label="Banner image URL"
            hint="A wide image, 1200×630 or larger."
            error={fieldErrors.bannerUrl}
          >
            <Input
              {...fieldA11y("event-banner", true, fieldErrors.bannerUrl)}
              type="url"
              value={draft.bannerUrl}
              onChange={(e) => set("bannerUrl", e.target.value)}
              placeholder="https://…"
              disabled={pending}
            />
          </Field>

          <SubmitButton pending={pending}>
            {isEdit ? "Save changes" : "Create draft event"}
          </SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}
