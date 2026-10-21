"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ErrorPanel } from "@/components/dashboard/states";
import type { SetupKind } from "@/components/dashboard/setup-kind";

/**
 * The half-finished-create notice on `/dashboard/events/[id]`.
 *
 * The URL carries only an enum (`?setup=tier|publish`); the wording here is ours. The raw API
 * error cannot ride in the URL, because an event id is public and anyone could then put
 * their own sentence under platform chrome. It travels in this tab's `sessionStorage`, which a
 * third party cannot write to, and is shown as secondary detail only.
 *
 * The enum and its parser live in `setup-kind.ts`: the page parses `?setup=` on the server, and
 * a function exported from this `"use client"` module cannot be called there.
 */

const COPY: Record<SetupKind, string> = {
  tier: "The first ticket type did not save. Add one below so the event has something to sell.",
  publish: "The event was saved as a draft but publishing failed. Fix what is listed and publish again.",
};

const key = (eventId: string, kind: SetupKind) => `ef:setup:${eventId}:${kind}`;

/** Called by the composer just before it navigates. Storage can be disabled; never throw. */
export function stashSetupDetail(eventId: string, kind: SetupKind, detail: string): void {
  try {
    window.sessionStorage.setItem(key(eventId, kind), detail.slice(0, 300));
  } catch {
    /* private mode or storage disabled: the enum copy alone still explains the state */
  }
}

function readDetail(k: string): string | null {
  try {
    return window.sessionStorage.getItem(k);
  } catch {
    return null;
  }
}

const subscribe = () => () => {};

export function SetupNotice({
  eventId,
  kind,
  resolved,
}: {
  eventId: string;
  kind: SetupKind;
  /** Decided by the server from live data: a tier exists / the event is PUBLISHED. */
  resolved: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const k = key(eventId, kind);
  const detail = useSyncExternalStore(
    subscribe,
    () => readDetail(k),
    () => null,
  );

  useEffect(() => {
    if (!resolved) return;
    try {
      window.sessionStorage.removeItem(k);
    } catch {
      /* ignore */
    }
    router.replace(pathname, { scroll: false });
  }, [resolved, k, pathname, router]);

  if (resolved) return null;
  return (
    <ErrorPanel
      title="Your event was created, but one step did not finish"
      detail={detail ? `${COPY[kind]} (${detail})` : COPY[kind]}
    />
  );
}
