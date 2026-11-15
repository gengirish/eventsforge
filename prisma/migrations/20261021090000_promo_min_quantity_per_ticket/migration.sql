-- Group offers as ONE promo code: "₹100 off per head for a minimum of 5 travellers".
--
-- Two additions, both inert for every existing row:
--
--   PromoType.FLAT_PER_TICKET   valuePaise × ticket count. FLAT is unchanged and still means
--                               "once per order" — a new member, not a reinterpretation, so no
--                               historical code silently changes what it discounts.
--   PromoCode.minQuantity       the fewest tickets a cart must hold for the code to apply.
--                               NULL = no minimum, which is what every existing code gets.
--
-- Which tickets count (all, or only paid-tier ones) is the promo engine's decision; the schema
-- only records the numbers.

-- ── 1. The enum member ──────────────────────────────────────────────────────────────────────
--
-- ALTER TYPE ... ADD VALUE runs inside Prisma's migration transaction (the whole file is sent as
-- one script, which Postgres executes as a single implicit transaction). Postgres 12+ permits
-- that, but the new value may not be USED until the transaction commits — a literal
-- 'FLAT_PER_TICKET' cast to "PromoType" anywhere below fails with
-- `unsafe use of new value "FLAT_PER_TICKET" of enum type "PromoType"`.
--
-- So the CHECK in §3 compares "type"::text against a TEXT literal. That never resolves the new
-- label through the enum, so it is legal here, and it is semantically identical to the enum
-- comparison for as long as the label is spelled the same — which ADD VALUE makes permanent
-- (Postgres has no DROP VALUE, and RENAME VALUE would have to touch this constraint too).
ALTER TYPE "PromoType" ADD VALUE IF NOT EXISTS 'FLAT_PER_TICKET';

-- ── 2. PromoCode.minQuantity ────────────────────────────────────────────────────────────────
ALTER TABLE "PromoCode" ADD COLUMN "minQuantity" INTEGER;

-- A minimum of 0 is NULL said ambiguously, and a negative one is a typo. 1 is legal and
-- equivalent to NULL in effect — refusing it would make an organizer clear a box to say "any".
-- No upper bound: a minimum above any tier's capacity is merely a code nobody can use, the same
-- harmless dead end as an expired one.
ALTER TABLE "PromoCode"
  ADD CONSTRAINT "PromoCode_min_quantity_positive"
  CHECK ("minQuantity" IS NULL OR "minQuantity" >= 1);

-- ── 3. FLAT_PER_TICKET value shape ──────────────────────────────────────────────────────────
--
-- There was NO existing PromoCode CHECK to extend: the PERCENT/FLAT value shape ("only the
-- matching column is populated") has only ever been enforced in application code
-- (`promoValueMatchesType()` in src/lib/validations.ts and the POST/PATCH promo routes). This
-- constraint is therefore scoped to FLAT_PER_TICKET alone, deliberately:
--
--   - It cannot fail on existing data. No row can carry the new member yet, so validating it
--     against production is a no-op — whereas a constraint also covering PERCENT/FLAT would
--     validate against rows nobody has audited, and one stray `valueBps` left on a FLAT code
--     would abort this deploy.
--   - It is the multiplier that needs it. FLAT_PER_TICKET multiplies valuePaise by a ticket
--     count, so a NULL, zero or negative value is either a code that silently does nothing or a
--     negative discount scaled by the cart; a stray valueBps is the "put in the other box"
--     mistake the application check already names.
--
-- Bringing PERCENT and FLAT under a DB CHECK is a separate decision for a later migration, after
-- a read of the live rows; when it happens it should REPLACE this constraint with one covering
-- all three members, not sit beside it.
ALTER TABLE "PromoCode"
  ADD CONSTRAINT "PromoCode_flat_per_ticket_value"
  CHECK (
    "type"::text <> 'FLAT_PER_TICKET'
    OR ("valuePaise" IS NOT NULL AND "valuePaise" > 0 AND "valueBps" IS NULL)
  );
