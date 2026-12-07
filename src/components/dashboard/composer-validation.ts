import { rupeesToPaise, zonedInputToIso } from "@/components/format";
import { START_IN_PAST_MESSAGE, startIsInPast } from "@/lib/validations";

/**
 * The composer's field checks as a pure function, so they run identically on blur and on submit
 * and can be unit-tested without React. The Zod schemas (`eventCreateSchemaAt`,
 * `tierCreateSchema`) remain the authority on submit and on the server; this layer exists to say
 * *which row* is wrong and *why*, early.
 *
 * The clock is an argument. Callers read it inside an event handler, never during render.
 */

/** The slice of the composer's `Draft` these checks read. */
export type ComposerDraftFields = {
  title: string;
  timezone: string;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  priceRupees: string;
  capacity: string;
};

export type ComposerCheckedKey =
  | "title"
  | "startDate"
  | "endDate"
  | "priceRupees"
  | "capacity";

export type ComposerErrors = Partial<Record<ComposerCheckedKey, string>>;

export type ComposerCheckContext = {
  /** `plan.maxSeatsPerEvent`; null means the plan has no cap. */
  seatCap: number | null;
  now: Date;
};

/** Date box + time box -> the `YYYY-MM-DDTHH:mm` `zonedInputToIso` takes. */
export function joinDateTime(date: string, time: string): string {
  if (!date || !time) return "";
  return `${date}T${time.slice(0, 5)}`;
}

export function validateComposerDraft(
  draft: ComposerDraftFields,
  ctx: ComposerCheckContext
): ComposerErrors {
  const errors: ComposerErrors = {};

  if (draft.title.trim().length < 3) errors.title = "Title is required";

  // ── Dates ────────────────────────────────────────────────────────────────────────────────
  const startLocal = joinDateTime(draft.startDate, draft.startTime);
  const endLocal = joinDateTime(draft.endDate, draft.endTime);
  if (!startLocal) errors.startDate = "Pick a start date and time";
  if (!endLocal) errors.endDate = "Pick an end date and time";
  const startsAt = startLocal ? zonedInputToIso(startLocal, draft.timezone) : null;
  const endsAt = endLocal ? zonedInputToIso(endLocal, draft.timezone) : null;
  if (startLocal && !startsAt) errors.startDate = "That date could not be read";
  if (endLocal && !endsAt) errors.endDate = "That date could not be read";
  if (startsAt && startIsInPast(startsAt, ctx.now)) errors.startDate = START_IN_PAST_MESSAGE;
  if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
    errors.endDate = "Event must end after it starts";
  }

  // ── Price. Empty is free. ────────────────────────────────────────────────────────────────
  const priceRaw = draft.priceRupees.trim();
  if (priceRaw !== "") {
    const parsed = rupeesToPaise(priceRaw);
    if (!parsed.ok) errors.priceRupees = parsed.error;
  }

  // ── Capacity. Empty is the plan ceiling, or unlimited without one. ───────────────────────
  const capacityRaw = draft.capacity.trim();
  if (capacityRaw !== "") {
    if (!/^\d+$/.test(capacityRaw)) {
      errors.capacity =
        ctx.seatCap === null
          ? "Enter a whole number of tickets, or leave it blank for unlimited"
          : `Enter a whole number of tickets, up to ${ctx.seatCap}`;
    } else if (Number(capacityRaw) < 1) {
      // Zod allows 0, but a tier created at zero is an event that is sold out before it opens.
      errors.capacity = "An event needs at least one ticket";
    } else if (ctx.seatCap !== null && Number(capacityRaw) > ctx.seatCap) {
      errors.capacity = `Your plan allows up to ${ctx.seatCap} seats per event`;
    }
  }

  return errors;
}
