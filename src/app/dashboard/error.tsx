"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ErrorPanel } from "@/components/dashboard/states";

/**
 * The dashboard error boundary. A failed query — Postgres unreachable, a Clerk outage — lands
 * here instead of a blank screen.
 *
 * `error.message` is deliberately not rendered: a server-side message can carry a connection
 * string or a query. The digest is enough to find the entry in the logs.
 */
export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[dashboard]", error);
  }, [error]);

  return (
    <div className="mx-auto max-w-lg space-y-4">
      <ErrorPanel
        title="Something went wrong loading this page"
        detail={
          error.digest
            ? `Try again. If it keeps happening, quote reference ${error.digest}.`
            : "Try again in a moment."
        }
      />
      <div className="flex flex-wrap gap-3">
        <Button type="button" onClick={reset}>
          Retry
        </Button>
        {/* Leaves the dashboard: if the dashboard is what is failing, a link back into it is a loop. */}
        <Button asChild variant="outline">
          <Link href="/">Go to the home page</Link>
        </Button>
      </div>
    </div>
  );
}
