"use client";

import { useUnsavedChangesGuard } from "@/components/dashboard/unsaved-changes";
import { DateEcho } from "@/components/dashboard/date-echo";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { stashSetupDetail } from "@/components/dashboard/setup-notice";
import type { SetupKind } from "@/components/dashboard/setup-kind";
import { CreditCard, FileText, Loader2, MapPin, Tag, Ticket, Users } from "lucide-react";
import type { EventCategory, PaymentMode } from "@prisma/client";
import { api } from "@/components/api-client";
import { isoToZonedInput, rupeesToPaise, zoneLabel, zonedInputToIso } from "@/components/format";
import { FormError, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import {
  BareSelect,
  ComposerPanel,
  ComposerSectionLabel,
  DisclosureRow,
  OptionRow,
  RowField,
  bareInput,
  bareInputRight,
} from "@/components/dashboard/composer-parts";
import { ImageUploadField } from "@/components/dashboard/image-upload-field";
import { useMapPin } from "@/components/dashboard/use-map-pin";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { categoryClass } from "@/lib/categories";
import { cn } from "@/lib/utils";
import {
  CATEGORIES,
  CITIES,
  DEFAULT_TIMEZONE,
  GATEWAY_LABELS,
  RAZORPAY_CONNECT_LABELS,
  UNLIMITED_CAPACITY,
} from "@/lib/constants";
import { eventCreateSchemaAt, slugify, tierCreateSchema } from "@/lib/validations";
import {
  joinDateTime,
  validateComposerDraft,
  type ComposerCheckedKey,
} from "@/components/dashboard/composer-validation";
import type { EventDto, TierDto } from "@/app/api/_dto";

/**
 * `/dashboard/events/new` — create an event and its first ticket type in one screen.
 *
 * **Create only. `EventForm` is still the edit surface** and still carries the full field set;
 * this is deliberately a subset plus a tier. Anything not offered here — summary, city, state,
 * pincode, sales windows, hidden tiers, a second tier — is a click away on the event page the
 * moment this submits.
 *
 * ## Why this exists
 *
 * Creating an event used to take three screens: fill a fourteen-field form, get redirected,
 * meet a red panel saying the event cannot be published because it has nothing to sell, find
 * `TierEditor`, add a tier, then publish. The dead end in the middle is the real cost — it asks
 * a first-time organizer to already know that "an event" and "a thing somebody can buy" are two
 * different rows. So the Event options block below carries a price and a capacity, and one
 * submit produces an event that is immediately sellable.
 *
 * ## Three calls behind one button
 *
 *   1. `POST /api/events`                → the DRAFT
 *   2. `POST /api/events/{id}/tiers`     → its first ticket type
 *   3. `PATCH /api/events/{id}`          → `{ status: "PUBLISHED" }`, only if asked
 *
 * There is no server route that does all three in a transaction, and adding one would put a
 * multi-write path next to the money path for a screen that runs once per event. What matters
 * instead is that the failure semantics are honest, and they are asymmetric:
 *
 *   - **Call 1 fails** → nothing was created. Stay here, show the message verbatim (a 409 "That
 *     event URL is already taken" is a sentence worth reading), release `pending`.
 *   - **Call 2 or 3 fails** → the event *exists*. Do not stay: a second submit would hit the
 *     slug 409 and read as "it didn't work" when it half did. Navigate to the event page with
 *     the reason toasted — `TierEditor` and `PublishToggle` are both already on it, so the
 *     organizer lands exactly where the fix is. `pending` is never released on that path; the
 *     navigation ends it.
 *
 * ## Two departures from the design this mimics
 *
 *   - **No "Require approval" toggle.** Nothing in the schema backs approval, and DESIGN.md
 *     §7.6 is explicit that a control which does not work yet does not ship. Its row went to
 *     "How buyers pay", which is a real and consequential choice.
 *   - **Public/Private became Draft/Publish now**, because that is the status transition this
 *     product actually has.
 */

/** The tier a one-shot create makes. Named, because `TicketType.name` is required and appears
 *  on the public page — "Ticket" would read as a placeholder nobody got round to changing. */
const DEFAULT_TIER_NAME = "General admission";

type Draft = {
  title: string;
  summary: string;
  description: string;
  bannerUrl: string;
  category: EventCategory;
  city: string;
  venueName: string;
  venueAddress: string;
  /** What the organizer pasted. Kept as typed — see `useMapPin`. */
  mapPin: string;
  timezone: string;
  /** Wall clock in the event's own timezone, split the way the screen shows it. */
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  paymentMode: PaymentMode;
  /** Rupees. **Empty means free** — that is what makes the row read "Free" at rest. */
  priceRupees: string;
  /** Whole tickets. **Empty means unlimited**, i.e. `UNLIMITED_CAPACITY`. */
  capacity: string;
  publish: boolean;
};

type FieldErrors = Partial<Record<keyof Draft, string>>;

/**
 * Which `Draft` key a Zod issue belongs to. The payload keys and the draft keys deliberately
 * differ where the UI and the API disagree about units (`pricePaise` / `priceRupees`) or about
 * shape (one `startsAt` instant / a date box and a time box), so the mapping is explicit rather
 * than a cast.
 */
const EVENT_FIELD: Record<string, keyof Draft> = {
  title: "title",
  summary: "summary",
  description: "description",
  bannerUrl: "bannerUrl",
  category: "category",
  city: "city",
  venueName: "venueName",
  venueAddress: "venueAddress",
  latitude: "mapPin",
  longitude: "mapPin",
  timezone: "timezone",
  startsAt: "startDate",
  endsAt: "endDate",
  paymentMode: "paymentMode",
};

const TIER_FIELD: Record<string, keyof Draft> = {
  pricePaise: "priceRupees",
  quantityTotal: "capacity",
};

/** Which disclosure a field lives behind, so an error cannot land inside a collapsed row. */
const BEHIND_LOCATION = new Set<keyof Draft>(["venueName", "venueAddress", "mapPin", "city"]);
const BEHIND_DETAILS = new Set<keyof Draft>(["summary", "description"]);

/**
 * Split an instant into the date box and the time box, in the event's zone.
 *
 * **The instants come from the server as props, and that is not incidental.** Reading a clock
 * anywhere in this component — in a `useState` initializer or in an effect — is a hydration
 * mismatch waiting to happen: a lazy initializer in a `"use client"` component still runs
 * during the server render, and the effect that avoids it is a `setState` in an effect, which
 * is a cascading render the React compiler rule rejects outright. Deriving both boxes from a
 * prop is deterministic on both sides and needs neither.
 */
function splitInstant(iso: string, timezone: string): { date: string; time: string } {
  const [date, time] = isoToZonedInput(iso, timezone).split("T");
  return { date, time };
}

/**
 * Where a half-finished create lands. A toast alone is not enough: it times out in a few
 * seconds, and what the organizer is left with is an event page showing "No ticket types yet"
 * and no hint that they just tried to make one. Which step failed rides in `?setup=` as an
 * enum and the event page renders server-owned copy for it. The raw API error goes to
 * `sessionStorage` instead of the URL, because a URL is forgeable by anyone who knows the id.
 */
function setupFailureHref(eventId: string, kind: SetupKind, reason: string): string {
  stashSetupDetail(eventId, kind, reason);
  return `/dashboard/events/${eventId}?setup=${kind}`;
}

export function EventComposer({
  orgName,
  orgDefaultPaymentMode = "UPI_VPA",
  orgHasCollectionVpa = false,
  razorpayConnect = { configured: false, connected: false },
  plan = { maxSeatsPerEvent: null, liveEventsFull: false, razorpayConnect: true },
  defaultStartsAt,
  defaultEndsAt,
}: {
  /** Shown as a static chip, mirroring the calendar selector this screen mimics. Not a control:
   *  an admin belongs to exactly one organization, so a picker would offer one option. */
  orgName: string;
  orgDefaultPaymentMode?: PaymentMode;
  /** Whether `Organization.collectionVpa` is set. A `UPI_VPA` event with none configured cannot
   *  be published — a cross-table invariant enforced in `PATCH /api/events/[id]`. Rather than
   *  let the third call earn that 409, the publish option disables itself and says why. */
  orgHasCollectionVpa?: boolean;
  /** `OrgDto.razorpayConnect`'s two fields every admin may see. A `RAZORPAY_CONNECT` event with
   *  no live connection cannot be published (`GATEWAY_NOT_CONNECTED`, 409) — the same shape of
   *  cross-table rule as `collectionVpa`, and pre-empted the same way. `configured: false` means
   *  the platform has no OAuth app at all, so the choice is offered disabled with its reason. */
  razorpayConnect?: { configured: boolean; connected: boolean };
  /** The org's plan limits that this screen can run into (src/lib/plan-limits.ts), pre-empted
   *  for the same reason as the two above: the server refuses with `PLAN_LIMIT` (409) either
   *  way, and a refusal on call 2 or 3 strands a half-created event. `liveEventsFull` is computed
   *  on the server, because counting live events needs the clock and the database. Omitted means
   *  unlimited. */
  plan?: {
    maxSeatsPerEvent: number | null;
    liveEventsFull: boolean;
    /** Only for the sentence that explains `liveEventsFull`; an override can make it more than 1. */
    maxLiveEvents?: number | null;
    razorpayConnect: boolean;
  };
  /** The prefilled window, as ISO instants computed on the server — see `splitInstant`. Two
   *  empty date boxes are a worse first impression than a sensible guess, and the guess costs
   *  nothing to overwrite. */
  defaultStartsAt: string;
  defaultEndsAt: string;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>(() => {
    const start = splitInstant(defaultStartsAt, DEFAULT_TIMEZONE);
    const end = splitInstant(defaultEndsAt, DEFAULT_TIMEZONE);
    return {
      title: "",
      summary: "",
      description: "",
      bannerUrl: "",
      category: "OTHER",
      city: "",
      venueName: "",
      venueAddress: "",
      mapPin: "",
      timezone: DEFAULT_TIMEZONE,
      startDate: start.date,
      startTime: start.time,
      endDate: end.date,
      endTime: end.time,
      paymentMode:
        orgDefaultPaymentMode === "RAZORPAY_CONNECT" && !plan.razorpayConnect
          ? "UPI_VPA"
          : orgDefaultPaymentMode,
      priceRupees: "",
      capacity: "",
      publish: false,
    };
  });
  const [pending, setPending] = useState(false);
  // Dirty = the draft differs from what the screen opened with. `pending` mutes it for the whole
  // submit, and programmatic `router.push` is never intercepted, so landing on the new event is
  // not prompted.
  const [baseline] = useState(() => JSON.stringify(draft));
  useUnsavedChangesGuard(!pending && JSON.stringify(draft) !== baseline);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [locationOpen, setLocationOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [tzOpen, setTzOpen] = useState(false);
  const [coverBroken, setCoverBroken] = useState(false);

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
  }

  /**
   * Re-run the field checks and update only the named rows. `always` rows are set or cleared
   * unconditionally (blur); `ifErrored` rows are only touched when they already show an error
   * (change), so typing never flashes an error on a field the organizer has not left yet but a
   * shown error clears the moment it is fixed. The clock is read here, in a handler.
   */
  function recheck(
    next: Draft,
    always: ComposerCheckedKey[],
    ifErrored: ComposerCheckedKey[] = []
  ) {
    const all = validateComposerDraft(next, {
      seatCap: plan.maxSeatsPerEvent,
      now: new Date(),
    });
    setFieldErrors((prev) => {
      const out = { ...prev };
      for (const k of [...always, ...ifErrored]) {
        if (!always.includes(k) && !prev[k]) continue;
        if (all[k]) out[k] = all[k];
        else delete out[k];
      }
      return out;
    });
  }

  /** `set` plus a re-check of rows that already show an error. */
  function change<K extends keyof Draft>(key: K, value: Draft[K], rows: ComposerCheckedKey[]) {
    set(key, value);
    recheck({ ...draft, [key]: value }, [], rows);
  }

  const mapPin = useMapPin({
    value: draft.mapPin,
    onChange: (next) => set("mapPin", next),
    disabled: pending,
  });

  const zones = useMemo(() => {
    try {
      return Intl.supportedValuesOf("timeZone");
    } catch {
      return [DEFAULT_TIMEZONE];
    }
  }, []);

  /** The slug the server will derive, shown live. A preview only — `POST /api/events` decides,
   *  and can still answer 409 if another event already holds it. */
  const slugPreview = useMemo(() => slugify(draft.title), [draft.title]);

  /** Publishing a UPI event with no collection VPA is refused server-side. Pre-empt it. */
  const upiBlocked = draft.paymentMode === "UPI_VPA" && !orgHasCollectionVpa;
  /** Likewise a connected-rail event with no live Razorpay connection. */
  const connectBlocked = draft.paymentMode === "RAZORPAY_CONNECT" && !razorpayConnect.connected;
  /** And publishing past the plan's live-event cap. */
  const planBlocked = plan.liveEventsFull;
  const publishBlocked = upiBlocked || connectBlocked || planBlocked;
  const publish = draft.publish && !publishBlocked;

  /**
   * `min` for the date boxes: today's calendar date in the event's zone. Derived from
   * `defaultStartsAt` (the server's next half hour) minus that half hour, so it is the server's
   * "today" without any clock read during render.
   */
  const minDate = useMemo(() => {
    const t = Date.parse(defaultStartsAt);
    if (Number.isNaN(t)) return undefined;
    return splitInstant(new Date(t - 30 * 60_000).toISOString(), draft.timezone).date;
  }, [defaultStartsAt, draft.timezone]);

  /**
   * The zone's own short name, for the panel beside the dates. Needs an *instant* because a zone
   * abbreviation is a function of the date — Europe/London is BST in July and GMT in January,
   * and a panel that says the wrong one beside a start time is worse than one that says nothing.
   *
   * Falls back to `defaultStartsAt` rather than to a fresh `Date`, for the reason `splitInstant`
   * gives: no clock read may happen during this component's render, on either side.
   */
  const zoneShort = useMemo(() => {
    const local = joinDateTime(draft.startDate, draft.startTime);
    const iso = (local ? zonedInputToIso(local, draft.timezone) : null) ?? defaultStartsAt;
    return zoneLabel(iso, draft.timezone);
  }, [draft.startDate, draft.startTime, draft.timezone, defaultStartsAt]);

  function fail(next: FieldErrors) {
    setFieldErrors(next);
    // An error inside a collapsed row is an error nobody can see. Open what it belongs to.
    const keys = Object.keys(next) as (keyof Draft)[];
    if (keys.some((k) => BEHIND_LOCATION.has(k))) setLocationOpen(true);
    if (keys.some((k) => BEHIND_DETAILS.has(k))) setDetailsOpen(true);
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setFieldErrors({});

    // The same checks the blur handlers run — see `validateComposerDraft`.
    const now = new Date();
    const seatCap = plan.maxSeatsPerEvent;
    const next = validateComposerDraft(draft, { seatCap, now });
    if (Object.keys(next).length > 0) {
      fail(next);
      return;
    }

    const startsAt = zonedInputToIso(joinDateTime(draft.startDate, draft.startTime), draft.timezone);
    const endsAt = zonedInputToIso(joinDateTime(draft.endDate, draft.endTime), draft.timezone);

    // Empty price is free. `rupeesToPaise` is the only rupees→paise conversion in the product.
    const priceRaw = draft.priceRupees.trim();
    let pricePaise = 0;
    if (priceRaw !== "") {
      const parsed = rupeesToPaise(priceRaw);
      if (parsed.ok) pricePaise = parsed.paise;
    }

    // Empty capacity is unlimited — or the plan's ceiling on a capped plan. This is the event's
    // first tier, so its capacity IS the event's committed seats.
    const capacityRaw = draft.capacity.trim();
    const quantityTotal =
      capacityRaw !== "" ? Number(capacityRaw) : (seatCap ?? UNLIMITED_CAPACITY);

    // The route handlers' own schemas. Whatever these reject, the API would have rejected.
    const parsedEvent = eventCreateSchemaAt(now).safeParse({
      title: draft.title.trim(),
      summary: draft.summary.trim(),
      description: draft.description.trim(),
      bannerUrl: draft.bannerUrl.trim(),
      category: draft.category,
      city: draft.city,
      venueName: draft.venueName.trim(),
      venueAddress: draft.venueAddress.trim(),
      ...mapPin.coords,
      timezone: draft.timezone,
      startsAt: startsAt!,
      endsAt: endsAt!,
      isOnline: false,
      paymentMode: draft.paymentMode,
    });
    if (!parsedEvent.success) {
      const issue = parsedEvent.error.issues[0];
      const key = EVENT_FIELD[String(issue?.path?.[0] ?? "")];
      if (key) fail({ [key]: issue!.message });
      else setError(issue?.message ?? "Check the highlighted fields");
      return;
    }

    const parsedTier = tierCreateSchema.safeParse({
      name: DEFAULT_TIER_NAME,
      pricePaise,
      quantityTotal,
    });
    if (!parsedTier.success) {
      const issue = parsedTier.error.issues[0];
      const key = TIER_FIELD[String(issue?.path?.[0] ?? "")];
      if (key) fail({ [key]: issue!.message });
      else setError(issue?.message ?? "Check the ticket price and capacity");
      return;
    }

    setPending(true);

    // ── 1. The event. Nothing exists yet, so a failure stays on this screen. ────────────────
    const created = await api.post<EventDto>("/api/events", parsedEvent.data);
    if (!created.ok) {
      setPending(false);
      if (created.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(created.error);
      return;
    }
    const eventId = created.data.id;

    // ── 2. Its first ticket type. From here the event exists, so every failure navigates. ───
    const tier = await api.post<TierDto>(`/api/events/${eventId}/tiers`, parsedTier.data);
    if (!tier.ok) {
      const reason = `The ticket type did not save: ${tier.error}`;
      toast.error(`Event created, but ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`);
      router.push(setupFailureHref(eventId, "tier", tier.error));
      return;
    }

    // ── 3. Publish, if asked. ──────────────────────────────────────────────────────────────
    if (publish) {
      const published = await api.patch<EventDto>(`/api/events/${eventId}`, {
        status: "PUBLISHED",
      });
      if (!published.ok) {
        const reason = `Publishing failed: ${published.error}`;
        toast.error(`Event created, but ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`);
        router.push(setupFailureHref(eventId, "publish", published.error));
        return;
      }
      toast.success("Event published");
    } else {
      toast.success("Draft created, with one ticket type");
    }
    router.push(`/dashboard/events/${eventId}`);
  }

  const busy = pending || uploading;

  return (
    <form
      onSubmit={onSubmit}
      noValidate
      aria-label="New event"
      className="grid gap-6 lg:grid-cols-[minmax(0,19rem)_minmax(0,1fr)] lg:gap-8"
    >
      {/* ── Cover ──────────────────────────────────────────────────────────────────────── */}
      <div className="space-y-3 lg:sticky lg:top-6 lg:self-start">
        <div
          className={cn(
            "relative aspect-[16/7] w-full overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface-sunk)]",
            categoryClass(draft.category)
          )}
        >
          {draft.bannerUrl && !coverBroken ? (
            /* Free text, possibly an organizer's own CDN. `next/image` throws at request time on
               a hostname missing from images.remotePatterns — the same refusal `event-card.tsx`
               and `image-upload-field.tsx` both document. Do not "fix" this to `<Image />`. */
            // eslint-disable-next-line @next/next/no-img-element -- see above
            <img
              src={draft.bannerUrl}
              alt=""
              onError={() => setCoverBroken(true)}
              className="size-full object-cover"
            />
          ) : (
            <div
              aria-hidden="true"
              className="flex size-full items-center justify-center bg-[linear-gradient(135deg,color-mix(in_oklch,var(--cat),transparent_60%),color-mix(in_oklch,var(--cat),transparent_88%)_62%,var(--surface-sunk))] p-4"
            >
              <p className="line-clamp-3 text-center text-lg leading-tight font-bold text-balance text-[var(--ink)]">
                {draft.title.trim() || "Your event"}
              </p>
            </div>
          )}
        </div>
        {/*
          16:7, not the square this mimics, because `EventBanner` enforces 16:7 on `/e/[slug]`
          and a square preview would misrepresent where the crop falls. The placeholder is a
          live preview of the category tint, not a generated asset — nothing is stored until a
          file is uploaded or a URL pasted.
        */}
        <ComposerPanel className="px-3 py-3">
          <ImageUploadField
            id="event-banner"
            label="Banner image"
            hint="Optional. 1200×630 or larger — PNG, JPEG or WebP, or paste a URL."
            value={draft.bannerUrl}
            onChange={(url) => {
              set("bannerUrl", url);
              setCoverBroken(false);
            }}
            endpoint="/api/org/event-banner"
            error={fieldErrors.bannerUrl}
            disabled={pending}
            onUploadingChange={setUploading}
            previewShape="none"
          />
        </ComposerPanel>
      </div>

      {/* ── Composer ───────────────────────────────────────────────────────────────────── */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="inline-flex min-h-9 items-center rounded-[var(--radius-pill)] border border-[var(--line)] bg-[var(--surface)] px-3 text-sm text-[var(--ink-muted)]">
            {orgName}
          </span>
          <div className="flex flex-col items-end gap-1">
            <Label htmlFor="event-visibility" className="sr-only">
              Visibility
            </Label>
            <BareSelect
              {...fieldA11y("event-visibility", publishBlocked)}
              value={publish ? "PUBLISHED" : "DRAFT"}
              onChange={(e) => set("publish", e.target.value === "PUBLISHED")}
              disabled={busy}
              className="min-h-9 rounded-[var(--radius-pill)] border border-[var(--line-strong)] bg-[var(--surface)] pr-7 pl-3 text-sm"
            >
              <option value="DRAFT">Save as draft</option>
              <option value="PUBLISHED" disabled={publishBlocked}>
                Publish now
              </option>
            </BareSelect>
            {publishBlocked ? (
              <p id="event-visibility-hint" className="text-xs text-[var(--warning)]">
                {planBlocked
                  ? plan.maxLiveEvents === 1 || plan.maxLiveEvents == null
                    ? "Your plan allows one published event at a time, and you already have one that has not ended."
                    : `Your plan allows ${plan.maxLiveEvents} published events at a time, and you already have ${plan.maxLiveEvents} that have not ended.`
                  : connectBlocked
                    ? RAZORPAY_CONNECT_LABELS.notConnected
                    : "Add a collection UPI id in Settings to publish on the direct-UPI rail."}
              </p>
            ) : null}
          </div>
        </div>

        <FormError message={error} />

        {/* Title — the one field big enough to be its own heading. */}
        <div className="space-y-1">
          <Label htmlFor="event-title" className="sr-only">
            Title
          </Label>
          <input
            {...fieldA11y("event-title", true, fieldErrors.title)}
            value={draft.title}
            onChange={(e) => change("title", e.target.value, ["title"])}
            onBlur={() => recheck(draft, ["title"])}
            placeholder="Event name"
            maxLength={180}
            disabled={pending}
            className="w-full bg-transparent font-[family-name:var(--font-display)] text-3xl leading-tight font-extrabold tracking-[-0.02em] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus-visible:outline-none disabled:opacity-50 sm:text-4xl"
          />
          <p id="event-title-hint" className="font-mono text-xs break-all text-[var(--ink-faint)]">
            {slugPreview ? `/e/${slugPreview}` : "/e/…"}
          </p>
          {fieldErrors.title ? (
            <p id="event-title-error" className="text-xs font-medium text-[var(--critical)]">
              {fieldErrors.title}
            </p>
          ) : null}
        </div>

        {/* Dates. The timezone sits beside them, because it is the thing that makes them mean
            anything — an organizer who picks it after typing the times has typed the wrong ones. */}
        <ComposerPanel>
          <div className="grid sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="divide-y divide-[var(--line)] sm:border-r sm:border-[var(--line)]">
              <WhenRow
                idPrefix="event-start"
                marker="filled"
                label="Start"
                date={draft.startDate}
                time={draft.startTime}
                minDate={minDate}
                onDate={(v) => change("startDate", v, ["startDate", "endDate"])}
                onTime={(v) => change("startTime", v, ["startDate", "endDate"])}
                onBlur={() => recheck(draft, ["startDate", "endDate"])}
                disabled={pending}
                error={fieldErrors.startDate}
              />
              <WhenRow
                idPrefix="event-end"
                marker="hollow"
                label="End"
                date={draft.endDate}
                time={draft.endTime}
                minDate={draft.startDate || minDate}
                onDate={(v) => change("endDate", v, ["endDate"])}
                onTime={(v) => change("endTime", v, ["endDate"])}
                onBlur={() => recheck(draft, ["endDate"])}
                disabled={pending}
                error={fieldErrors.endDate}
              />
            </div>
            <button
              type="button"
              onClick={() => setTzOpen((v) => !v)}
              aria-expanded={tzOpen}
              aria-controls="event-timezone-panel"
              disabled={pending}
              className="flex min-h-11 flex-col justify-center gap-0.5 px-4 py-3 text-left transition-colors hover:bg-[var(--surface-raised)] focus-visible:ring-3 focus-visible:ring-[var(--ring)] focus-visible:outline-none disabled:opacity-50"
            >
              <span className="numeric text-sm font-medium text-[var(--ink)]">{zoneShort}</span>
              <span className="text-xs text-[var(--ink-muted)]">
                {draft.timezone.split("/").pop()?.replace(/_/g, " ") ?? draft.timezone}
              </span>
            </button>
          </div>
          <div id="event-timezone-panel" hidden={!tzOpen}>
            <RowField
              id="event-timezone"
              label="Timezone"
              hint="The venue's own timezone. The times above are read in it, and every attendee sees it."
              error={fieldErrors.timezone}
              className="px-4 py-3"
            >
              <input
                {...fieldA11y("event-timezone", true, fieldErrors.timezone)}
                list="event-timezone-options"
                value={draft.timezone}
                onChange={(e) => set("timezone", e.target.value)}
                disabled={pending}
                className={bareInput}
              />
              <datalist id="event-timezone-options">
                {zones.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </RowField>
          </div>
        </ComposerPanel>

        {/* Location and details, collapsed until wanted. Neither is required to create. */}
        <ComposerPanel>
          <DisclosureRow
            id="event-location"
            icon={<MapPin className="size-4" />}
            label="Add event location"
            openLabel="Event location"
            open={locationOpen}
            onToggle={() => setLocationOpen((v) => !v)}
          >
            <RowField
              id="event-venue"
              label="Venue"
              error={fieldErrors.venueName}
              className="px-0 py-0"
            >
              <input
                {...fieldA11y("event-venue", false, fieldErrors.venueName)}
                value={draft.venueName}
                onChange={(e) => set("venueName", e.target.value)}
                placeholder="Kanteerava Stadium"
                disabled={pending}
                className={bareInput}
              />
            </RowField>
            <RowField
              id="event-venue-address"
              label="Venue address"
              error={fieldErrors.venueAddress}
              className="px-0 py-0"
            >
              <input
                {...fieldA11y("event-venue-address", false, fieldErrors.venueAddress)}
                value={draft.venueAddress}
                onChange={(e) => set("venueAddress", e.target.value)}
                placeholder="Kasturba Road, Bengaluru"
                disabled={pending}
                className={bareInput}
              />
            </RowField>
            {/*
              A dropped pin beats a typed venue name: `venueQuery()` already prefers coordinates,
              because a name is a search string and Google resolves "Artillery Centre" to
              whatever it decides that means — which need not be the gate attendees walk to.
            */}
            <RowField
              id="event-map-pin"
              label="Google Maps pin"
              hint="Optional. Paste a Maps link, or type 17.385, 78.486."
              error={fieldErrors.mapPin}
              className="px-0 py-0"
            >
              <input
                {...fieldA11y("event-map-pin", true, fieldErrors.mapPin)}
                value={draft.mapPin}
                onChange={(e) => set("mapPin", e.target.value)}
                placeholder="https://www.google.com/maps/place/…"
                disabled={pending}
                className={bareInput}
              />
            </RowField>
            {mapPin.feedback ? (
              <div className="flex flex-wrap items-center gap-2">
                <p
                  role="status"
                  className={
                    mapPin.feedback.tone === "ok"
                      ? "text-xs text-[var(--positive)]"
                      : "text-xs text-[var(--warning)]"
                  }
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
            <RowField id="event-city" label="City" className="px-0 py-0">
              <BareSelect
                {...fieldA11y("event-city", false, fieldErrors.city)}
                value={draft.city}
                onChange={(e) => set("city", e.target.value)}
                disabled={pending}
                wrapperClassName="w-full"
                className="w-full text-left"
              >
                <option value="">City — not set</option>
                {CITIES.map((c) => (
                  <option key={c.slug} value={c.slug}>
                    {c.label}, {c.state}
                  </option>
                ))}
              </BareSelect>
            </RowField>
          </DisclosureRow>

          <DisclosureRow
            id="event-details"
            icon={<FileText className="size-4" />}
            label="Add description"
            openLabel="Description"
            open={detailsOpen}
            onToggle={() => setDetailsOpen((v) => !v)}
          >
            <RowField
              id="event-summary"
              label="Summary"
              hint="One line. This is what listings and search results show."
              error={fieldErrors.summary}
              className="px-0 py-0"
            >
              <input
                {...fieldA11y("event-summary", true, fieldErrors.summary)}
                value={draft.summary}
                onChange={(e) => set("summary", e.target.value)}
                placeholder="A day of talks on shipping software in India"
                maxLength={300}
                disabled={pending}
                className={bareInput}
              />
            </RowField>
            <RowField
              id="event-description"
              label="Description"
              error={fieldErrors.description}
              className="px-0 py-0"
            >
              <textarea
                {...fieldA11y("event-description", false, fieldErrors.description)}
                value={draft.description}
                onChange={(e) => set("description", e.target.value)}
                rows={5}
                placeholder="Who it is for, what happens, what to bring."
                disabled={pending}
                className={cn(bareInput, "resize-y py-2")}
              />
            </RowField>
          </DisclosureRow>
        </ComposerPanel>

        <ComposerSectionLabel>Event options</ComposerSectionLabel>
        <ComposerPanel>
          <OptionRow id="event-category" label="Category" icon={<Tag className="size-4" />}>
            <BareSelect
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
            </BareSelect>
          </OptionRow>

          {/*
            Price and capacity both read their default at rest — "Free", "Unlimited" — because
            an empty box *is* that default. One control per row, no mode toggle to get out of
            sync with the value beside it.
          */}
          <OptionRow
            id="event-price"
            label="Ticket price"
            icon={<Ticket className="size-4" />}
            hint={`Rupees. Leave blank for a free event. Sold as one ticket type, “${DEFAULT_TIER_NAME}” — add more on the next screen.`}
            error={fieldErrors.priceRupees}
          >
            <span className="flex items-baseline gap-1">
              {draft.priceRupees.trim() ? (
                <span aria-hidden="true" className="text-[var(--ink-muted)]">
                  ₹
                </span>
              ) : null}
              <input
                {...fieldA11y("event-price", true, fieldErrors.priceRupees)}
                inputMode="decimal"
                value={draft.priceRupees}
                onChange={(e) => change("priceRupees", e.target.value, ["priceRupees"])}
                onBlur={() => recheck(draft, ["priceRupees"])}
                placeholder="Free"
                disabled={pending}
                className={cn(bareInputRight, "numeric w-28")}
              />
            </span>
          </OptionRow>

          <OptionRow
            id="event-capacity"
            label="Capacity"
            icon={<Users className="size-4" />}
            hint={
              plan.maxSeatsPerEvent === null
                ? "Total tickets. Leave blank for unlimited."
                : `Total tickets. Your plan allows up to ${plan.maxSeatsPerEvent} per event.`
            }
            error={fieldErrors.capacity}
          >
            <input
              {...fieldA11y("event-capacity", true, fieldErrors.capacity)}
              inputMode="numeric"
              value={draft.capacity}
              onChange={(e) => change("capacity", e.target.value, ["capacity"])}
              onBlur={() => recheck(draft, ["capacity"])}
              placeholder={plan.maxSeatsPerEvent === null ? "Unlimited" : String(plan.maxSeatsPerEvent)}
              disabled={pending}
              className={cn(bareInputRight, "numeric w-28")}
            />
          </OptionRow>

          <OptionRow
            id="event-payment-mode"
            label="How buyers pay"
            icon={<CreditCard className="size-4" />}
            helpTo="organizers/choosing-how-buyers-pay"
            hint={
              draft.paymentMode === "UPI_VPA"
                ? "Money goes straight to your UPI id. You confirm each payment by hand."
                : draft.paymentMode === "RAZORPAY_CONNECT"
                  ? RAZORPAY_CONNECT_LABELS.hint
                  : GATEWAY_LABELS.hint
            }
            error={fieldErrors.paymentMode}
          >
            <BareSelect
              {...fieldA11y("event-payment-mode", true, fieldErrors.paymentMode)}
              value={draft.paymentMode}
              onChange={(e) => set("paymentMode", e.target.value as PaymentMode)}
              disabled={pending}
            >
              <option value="UPI_VPA">Direct UPI</option>
              <option value="GATEWAY">{GATEWAY_LABELS.short}</option>
              <option
                value="RAZORPAY_CONNECT"
                disabled={
                  (!razorpayConnect.configured || !plan.razorpayConnect) &&
                  draft.paymentMode !== "RAZORPAY_CONNECT"
                }
              >
                {!plan.razorpayConnect && draft.paymentMode !== "RAZORPAY_CONNECT"
                  ? `${RAZORPAY_CONNECT_LABELS.short} (not in your plan)`
                  : razorpayConnect.configured || draft.paymentMode === "RAZORPAY_CONNECT"
                    ? RAZORPAY_CONNECT_LABELS.short
                    : RAZORPAY_CONNECT_LABELS.unavailable}
              </option>
            </BareSelect>
          </OptionRow>
        </ComposerPanel>

        <SubmitButton pending={busy} className="w-full" pendingLabel="Creating…">
          {publish ? "Create and publish event" : "Create event"}
        </SubmitButton>
      </div>
    </form>
  );
}

/**
 * One "Start"/"End" row: a marker, a visible word, and a date box beside a time box.
 *
 * Both boxes carry their own `sr-only` label ("Start date", "Start time"), because the visible
 * word alone leaves a screen-reader user with two unlabelled inputs that differ only by type.
 * The row's error is wired to the date box, which is where the submit handler puts it.
 */
function WhenRow({
  idPrefix,
  marker,
  label,
  date,
  time,
  onDate,
  onTime,
  onBlur,
  minDate,
  disabled,
  error,
}: {
  idPrefix: string;
  marker: "filled" | "hollow";
  label: string;
  date: string;
  time: string;
  onDate: (v: string) => void;
  onTime: (v: string) => void;
  /** Fired when either box loses focus. */
  onBlur: () => void;
  /** `YYYY-MM-DD` in the event's zone; earlier days are greyed out in the picker. */
  minDate?: string;
  disabled: boolean;
  error?: string;
}) {
  return (
    <div className="px-4 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          aria-hidden="true"
          className={cn(
            "size-2 shrink-0 rounded-full",
            marker === "filled"
              ? "bg-[var(--violet-text)]"
              : "border border-[var(--ink-faint)]"
          )}
        />
        <span aria-hidden="true" className="w-10 shrink-0 text-sm text-[var(--ink-muted)]">
          {label}
        </span>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <Label htmlFor={`${idPrefix}-date`} className="sr-only">
            {`${label} date`}
          </Label>
          <input
            {...fieldA11y(`${idPrefix}-date`, false, error)}
            type="date"
            value={date}
            onChange={(e) => onDate(e.target.value)}
            onBlur={onBlur}
            min={minDate}
            disabled={disabled}
            className={cn(bareInput, "numeric w-auto")}
          />
          <DateEcho value={date} className="numeric text-xs text-[var(--ink-muted)]" />
          <Label htmlFor={`${idPrefix}-time`} className="sr-only">
            {`${label} time`}
          </Label>
          <input
            id={`${idPrefix}-time`}
            type="time"
            value={time}
            onChange={(e) => onTime(e.target.value)}
            onBlur={onBlur}
            disabled={disabled}
            className={cn(bareInput, "numeric w-auto")}
          />
        </div>
      </div>
      {error ? (
        <p id={`${idPrefix}-date-error`} className="pl-5 text-xs font-medium text-[var(--critical)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
