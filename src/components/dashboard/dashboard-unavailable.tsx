"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ErrorPanel } from "@/components/dashboard/states";

/**
 * Rendered by the dashboard layout when the session / organization read itself fails — the
 * database is down, or a deploy is ahead of its migration. No `error.message` is shown: a
 * server message can carry the database host. Retry re-runs the server render; the second link
 * leaves the dashboard entirely, since the dashboard is the thing that is broken.
 */
export function DashboardUnavailable() {
  const router = useRouter();
  return (
    <main className="mx-auto w-full max-w-lg space-y-4 px-6 py-16">
      <ErrorPanel
        title="The dashboard is temporarily unavailable"
        detail="We could not load your organization just now. Your events and orders are safe. Retry in a moment."
      />
      <div className="flex flex-wrap gap-3">
        <Button type="button" onClick={() => router.refresh()}>
          Retry
        </Button>
        <Button asChild variant="outline">
          <Link href="/">Go to the home page</Link>
        </Button>
      </div>
    </main>
  );
}
