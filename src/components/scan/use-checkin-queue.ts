"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  enqueueCheckin,
  markQueued,
  pendingCount,
  purgeSent,
  listQueue,
} from "@/lib/scanner-store";
import { authHeaders, type ScannerSession } from "@/components/scan/session";

/**
 * Owns the check-in queue: records every scan locally, then drains to the server whenever the
 * network allows.
 *
 * ── The ordering that matters ────────────────────────────────────────────────
 *
 * Record first, send second — always, even when online. The obvious implementation posts and
 * falls back to the queue on failure, and loses the record whenever the tab is killed
 * mid-request, which is exactly when a struggling phone kills tabs. Here the entry is durable
 * in IndexedDB before any request is made.
 *
 * ── Draining is safe to repeat ───────────────────────────────────────────────
 *
 * Check-in is a conditional `UPDATE ... WHERE checkedInAt IS NULL`, so a redelivered entry is
 * answered with 409 and the *original* check-in time — which is a success from the queue's
 * point of view, not a failure. That is why a 409 marks an entry `sent` rather than `failed`:
 * the door already admitted this person and the server already knows.
 *
 * A 4xx that is not 409 is permanent (a forged code, a revoked ticket) and marked `failed` so
 * it stops consuming retries and shows up for a human. Network errors leave it `pending`.
 */

export type QueueState = {
  pending: number;
  draining: boolean;
  online: boolean;
  lastError: string | null;
};

export function useCheckinQueue(session: ScannerSession | null) {
  const [state, setState] = useState<QueueState>({
    pending: 0,
    draining: false,
    online: true,
    lastError: null,
  });
  // Guards against two drains overlapping — the online listener and the interval can fire
  // together, and a double drain doubles the requests for no benefit.
  const draining = useRef(false);

  const refresh = useCallback(async () => {
    if (!session) return;
    const pending = await pendingCount(session.eventId);
    setState((s) => ({ ...s, pending }));
  }, [session]);

  const drain = useCallback(async () => {
    if (!session || draining.current) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;

    draining.current = true;
    setState((s) => ({ ...s, draining: true }));

    try {
      const queue = (await listQueue(session.eventId)).filter((q) => q.status === "pending");

      for (const entry of queue) {
        try {
          const res = await fetch(`/api/tickets/${encodeURIComponent(entry.ticketId)}/checkin`, {
            method: "POST",
            headers: { "content-type": "application/json", ...authHeaders(session) },
            body: JSON.stringify({ eventId: entry.eventId, qr: entry.qr }),
          });

          if (res.ok || res.status === 409) {
            // 409 means someone already checked this ticket in — very often this same entry on
            // a previous drain. The person is admitted either way; the queue's job is done.
            await markQueued(entry.id, { status: "sent", attempts: entry.attempts + 1 });
            continue;
          }

          if (res.status >= 400 && res.status < 500) {
            const body = await res.json().catch(() => null);
            await markQueued(entry.id, {
              status: "failed",
              attempts: entry.attempts + 1,
              error: body?.error ?? `Rejected (${res.status})`,
            });
            continue;
          }

          // 5xx — transient. Leave it pending for the next drain.
          await markQueued(entry.id, { attempts: entry.attempts + 1 });
        } catch {
          // Offline mid-drain. Stop; the rest stay pending.
          break;
        }
      }

      await purgeSent(session.eventId);
      await refresh();
      setState((s) => ({ ...s, lastError: null }));
    } finally {
      draining.current = false;
      setState((s) => ({ ...s, draining: false }));
    }
  }, [session, refresh]);

  /** Record a scan. Returns immediately; the network happens afterwards. */
  const record = useCallback(
    async (ticketId: string, qr: string) => {
      if (!session) return;
      await enqueueCheckin({ eventId: session.eventId, ticketId, qr });
      await refresh();
      // Fire and forget — the scanner must be ready for the next person immediately.
      void drain();
    },
    [session, refresh, drain]
  );

  useEffect(() => {
    const setOnline = () => {
      setState((s) => ({ ...s, online: navigator.onLine }));
      if (navigator.onLine) void drain();
    };
    // Deferred rather than called inline: reading IndexedDB and the online flag during the
    // commit cascades a second render inside the first. A tick later costs nothing here — the
    // screen shows "0 waiting" until the real count lands, which is also the common case.
    const initial = window.setTimeout(() => {
      void refresh();
      setOnline();
    }, 0);

    window.addEventListener("online", setOnline);
    window.addEventListener("offline", setOnline);

    // The service worker relays Background Sync, which fires when the OS decides the radio is
    // back — often before the page notices.
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "EF_DRAIN_QUEUE") void drain();
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);

    // A slow backstop for the case where every event above is missed: captive portals and
    // flaky venue wifi routinely leave `navigator.onLine` true while nothing resolves.
    const timer = window.setInterval(() => void drain(), 30_000);

    return () => {
      window.removeEventListener("online", setOnline);
      window.removeEventListener("offline", setOnline);
      navigator.serviceWorker?.removeEventListener("message", onMessage);
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [refresh, drain]);

  return { ...state, record, drain, refresh };
}
