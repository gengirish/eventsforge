"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CircleCheck,
  CircleX,
  CloudOff,
  Loader2,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import type { EventManifestDto, ManifestTicketDto } from "@/app/api/_dto";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  applyDelta,
  loadManifest,
  saveManifest,
  verifyAgainstManifest,
  type CachedManifest,
} from "@/lib/scanner-store";
import {
  authHeaders,
  clearSession,
  loadSession,
  type ScannerSession,
} from "@/components/scan/session";
import { useCheckinQueue } from "@/components/scan/use-checkin-queue";
import { useQrCamera } from "@/components/scan/use-qr-camera";

/**
 * The door.
 *
 * Everything on this screen is subordinate to one question a volunteer answers dozens of times
 * an hour under time pressure: **does this person come in or not?** So the verdict is the
 * largest thing on the page, it is a word before it is a colour, and it clears itself so the
 * next person can be scanned without a tap.
 *
 * ── Verification is local; the server still gets the last word ───────────────
 *
 * A scan is checked against the cached manifest — a lookup and a string comparison, no
 * network. That decides whether the ticket is *real*. It cannot decide whether it has already
 * been used, because check-in state is not in the manifest and never can be, so the check-in
 * is posted and the screen waits a fraction of a second for an answer before committing to a
 * provisional one. On a working connection that means a rescan reads amber with the original
 * time and the name of whoever admitted them. With no connection it means the badge says, in
 * as many words, that it has not synced yet.
 *
 * The distinction is the point: **green means "let them in", not "the server agrees"**, and the
 * screen never pretends otherwise.
 */

type Verdict =
  | { kind: "ok"; name: string; tierName: string; code: string; pending: boolean }
  | { kind: "duplicate"; name: string; at: string | null; by: string; local: boolean }
  | { kind: "reject"; title: string; detail: string };

const VERDICT_MS = 3200;

/** Formats to the venue's wall clock. "19:42" is what a volunteer compares against a phone. */
function atTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "Asia/Kolkata",
  });
}

