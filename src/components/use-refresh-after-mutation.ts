"use client";

import { useCallback, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * The one way a dashboard component re-reads server data after a successful mutation.
 *
 * A bare `router.refresh()` fires and returns: nothing tells the component when the new RSC
 * payload has actually landed. In production that gap is seconds (functions in iad1, the database
 * in Singapore, several sequential queries per page), and a component that derives its view only
 * from server props shows the *old* state for all of it — the "Verify did nothing" report
 * (QA P2-4). Wrapping the refresh in a transition makes `refreshing` true until the new tree is
 * committed, so the UI can say "Updating…" instead of presenting stale data as current.
 *
 * This is half of the fix. The other half is that a component must also reflect the mutation
 * *result* it already holds, immediately, rather than waiting for the refresh — see
 * `upi-verify-panel.tsx` and `scanner-pin-card.tsx`. Call `refresh()` only after a mutation the
 * server accepted.
 */
export function useRefreshAfterMutation(): { refresh: () => void; refreshing: boolean } {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const refresh = useCallback(() => {
    startTransition(() => {
      router.refresh();
    });
  }, [router]);
  return { refresh, refreshing };
}
