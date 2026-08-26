import { PageSkeleton, TableSkeleton } from "@/components/dashboard/states";

/**
 * Shown while the server component resolves the session and reads the org's events. Required,
 * not optional — the first paint of this route waits on two round trips to Postgres.
 */
export default function DashboardLoading() {
  return (
    <PageSkeleton label="Loading events…">
      <TableSkeleton />
    </PageSkeleton>
  );
}
