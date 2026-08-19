-- One transfer per ticket, for ever.
--
-- A ticket may be handed on exactly once: A → B is allowed, B → C is not. Before this,
-- hand-offs chained without limit, so a seat could travel A → B → C → D and the audit trail
-- was a list nobody had bounded.
--
--    A PARTIAL unique index, and the sibling of "TicketTransfer_one_pending_per_ticket".
--    That one bounds how many offers may be *live* at once (one); this one bounds how many may
--    ever be *completed* (one). CANCELLED and EXPIRED rows are still unconstrained, which is
--    the point: a withdrawn or lapsed offer must not consume the single transfer a holder gets,
--    or a mistyped address would strand the seat permanently.
--
--    Enforced by Postgres rather than by a read-then-insert, for the same reason as its
--    sibling. `initiateTransfer()` also pre-checks so the holder sees a clear refusal instead
--    of a constraint error, but that read is an ergonomic nicety and NOT the guard: two claim
--    links raised before this migration shipped could otherwise both be claimed, and the
--    winner would be whichever transaction committed second.
--
--    Prisma has no syntax for a partial unique index, so this is raw and the model carries a
--    plain @@index instead. Do not "tidy" it away.
--
-- Audited against production before shipping: 5 CLAIMED transfers, 1 CANCELLED, zero tickets
-- with more than one CLAIMED row and zero PENDING offers, so the index builds with no backfill
-- and no row needs reconciling. If that is ever untrue on another database, this CREATE fails
-- loudly rather than silently dropping a hand-over — which is the correct failure.
CREATE UNIQUE INDEX "TicketTransfer_one_claimed_per_ticket"
  ON "TicketTransfer" ("ticketId")
  WHERE "status" = 'CLAIMED';
