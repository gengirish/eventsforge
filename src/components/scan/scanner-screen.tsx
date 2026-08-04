"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, CircleX, CloudOff, Loader2, RefreshCw, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  loadManifest,
  saveManifest,
  verifyAgainstManifest,
  type CachedManifest,
} from "@/lib/scanner-store";
import { authHeaders, clearSession, loadSession, type ScannerSession } from "@/components/scan/session";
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
 * ── Verification is local; recording is queued ───────────────────────────────
 *
 * A scan is checked against the cached manifest — a lookup and a string comparison, no
 * network. The check-in is then written to IndexedDB and drained to the server whenever
 * possible. Neither step waits for the other, because a queue does not stop moving when the
 * wifi does.
 *
 * The consequence, stated plainly on screen: **the badge means "admitted", not "saved"**. The
 * pending counter is how the volunteer knows the difference, and it is always visible.
 */

type Verdict =
  | { kind: "ok"; name: string; tierName: string; code: string }
  | { kind: "duplicate"; name: string; at: string }
  | { kind: "reject"; title: string; detail: string };

const VERDICT_MS = 2600;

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

  const handlePayload = useCallback(
    async (payload: string) => {
      const now = Date.now();
      if (lastScan.current && lastScan.current.payload === payload && now - lastScan.current.at < 3000) {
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
        const detail =
          result.reason === "WRONG_KEY"
            ? "This ticket was issued for a different signing key. Re-download the list."
            : result.reason === "REVOKED"
              ? "This ticket was refunded or cancelled."
              : result.reason === "UNKNOWN"
                ? "Not on the list for this event."
                : "This code is not one of ours.";
        show({ kind: "reject", title: "Do not admit", detail });
        if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
        return;
      }

      await queue.record(result.ticket.id, payload);
      show({
        kind: "ok",
        name: result.ticket.name,
        tierName: result.ticket.tierName,
        code: result.ticket.code,
      });
      if (navigator.vibrate) navigator.vibrate(40);
    },
    [manifest, queue, show]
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
  const sync = useCallback(
    async (current: ScannerSession) => {
      setSyncing(true);
      setSyncError(null);
      try {
        const res = await fetch(`/api/events/${encodeURIComponent(current.eventId)}/manifest`, {
          headers: authHeaders(current),
        });
        const body = await res.json().catch(() => null);
        if (!res.ok || !body?.success) {
          setSyncError(body?.error ?? "Could not download the attendee list.");
          return;
        }
        await saveManifest(body.data);
        setManifest(await loadManifest(current.eventId));
      } catch {
        // Offline. Whatever is already cached stays usable, which is the entire point.
        setSyncError("No connection — using the list already on this device.");
      } finally {
        setSyncing(false);
      }
    },
    []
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
  }, [session, sync]);

  function signOut() {
    stopCamera();
    clearSession();
    router.replace("/scan");
  }

  async function submitManual(e: React.FormEvent) {
    e.preventDefault();
    const code = manualCode.trim().toUpperCase();
    if (!code || !manifest) return;
    const ticket = manifest.tickets.find((t) => t.code.toUpperCase() === code);
    if (!ticket) {
      show({ kind: "reject", title: "Not found", detail: `No ticket with code ${code}.` });
      return;
    }
    // Reconstruct the payload the server expects from data we already hold.
    await handlePayload(`${manifest.keyVersion}.${ticket.id}.${ticket.hmac}`);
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
            <CloudOff aria-hidden="true" className="size-4 text-[var(--warning)]" />
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void sync(session)}
            disabled={syncing}
            aria-label="Refresh the attendee list"
          >
            <RefreshCw aria-hidden="true" className={syncing ? "size-4 animate-spin" : "size-4"} />
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={signOut}>
            Exit
          </Button>
        </div>
      </header>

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
            <TriangleAlert aria-hidden="true" className="size-8 text-[var(--warning)]" />
            <p className="font-[family-name:var(--font-display)] text-lg font-bold">
              No attendee list on this device
            </p>
            <p className="max-w-xs text-sm text-[var(--ink-muted)]">
              {syncError ??
                "Download it while you have signal. After that, scanning keeps working with no connection."}
            </p>
            <Button type="button" onClick={() => void sync(session)} disabled={syncing}>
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
          <div
            role="status"
            aria-live="assertive"
            className="absolute inset-x-0 bottom-0 p-4"
          >
            <div
              className="rounded-[var(--radius-lg)] border p-5 text-center backdrop-blur-sm"
              style={{
                borderColor:
                  verdict.kind === "ok"
                    ? "var(--positive)"
                    : verdict.kind === "duplicate"
                      ? "var(--warning)"
                      : "var(--critical)",
                backgroundColor:
                  verdict.kind === "ok"
                    ? "color-mix(in oklch, var(--positive), transparent 82%)"
                    : verdict.kind === "duplicate"
                      ? "color-mix(in oklch, var(--warning), transparent 82%)"
                      : "color-mix(in oklch, var(--critical), transparent 82%)",
              }}
            >
              {verdict.kind === "ok" ? (
                <>
                  <CircleCheck aria-hidden="true" className="mx-auto size-8 text-[var(--positive)]" />
                  <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                    Let them in
                  </p>
                  <p className="mt-1 text-lg font-semibold">{verdict.name}</p>
                  <p className="numeric text-sm text-[var(--ink-muted)]">
                    {verdict.tierName} · {verdict.code}
                  </p>
                </>
              ) : verdict.kind === "duplicate" ? (
                <>
                  <TriangleAlert aria-hidden="true" className="mx-auto size-8 text-[var(--warning)]" />
                  <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                    Already scanned
                  </p>
                  <p className="mt-1 text-sm">
                    {verdict.name} came in at {verdict.at}
                  </p>
                </>
              ) : (
                <>
                  <CircleX aria-hidden="true" className="mx-auto size-8 text-[var(--critical)]" />
                  <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                    {verdict.title}
                  </p>
                  <p className="mt-1 text-sm text-[var(--ink-muted)]">{verdict.detail}</p>
                </>
              )}
            </div>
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
            // Code entry resolves against the cached list, so it is no more usable than the
            // camera without one. Disabled rather than silently answering "not found".
            disabled={!manifest}
            className="font-[family-name:var(--font-mono)]"
          />
          <Button type="submit" variant="outline" disabled={!manifest || !manualCode.trim()}>
            Check in
          </Button>
        </form>

        {syncError && manifest ? (
          // Already stated over the viewfinder when there is no list; saying it twice buries
          // the one thing that matters.
          <p className="text-xs text-[var(--warning)]">{syncError}</p>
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
