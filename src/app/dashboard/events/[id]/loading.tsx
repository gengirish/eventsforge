import { TableSkeleton } from "@/components/dashboard/states";

export default function EventLoading() {
  return (
    <div className="space-y-6">
      <p className="sr-only" role="status">
        Loading event…
      </p>
      <div aria-hidden="true" className="h-9 w-72 animate-pulse rounded-lg bg-muted" />
      <TableSkeleton rows={2} />
      <div aria-hidden="true" className="h-64 animate-pulse rounded-xl bg-muted" />
    </div>
  );
}