export function ScannerScreen({ eventId }: { eventId: string }) {
  const router = useRouter();
  const [session, setSession] = useState<ScannerSession | null>(null);
  const [manifest, setManifest] = useState<CachedManifest | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [manualCode, setManualCode] = useState("");

  const queue = useCheckinQueue(session);

  // Debounce: a QR stays in frame for many decode cycles, and without this one person scanning
  // once would enqueue a dozen identical check-ins.
  const lastScan = useRef<{ payload: string; at: number } | null>(null);
  const verdictTimer = useRef<number | null>(null);

  const show = useCallback((v: Verdict) => {
    setVerdict(v);
    if (verdictTimer.current) window.clearTimeout(verdictTimer.current);
    verdictTimer.current = window.setTimeout(() => setVerdict(null), VERDICT_MS);
  }, []);

  /**
   * Turn a verified ticket into a check-in and a screen.
   *
   * Local duplicate detection runs first and only matters offline: if this device already
   * recorded this ticket, the person is standing here a second time and no round trip is going
   * to change that. Online, the server's 409 is better evidence — it knows about the other
   * three doors — so the local check only short-circuits when there is nothing better coming.
   */
  const admit = useCallback(
    async (ticket: ManifestTicketDto, input: { mode: "qr" | "code"; qr?: string; code?: string }) => {
      const offline = typeof navigator !== "undefined" && !navigator.onLine;
      if (offline) {
        const seen = await queue.localDuplicate(ticket.id);
        if (seen) {
          show({
            kind: "duplicate",
            name: ticket.name,
            at: seen.alreadyCheckedInAt ?? seen.scannedAt,
            by: seen.by ?? "this scanner",
            local: true,
          });
          if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
          return;
        }
      }

      const result = await queue.record({ ticketId: ticket.id, name: ticket.name, ...input });

      if (result.kind === "duplicate") {
        show({
          kind: "duplicate",
          name: ticket.name,
          at: result.alreadyCheckedInAt,
          by: result.by,
          local: false,
        });
        if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
        return;
      }

      if (result.kind === "rejected") {
        show({ kind: "reject", title: "Do not admit", detail: rejectionCopy(result.reason) });
        if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
        return;
      }

      show({
        kind: "ok",
        name: ticket.name,
        tierName: ticket.tierName,
        code: ticket.code,
        pending: result.kind === "queued",
      });
      if (navigator.vibrate) navigator.vibrate(40);
    },
    [queue, show]
  );

  const handlePayload = useCallback(
    async (payload: string) => {
      const now = Date.now();
      if (
        lastScan.current &&
        lastScan.current.payload === payload &&
        now - lastScan.current.at < 3000
      ) {
        return;
      }
      lastScan.current = { payload, at: now };

      if (!manifest) {
        show({
          kind: "reject",
          title: "No attendee list",
          detail: "Download the list while you have signal, then scan.",
        });
        return;
      }

      const result = verifyAgainstManifest(payload, manifest);
      if (!result.ok) {
        /*
         * UNKNOWN is not the attendee's fault and must not be phrased as if it were.
         *
         * It means "this ticket is not in the copy of the list on THIS PHONE" — which is at
         * least as likely to be a stale cache as a bad ticket. On 2026-08-08 it was entirely
         * the cache: a manifest taken during a test four days early held 2 of 51 tickets, and
         * the door read "Do not admit — Not on the list for this event" to 96% of the event.
         * A volunteer following that copy turns away people holding valid tickets, confidently.
         *
         * So UNKNOWN gets its own title and tells the operator to refresh, with the age of the
         * list they are trusting. Every other reason is still a straight refusal.
         */
        if (result.reason === "UNKNOWN") {
          show({
            kind: "reject",
            title: "Not on this device's list",
            detail: `${manifestAgeLabel(manifest)} Tap Refresh list, then scan again. Do not turn anyone away on this screen alone.`,
          });
          if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
          return;
        }
        const detail =
          result.reason === "WRONG_KEY"
            ? "This ticket was issued under a different signing key. Re-download the list."
            : result.reason === "REVOKED"
              ? "This ticket was refunded or cancelled."
              : "This code is not one of ours.";
        show({ kind: "reject", title: "Do not admit", detail });
        if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
        return;
      }

      await admit(result.ticket, { mode: "qr", qr: payload });
    },
    [manifest, show, admit]
  );

  const { videoRef, canvasRef, state: cameraState, start: startCamera, stop: stopCamera } =
    useQrCamera(handlePayload);

  // ── Session ───────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    // Deferred rather than set inline: `loadSession()` reads localStorage, which cannot run
    // during render without a hydration mismatch, and setting state synchronously in the
    // commit cascades a second render before the first has painted.
    void (async () => {
      const s = loadSession();
      if (!s || s.eventId !== eventId) {
        router.replace("/scan");
        return;
      }
      if (!cancelled) setSession(s);
    })();
    return () => {
      cancelled = true;
    };
  }, [eventId, router]);

  // ── Manifest ──────────────────────────────────────────────────────────────

  /**
   * Download the whole list, following `nextCursor` to the end.
   *
   * Stopping at the first page is the quiet version of this bug: the manifest simply lacks the
   * later ticket ids, and every attendee in the tail is refused at the door as "not on the
   * list" with nothing on screen to suggest the list was the problem.
   */
  const fullSync = useCallback(async (current: ScannerSession) => {
    const tickets: ManifestTicketDto[] = [];
    let cursor: string | null = null;
    let head: EventManifestDto | null = null;

    // Bounded so a server that keeps handing back a cursor cannot spin the door phone's
    // battery flat. 10k rows a page — this is 500k tickets, far past any real event.
    for (let page = 0; page < 50; page += 1) {
      const url = `/api/events/${encodeURIComponent(current.eventId)}/manifest${
        cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""
      }`;
      const res = await fetch(url, { headers: authHeaders(current) });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        throw new Error(body?.error ?? "Could not download the attendee list.");
      }
      const data = body.data as EventManifestDto;
      head ??= data;
      tickets.push(...data.tickets);
      cursor = data.nextCursor;
      if (!cursor) break;
    }

    if (!head) throw new Error("Could not download the attendee list.");
    await saveManifest({ ...head, tickets, nextCursor: null });
  }, []);

  /**
   * The honest answer to the stale-manifest problem.
   *
   * A ticket refunded *after* the list downloaded still verifies offline and still reads green.
   * That is unavoidable in an offline-first scanner, so it is narrowed rather than hidden:
   * every time signal returns, ask what has changed since this list was cut. It costs one small
   * request and shrinks the window from "the whole shift" to "since the last time this phone had
   * a bar of signal".
   *
   * Two kinds of change come back. **Revocations** are the safety-critical ones. **Renames** are
   * tickets that changed hands since the download: the QR still matches (it is keyed on the
   * ticket id and survives a transfer), but the cached entry still shows the previous holder's
   * name — so staff told to check the name against the person would turn away someone holding a
   * perfectly valid ticket. They are folded in with the same upsert `applyDelta` already does
   * for additions.
   */
  const deltaSync = useCallback(async (current: ScannerSession, since: string) => {
    const res = await fetch(
      `/api/events/${encodeURIComponent(current.eventId)}/manifest/delta?since=${encodeURIComponent(since)}`,
      { headers: authHeaders(current) }
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.success) return;
    const revoked: { id: string }[] = body.data?.revoked ?? [];
    const renamed: ManifestTicketDto[] = body.data?.renamed ?? [];
    const added: ManifestTicketDto[] = body.data?.added ?? [];
    if (revoked.length || renamed.length || added.length) {
      // Additions and renames are both upserts by id, so they merge in the same call.
      await applyDelta(current.eventId, [...added, ...renamed], revoked.map((r) => r.id));
    }
  }, []);

  const sync = useCallback(
    async (current: ScannerSession, mode: "auto" | "full" = "auto") => {
      setSyncing(true);
      setSyncError(null);
      try {
        const cached = await loadManifest(current.eventId);
        /*
         * `ttlSeconds` was stored and never read until 2026-08-09, which meant a cached list
         * was authoritative forever. Combined with a delta that carried no additions, a
         * manifest cached during a pre-event test held 2 of 51 tickets on the day and the door
         * refused 96% of attendees. The delta now carries additions, and this is the backstop:
         * past the TTL, take the whole list again rather than trusting an accumulation of
         * patches.
         */
        const staleAt = cached
          ? new Date(cached.cachedAt).getTime() + cached.ttlSeconds * 1000
          : 0;
        const stale = cached ? Date.now() > staleAt : true;

        if (mode === "full" || !cached || stale) {
          await fullSync(current);
        } else {
          await deltaSync(current, cached.issuedAt);
        }
        setManifest(await loadManifest(current.eventId));
        // Signal is back, so this is also the moment to push anything the queue is holding.
        void queue.drain();
      } catch (err) {
        // Offline. Whatever is already cached stays usable, which is the entire point.
        setSyncError(
          err instanceof Error && err.message !== "Failed to fetch"
            ? err.message
            : "No connection — using the list already on this device."
        );
      } finally {
        setSyncing(false);
      }
    },
    [fullSync, deltaSync, queue]
  );

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    void (async () => {
      const cached = await loadManifest(session.eventId);
      if (!cancelled) setManifest(cached);
      // Refresh in the background; a cached list is enough to start scanning immediately.
      void sync(session);
    })();
    return () => {
      cancelled = true;
    };
    // `sync` is intentionally omitted — it closes over `queue`, which changes every render, and
    // re-running this effect would re-download the manifest on every state update.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  // Every reconnect narrows the stale-manifest window, not just the ones a human asked for.
  useEffect(() => {
    if (!session) return;
    const onOnline = () => void sync(session);
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);

  function signOut() {
    stopCamera();
    clearSession();
    router.replace("/scan");
  }

  /**
   * Manual entry sends the **code**, never a reconstructed QR payload.
   *
   * The manifest carries a truncated HMAC, so a payload rebuilt from it fails the server's
   * signature check and a hand-typed ticket comes back as a forgery. `POST .../checkin` accepts
   * `{eventId, code}` for exactly this reason — the trust boundary for the fallback is that a
   * human read the code off a ticket.
   */
  async function submitManual(e: React.FormEvent) {
    e.preventDefault();
    const code = manualCode.trim().toUpperCase();
    if (!code) return;

    const ticket = manifest?.tickets.find((t) => t.code.toUpperCase() === code);

    if (!ticket) {
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        show({
          kind: "reject",
          title: "Not on the list",
          detail: `No ticket ${code} in the list on this device.`,
        });
        return;
      }
      // Online and unknown locally — the server can still resolve it, and its answer beats a
      // possibly-stale list. The path segment is unused for code lookups.
      const result = await queue.record({ ticketId: code, mode: "code", code });
      if (result.kind === "duplicate") {
        show({
          kind: "duplicate",
          name: code,
          at: result.alreadyCheckedInAt,
          by: result.by,
          local: false,
        });
      } else if (result.kind === "rejected") {
        show({ kind: "reject", title: "Do not admit", detail: rejectionCopy(result.reason) });
      } else if (result.kind === "confirmed") {
        show({ kind: "ok", name: code, tierName: "Checked in", code, pending: false });
      } else {
        show({
          kind: "reject",
          title: "Not on the list",
          detail: `No ticket ${code} in the list on this device.`,
        });
      }
      setManualCode("");
      return;
    }

    await admit(ticket, { mode: "code", code: ticket.code });
    setManualCode("");
  }

  if (!session) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <Loader2 aria-hidden="true" className="size-6 animate-spin text-[var(--ink-faint)]" />
      </main>
    );
  }

  return (
    <main className="flex min-h-dvh flex-col [padding-bottom:env(safe-area-inset-bottom)]">
      {/* ── Status bar: the two facts a volunteer needs at a glance ────────── */}
      <header className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-3 [padding-top:max(0.75rem,env(safe-area-inset-top))]">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">
            {manifest ? `${manifest.tickets.length} on the list` : "No list yet"}
          </p>
          <p className="text-xs text-[var(--ink-muted)]">
            {queue.online ? "Online" : "Offline"}
            {/* "all synced" is only true of a device that has something to sync. Saying it with
                no list downloaded reads as "ready" at the exact moment nothing works. */}
            {queue.pending > 0
              ? ` · ${queue.pending} waiting to sync`
              : manifest
                ? " · all synced"
                : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!queue.online ? (
            <CloudOff aria-hidden="true" className="size-4 text-warning" />
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void sync(session, "full")}
            disabled={syncing}
            aria-label="Re-download the attendee list"
          >
            <RefreshCw aria-hidden="true" className={syncing ? "size-4 animate-spin" : "size-4"} />
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={signOut}>
            Exit
          </Button>
        </div>
      </header>

      {/* ── Post-flush rejections ──────────────────────────────────────────────
          The unavoidable cost of verifying offline: this person was admitted against a list
          that was already out of date, and the server only said so when the queue drained.
          Nobody can un-admit them, so the one useful act left is to name them to staff. */}
      {queue.rejections.length > 0 ? (
        <section
          aria-live="polite"
          className="border-b border-critical/40 bg-critical/10 px-4 py-3"
        >
          <p className="text-sm font-semibold text-critical">
            Admitted on a ticket the server refused
          </p>
          <ul className="mt-2 space-y-2">
            {queue.rejections.slice(0, 4).map((r) => (
              <li key={r.id} className="flex items-start justify-between gap-3">
                <span className="min-w-0 text-xs">
                  <span className="font-semibold">{r.name ?? r.code ?? r.ticketId}</span>
                  {" — "}
                  {r.rejectedReason === "REFUNDED"
                    ? "ticket was refunded"
                    : r.rejectedReason === "WRONG_EVENT"
                      ? "ticket is for another event"
                      : "signature did not verify"}
                  {atTime(r.scannedAt) ? ` · let in at ${atTime(r.scannedAt)}` : null}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void queue.dismissRejection(r.id)}
                >
                  Got it
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* ── Viewfinder ─────────────────────────────────────────────────────── */}
      <section className="relative flex-1 overflow-hidden bg-black">
        <video
          ref={videoRef}
          className="size-full object-cover"
          muted
          playsInline
          aria-label="Camera viewfinder"
        />
        <canvas ref={canvasRef} className="hidden" />

        {!manifest ? (
          // Without a list every scan is refused, so this cannot be a footnote under a
          // "Start camera" button that implies otherwise. It takes the whole viewfinder and
          // offers the only action that helps.
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[var(--canvas)] px-6 text-center">
            <TriangleAlert aria-hidden="true" className="size-8 text-warning" />
            <p className="font-[family-name:var(--font-display)] text-lg font-bold">
              No attendee list on this device
            </p>
            <p className="max-w-xs text-sm text-[var(--ink-muted)]">
              {syncError ??
                "Download it while you have signal. After that, scanning keeps working with no connection."}
            </p>
            <Button type="button" onClick={() => void sync(session, "full")} disabled={syncing}>
              {syncing ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Downloading…
                </>
              ) : (
                "Download attendee list"
              )}
            </Button>
          </div>
        ) : cameraState.status !== "running" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-[var(--canvas)] px-6 text-center">
            {cameraState.status === "starting" ? (
              <Loader2 aria-hidden="true" className="size-6 animate-spin" />
            ) : (
              <>
                <p className="text-sm text-[var(--ink-muted)]">
                  {"message" in cameraState
                    ? cameraState.message
                    : "Point the camera at a ticket QR."}
                </p>
                <Button type="button" onClick={() => void startCamera()}>
                  Start camera
                </Button>
              </>
            )}
          </div>
        ) : (
          // A frame to aim at. Purely visual, so it is hidden from assistive tech.
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <div className="size-56 rounded-[var(--radius-xl)] border-2 border-white/70 sm:size-64" />
          </div>
        )}

        {/* ── The verdict. Deliberately the biggest thing on the screen. ───── */}
        {verdict ? (
          <div role="status" aria-live="assertive" className="absolute inset-x-0 bottom-0 p-4">
            {verdict.kind === "ok" ? (
              <div className="rounded-[var(--radius-lg)] border border-positive bg-positive/20 p-5 text-center backdrop-blur-sm">
                <CircleCheck aria-hidden="true" className="mx-auto size-8 text-positive" />
                <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                  Let them in
                </p>
                <p className="mt-1 text-lg font-semibold">{verdict.name}</p>
                <p className="numeric text-sm text-[var(--ink-muted)]">
                  {verdict.tierName} · {verdict.code}
                </p>
                {verdict.pending ? (
                  // Green means admitted. It does not mean recorded, and on a dead network the
                  // difference is real — so it is stated rather than implied by an icon.
                  <p className="mt-2 flex items-center justify-center gap-1.5 text-xs font-semibold text-warning">
                    <CloudOff aria-hidden="true" className="size-3.5" />
                    Saved on this phone · not yet synced
                  </p>
                ) : null}
              </div>
            ) : verdict.kind === "duplicate" ? (
              <div className="rounded-[var(--radius-lg)] border border-warning bg-warning/20 p-5 text-center backdrop-blur-sm">
                <TriangleAlert aria-hidden="true" className="mx-auto size-8 text-warning" />
                <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                  Already used
                </p>
                {/* The whole reason this state is not a generic error: a volunteer can settle
                    the dispute on the spot with a time and a name. */}
                <p className="mt-1 text-base font-semibold">
                  {atTime(verdict.at)
                    ? `Used at ${atTime(verdict.at)} by ${verdict.by}`
                    : `Already used by ${verdict.by}`}
                </p>
                <p className="mt-1 text-sm text-[var(--ink-muted)]">{verdict.name}</p>
                {verdict.local ? (
                  <p className="mt-2 text-xs text-[var(--ink-muted)]">
                    Recorded on this phone while offline.
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="rounded-[var(--radius-lg)] border border-critical bg-critical/20 p-5 text-center backdrop-blur-sm">
                <CircleX aria-hidden="true" className="mx-auto size-8 text-critical" />
                <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                  {verdict.title}
                </p>
                <p className="mt-1 text-sm text-[var(--ink-muted)]">{verdict.detail}</p>
              </div>
            )}
          </div>
        ) : null}
      </section>

      {/* ── Fallbacks ──────────────────────────────────────────────────────── */}
      <section className="space-y-3 border-t border-[var(--line)] p-4">
        <form onSubmit={submitManual} className="flex gap-2" aria-label="Check in by ticket code">
          <Input
            value={manualCode}
            onChange={(e) => setManualCode(e.target.value)}
            placeholder="EF-XXXXXX-01"
            aria-label="Ticket code"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            className="font-[family-name:var(--font-mono)]"
          />
          <Button type="submit" variant="outline" disabled={!manualCode.trim()}>
            Check in
          </Button>
        </form>

        {syncError && manifest ? (
          // Already stated over the viewfinder when there is no list; saying it twice buries
          // the one thing that matters.
          <p className="text-xs text-warning">{syncError}</p>
        ) : (
          <p className="text-xs text-[var(--ink-muted)]">
            A green badge means admitted. Check-ins sync when there is signal — the counter
            above shows any still waiting.
          </p>
        )}
      </section>
    </main>
  );
}

/**
 * How old the cached list is, in words an operator can act on.
 *
 * Shown on an UNKNOWN refusal because the age is usually the explanation: a list taken before
 * the last tickets sold cannot contain them, and nothing on the screen otherwise hints that the
 * phone — not the ticket — is the problem.
 */
function manifestAgeLabel(manifest: { cachedAt: string; tickets: unknown[] } | null): string {
  if (!manifest) return "This device has no list downloaded.";
  const mins = Math.floor((Date.now() - new Date(manifest.cachedAt).getTime()) / 60000);
  const n = manifest.tickets.length;
  if (mins < 60) return `This device's list has ${n} tickets, downloaded ${mins} min ago.`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `This device's list has ${n} tickets, downloaded ${hours}h ago.`;
  const days = Math.floor(hours / 24);
  return `This device's list has ${n} tickets and is ${days} day${days === 1 ? "" : "s"} old.`;
}

/** Named reasons, never "Error". Each one tells a volunteer something different to do. */
function rejectionCopy(reason: "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE"): string {
  if (reason === "REFUNDED") return "This ticket was refunded or cancelled.";
  if (reason === "WRONG_EVENT") return "This ticket is for a different event.";
  return "This code is not one of ours.";
}
