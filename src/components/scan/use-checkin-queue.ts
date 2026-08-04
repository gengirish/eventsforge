"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  acknowledgeRejection,
  enqueueCheckin,
  findLocalCheckin,
  listQueue,
  listRejections,
  markQueued,
  pendingCount,
  purgeSent,
  type CheckinMode,
  type QueuedCheckin,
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
 * the door already admitted this person and the server already knows. Retrying it forever
 * would be treating the system working correctly as an error.
 *
 * A 4xx that is not 409 is permanent (a forged code, a ticket refunded while we were offline)
 * and marked `failed`, which stops it consuming retries **and** puts it in front of a human —
 * see `listRejections()`. Network errors leave it `pending`.
 */

/** What the server said, when it managed to say anything in time. */
export type ServerVerdict =
  | { kind: "confirmed"; checkedInAt: string }
  | { kind: "duplicate"; alreadyCheckedInAt: string | null; by: string }
  | { kind: "rejected"; reason: "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE"; message: string }
  /** No answer inside the budget — the entry is queued and the verdict stays provisional. */
  | { kind: "queued" };

export type QueueState = {
  pending: number;
  draining: boolean;
  online: boolean;
  rejections: QueuedCheckin[];
};

/**
 * How long a scan waits for the server before the screen commits to a provisional answer.
 *
 * The whole product decision lives in this number. Wait too long and the door stalls on bad
 * wifi, which is the failure this app exists to prevent; do not wait at all and a rescan on a
 * good connection shows green when the server knows perfectly well it is a duplicate. Just
 * under a second is far longer than a healthy round trip and far shorter than a queue notices.
 */
const SERVER_WAIT_MS = 900;

export function useCheckinQueue(session: ScannerSession | null) {
  const [state, setState] = useState<QueueState>({
    pending: 0,
    draining: false,
    online: true,
    rejections: [],
  });
  // Guards against two drains overlapping — the online listener and the interval can fire
  // together, and a double drain doubles the requests for no benefit.
  const draining = useRef(false);

  const refresh = useCallback(async () => {
    if (!session) return;
    const [pending, rejections] = await Promise.all([
      pendingCount(session.eventId),
      listRejections(session.eventId),
    ]);
    setState((s) => ({ ...s, pending, rejections }));
  }, [session]);

  /**
   * Send one queue entry and record what came back.
   *
   * Returns the server's verdict so a live scan can render it, but the durable consequence is
   * the same either way: this function is the only place the queue's status transitions.
   */
  const send = useCallback(
    async (session_: ScannerSession, entry: QueuedCheckin, signal?: AbortSignal): Promise<ServerVerdict> => {
      const body =
        entry.mode === "code"
          ? { eventId: entry.eventId, code: entry.code }
          : { eventId: entry.eventId, qr: entry.qr };

      const res = await fetch(`/api/tickets/${encodeURIComponent(entry.ticketId)}/checkin`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(session_) },
        body: JSON.stringify(body),
        signal,
      });

      const payload = await res.json().catch(() => null);

      if (res.ok) {
        await markQueued(entry.id, { status: "sent", attempts: entry.attempts + 1 });
        return { kind: "confirmed", checkedInAt: payload?.data?.checkedInAt ?? entry.scannedAt };
      }

      if (res.status === 409) {
        // Already checked in — very often this same entry on a previous drain. The person is
        // admitted either way, so the queue's job is done and this is `sent`, not `failed`.
        // The *when* and *by whom* are kept because that is what settles a dispute at the door.
        const alreadyCheckedInAt: string | null = payload?.alreadyCheckedInAt ?? null;
        const by: string = payload?.by ?? "a scanner";
        await markQueued(entry.id, {
          status: "sent",
          attempts: entry.attempts + 1,
          ...(alreadyCheckedInAt ? { alreadyCheckedInAt } : {}),
          by,
        });
        return { kind: "duplicate", alreadyCheckedInAt, by };
      }

      if (res.status === 403) {
        const reason = (payload?.reason ?? "BAD_SIGNATURE") as
          | "REFUNDED"
          | "WRONG_EVENT"
          | "BAD_SIGNATURE";
        await markQueued(entry.id, {
          status: "failed",
          attempts: entry.attempts + 1,
          rejectedReason: reason,
          error: payload?.error ?? "This ticket was refused.",
        });
        return { kind: "rejected", reason, message: payload?.error ?? "This ticket was refused." };
      }

      if (res.status >= 400 && res.status < 500) {
        await markQueued(entry.id, {
          status: "failed",
          attempts: entry.attempts + 1,
          error: payload?.error ?? `Refused (${res.status})`,
        });
        return {
          kind: "rejected",
          reason: "BAD_SIGNATURE",
          message: payload?.error ?? `Refused (${res.status})`,
        };
      }

      // 5xx — transient. Leave it pending for the next drain.
      await markQueued(entry.id, { attempts: entry.attempts + 1 });
      return { kind: "queued" };
    },
    []
  );

  const drain = useCallback(async () => {
    if (!session || draining.current) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;

    draining.current = true;
    setState((s) => ({ ...s, draining: true }));

    try {
      const queue = (await listQueue(session.eventId)).filter((q) => q.status === "pending");

      for (const entry of queue) {
        try {
          await send(session, entry);
        } catch {
          // Offline mid-drain. Stop; the rest stay pending.
          break;
        }
      }

      await purgeSent(session.eventId);
      await refresh();
    } finally {
      draining.current = false;
      setState((s) => ({ ...s, draining: false }));
    }
  }, [session, refresh, send]);

  /**
   * Record a scan, then give the server a brief chance to overrule the local verdict.
   *
   * The local manifest check knows whether a ticket is *real*; only the server knows whether it
   * has already been used, because check-in state is not in the manifest and cannot be. So the
   * screen asks — but with a hard deadline, because the alternative is a door that stops moving
   * whenever the wifi does.
   */
  const record = useCallback(
    async (input: {
      ticketId: string;
      mode: CheckinMode;
      qr?: string;
      code?: string;
      name?: string;
    }): Promise<ServerVerdict> => {
      if (!session) return { kind: "queued" };

      const entry = await enqueueCheckin({ eventId: session.eventId, ...input });
      void refresh();

      // Every path that returns `queued` is a path where the screen is about to show green on
      // local evidence alone. That — and only that — is what can later turn into a post-flush
      // rejection, so it is recorded here rather than inferred from a failure much later.
      const admittedOnLocalEvidence = async () => {
        await markQueued(entry.id, { admittedLocally: true });
        return { kind: "queued" } as const;
      };

      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return admittedOnLocalEvidence();
      }

      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), SERVER_WAIT_MS);
      try {
        const verdict = await send(session, entry, controller.signal);
        void refresh();
        if (verdict.kind === "queued") return admittedOnLocalEvidence();
        return verdict;
      } catch {
        // Aborted or offline. The entry is durable and the next drain will carry it.
        return admittedOnLocalEvidence();
      } finally {
        window.clearTimeout(timer);
      }
    },
    [session, refresh, send]
  );

  /** Has this device already recorded this ticket? The offline half of duplicate detection. */
  const localDuplicate = useCallback(
    async (ticketId: string) => {
      if (!session) return null;
      return findLocalCheckin(session.eventId, ticketId);
    },
    [session]
  );

  const dismissRejection = useCallback(
    async (id: string) => {
      await acknowledgeRejection(id);
      await refresh();
    },
    [refresh]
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

  return { ...state, record, drain, refresh, localDuplicate, dismissRejection };
}
