-- PLAN-EVENT-PARITY.md Phase 3 — eligibility and approximate option caps.
--
-- Both columns are nullable additions. Nothing existing changes behaviour: a tier with no
-- `minAgeYears` admits everybody exactly as it does today, and a field with no `optionLimits`
-- has no caps.

-- ── TicketType.minAgeYears ───────────────────────────────────────────────────────────────────
--
-- The age floor for this tier, in whole years, measured **as at the event's start** rather than
-- at purchase. Every race states eligibility as "age on race day"; measuring at checkout would
-- admit a 17-year-old buying in August for a September event and turn them away at the gate.
--
-- Enforced in `validateSubmission()` against the answer to whichever field carries the
-- `DATE_OF_BIRTH` semantic. A tier with a floor on an event that asks for no date of birth is a
-- floor that cannot be checked — the composer warns, and nothing is refused, because refusing
-- every buyer on a misconfigured tier is worse than admitting one who is too young.
ALTER TABLE "TicketType" ADD COLUMN "minAgeYears" INTEGER;

-- 3 is the lowest floor any real event uses (a 1 km family walk); 120 is past any human. The
-- CHECK exists so a fat-fingered 1800 becomes a failed write rather than a tier nobody can buy.
ALTER TABLE "TicketType"
  ADD CONSTRAINT "TicketType_min_age_range"
  CHECK ("minAgeYears" IS NULL OR ("minAgeYears" >= 0 AND "minAgeYears" <= 120));

-- ── RegistrationField.optionLimits ───────────────────────────────────────────────────────────
--
-- Per-option caps for a SELECT/MULTISELECT field: `{"S": 100, "M": 250}`. An option absent from
-- the object is uncapped, which is why this is a sparse map rather than a parallel array — an
-- array would have to be kept the same length as `options` through every edit, and the first
-- time it was not, the caps would silently shift onto the wrong sizes.
--
-- **These caps are APPROXIMATE, deliberately, and every surface that shows a count says so.**
-- Making them exact would mean counting answers inside the tier lock in `markOrderPaid()` — and
-- `persistAnswers` is ordered *before* `consumeHold()` precisely to keep that window short. The
-- trade is not symmetric: overselling a seat means somebody paid and cannot get in, while
-- overselling size M means ordering six more mediums. Under concurrency a soft cap leaks a
-- handful; a hard cap costs every buyer a lock on the money path.
--
-- So there are no counter columns here and no CHECK constraint on a tally: nothing to drift.
-- The count is computed from `RegistrationAnswer` when it is needed.
ALTER TABLE "RegistrationField" ADD COLUMN "optionLimits" JSONB;
