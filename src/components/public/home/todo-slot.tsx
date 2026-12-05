/**
 * A marked hole for a fact the owner has not supplied (`HOME_PENDING` in constants.ts).
 *
 * Visible in development so nobody forgets it; **renders nothing in production**, so an
 * unfilled placeholder can never reach a prospect. `NODE_ENV` is inlined at build time, so the
 * production bundle does not even carry the TODO text.
 */
export function TodoSlot({ need }: { need: string }) {
  if (process.env.NODE_ENV === "production") return null;
  return (
    <p
      data-todo="true"
      className="rounded-[var(--radius-base)] border border-dashed border-[var(--warning)] px-3 py-2 text-sm text-[var(--warning)]"
    >
      TODO (not rendered in production): {need}
    </p>
  );
}
