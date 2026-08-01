-- Inventory counter invariant. BLUEPRINT.md §4.1.
--
-- Prisma has no schema-level representation for a CHECK constraint, so this lives as
-- raw SQL and must survive every subsequent migration on TicketType. `prisma migrate
-- diff` will never re-emit it — if a later migration recreates the table, re-add it in
-- the same migration and verify with:
--   SELECT conname FROM pg_constraint WHERE conname = 'TicketType_quantity_check';
--
-- Holds are taken by a single conditional UPDATE that already refuses to oversell. This
-- constraint is the backstop: if a bug ever gets past that guard, the write fails loudly
-- instead of quietly issuing a ticket for a seat that does not exist.

ALTER TABLE "TicketType" ADD CONSTRAINT "TicketType_quantity_check" CHECK ("quantityHeld" >= 0 AND "quantitySold" >= 0 AND "quantityHeld" + "quantitySold" <= "quantityTotal");
