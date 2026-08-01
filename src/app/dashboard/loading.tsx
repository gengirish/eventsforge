import { TableSkeleton } from "@/components/dashboard/states";

/**
 * Shown while the server component resolves the session and reads the org's events. Required,
 * not optional — the first paint of this route waits on two round trips to Postgres.
 */
export default function DashboardLoading() {
  return (
    <div className="space-y-6">
      <p className="sr-only" role="status">
        Loading…
      </p>
      <div aria-hidden="true" className="h-9 w-48 animate-pulse rounded-lg bg-muted" />
      <TableSkeleton />
    </div>
  );
}
