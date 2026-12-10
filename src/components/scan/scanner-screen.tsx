"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, RefreshCw } from "lucide-react";
import type { EventManifestDto, ManifestTicketDto } from "@/app/api/_dto";
import {
  applyDelta,
  deltaTruncated,
  nextDeltaSince,
  listQueue,
  loadManifest,
  markSynced,
  parseDeltaCheckIns,
  queueKind,
  saveManifest,
  type CachedManifest,
  type ManifestMealDto,
  type RedeemedMealRecord,
} from "@/lib/scanner-store";
import {
  ADMIT_RESUME_MS,
  createScanDebouncer,
  resolveLookupAnswer,
  resolveScan,
  resolveServerAnswer,
  scanKey,
  verdictPersistence,
  type ScanInput,
  type ScanVerdict,
} from "@/lib/scan-resolve";
import {
  authHeaders,
  clearSession,
  loadSession,
  type ScannerSession,
} from "@/components/scan/session";
import {
  loadScanMode,
  saveScanMode,
  SCAN_MODE_COPY,
  type ScanMode,
} from "@/components/scan/scan-mode";
import { ScanModeBar } from "@/components/scan/scan-mode-bar";
import { useCheckinQueue } from "@/components/scan/use-checkin-queue";
import { useQrCamera } from "@/components/scan/use-qr-camera";
import { cameraMayRun, loadCameraConsent, saveCameraConsent } from "@/components/scan/camera-consent";
import { CameraPanel } from "@/components/scan/camera-panel";
import { warmScannerPage } from "@/components/scan/offline-shell";
import { LastScanRow } from "@/components/scan/last-scan-row";
import { ManualEntryBar } from "@/components/scan/manual-entry-bar";
import { ScanProgress } from "@/components/scan/scan-progress";
import { ScannerTopBar } from "@/components/scan/scanner-top-bar";
import { ScanSheet, scanSheetOpen } from "@/components/scan/scan-sheet";
import { OrderPickerSheet } from "@/components/scan/order-picker-sheet";
import { VerdictCard } from "@/components/scan/verdict-card";
import { NameSearchSheet } from "@/components/scan/name-search-sheet";
import {
  manifestAgeLabel,
  verdictAnnouncement,
  verdictView,
  type VerdictBatch,
} from "@/components/scan/verdict-copy";
import {
  atTime,
  lastScanSummary,
  progressSummary,
  syncChip,
} from "@/components/scan/scanner-status";

/**
 * The door.
 *
 * Everything on this screen is subordinate to one question a volunteer answers dozens of times
 * an hour under time pressure: **does this person come in or not?** So the verdict is the
 * largest thing on the page, and it is a word before it is a colour. A green verdict clears itself
 * so the next person can be scanned without a tap; **every other verdict stays until a human taps
 * it** (F1), because a red or amber card that vanishes is one the operator may never have read.
 * What the verdict *is* is decided in `src/lib/scan-resolve.ts`, never here.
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
 *
 * ── Two jobs, and the screen always says which one it is doing ──────────────
 *
 * The same phone works a door and a food counter, and the two scans look identical: same QR
 * shape, same green badge, same sound. The mode is therefore explicit, persistent, and stated
 * in a band across the top — see `scan-mode.ts` for why an implicit "scan anything, work it
 * out" scanner is the wrong answer even though it would be easy. The failure being designed
 * against is an operator who believes they are admitting people while actually burning the
 * dinner coupons of everyone in the queue, and finding out when the food runs out.
 */

export function ScannerScreen({ eventId }: { eventId: string }) {
  const router = useRouter();
  const [session, setSession] = useState<ScannerSession | null>(null);
  /**
   * `null` until the stored choice has been read.
   *
   * Not defaulted to `"entry"` while loading: the screen would paint an Entry band, and an
   * operator at a food counter who scans in that frame has just checked somebody in. Nothing is
   * rendered until this is known — a spinner is a delay, and the wrong mode is a wrong record.
   */
  const [mode, setMode] = useState<ScanMode | null>(null);
  const [manifest, setManifest] = useState<CachedManifest | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  /**
   * The verdict on screen, with the moment it was shown (the card's "12 min ago" is measured from
   * it — a clock read during render is impure) and a sequence number, so a second green card in a
   * row remounts and its countdown starts again from full.
   */
  const [shown, setShown] = useState<{
    verdict: ScanVerdict;
    at: number;
    seq: number;
    batch: VerdictBatch | null;
  } | null>(null);
  const [exitOpen, setExitOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  /**
   * Where the keyboard focus was before a card covered the screen — usually the manual code field
   * — so it goes back there when the card clears instead of being dropped on <body>.
   */
  const returnFocus = useRef<HTMLElement | null>(null);
  const [lastScan, setLastScan] = useState<ReturnType<typeof lastScanSummary> | null>(null);
  const [manualCode, setManualCode] = useState("");
  /**
   * The operator has asked for the camera on this device — by tapping **Start camera** now, or on
   * an earlier visit (`camera-consent.ts`). `false` until the stored choice is read, so the first
   * render can never open the camera on a device that was never asked (U13).
   */
  const [cameraRequested, setCameraRequested] = useState(false);

  const queue = useCheckinQueue(session);
  // Lets the minute poll skip a tick while a sync is still out — on bad venue wifi a request can
  // hang far longer than a minute, and stacking them helps nobody.
  const syncInFlight = useRef(false);

  /*
   * The debounce lives in `scan-resolve.ts` with the rest of the timing policy. It slides — a QR
   * held in frame is one scan however long it is held — and it is fed even while a verdict is on
   * screen (`touch`), so the ticket just admitted cannot re-fire as "already in" the moment the
   * green card clears.
   */
  const debouncer = useRef(createScanDebouncer());
  /** A verdict is on screen. Camera sightings are ignored until it clears or is dismissed. */
  const showingRef = useRef(false);
  /**
   * Scans between `resolveScan` and their server answer. A count, not a flag: with a flag, the
   * first scan to finish cleared it while another was still waiting (review 2026-12-09).
   */
  const busyRef = useRef(0);
  /** An order-picker batch is running; it calls `dismiss()` first, so `showingRef` is false. */
  const batchingRef = useRef(false);
  /** Mirrors the two refs for rendering: the manual field says it is working and refuses Enter. */
  const [working, setWorking] = useState(false);
  const syncWorking = useCallback(() => setWorking(busyRef.current > 0 || batchingRef.current), []);

  const dismiss = useCallback(() => {
    showingRef.current = false;
    setShown(null);
  }, []);

  /**
   * Put a verdict on screen. How long it stays is `verdictPersistence()`'s decision, not this
   * component's: a green `admit` clears itself; **every other verdict stays until tapped** (F1).
   * The card runs that clock itself, from when it mounts — see `VerdictCard`.
   */
  const show = useCallback(
    (v: ScanVerdict, batch: VerdictBatch | null = null) => {
      // Only the first card of a run remembers the focus: a "Use this" from one card to the next
      // must still return to the field the operator started in.
      if (!showingRef.current && typeof document !== "undefined") {
        const active = document.activeElement;
        returnFocus.current = active instanceof HTMLElement && active !== document.body ? active : null;
      }
      showingRef.current = true;
      const at = Date.now();
      setShown((prev) => ({ verdict: v, at, seq: (prev?.seq ?? 0) + 1, batch }));
      setLastScan(lastScanSummary(v, new Date().toISOString()));
      // The green card's auto-clear runs in `VerdictCard`, started when it mounts (see there):
      // a timer started here lost most of its 2 s to rendering on a slow phone.
      if (typeof navigator !== "undefined" && navigator.vibrate) {
        navigator.vibrate(v.kind === "admit" ? 40 : v.kind === "order_match" ? 20 : [80, 60, 80]);
      }
    },
    []
  );

  /**
   * Switch what the next scan does.
   *
   * Three things happen, and the last two are the ones that would be forgotten:
   *
   * 1. The choice is persisted, so a reload at a busy counter does not silently flip back.
   * 2. **The verdict is cleared.** A green "Let them in" left hanging under a FOOD band is a
   *    screen that says two contradictory things, and the one an operator reads is the big one.
   * 3. **The scan debounce is reset.** Without this, the overwhelmingly common recovery from a
   *    wrong-mode card — switch mode, scan the same QR again immediately — is swallowed by the
   *    same-code guard, and the scanner looks frozen at exactly the moment the operator has just
   *    been told to try again.
   */
  const changeMode = useCallback(
    (next: ScanMode) => {
      setMode(next);
      saveScanMode(eventId, next);
      dismiss();
      debouncer.current.reset();
      setManualCode("");
    },
    [eventId, dismiss]
  );

  /**
   * One scan, camera or keyboard, from input to screen.
   *
   * **This function decides nothing.** `resolveScan()` decides from the manifest and this phone's
   * own queue; this performs the single side effect the verdict asks for — record an `admit`, or
   * ask the server about a typed code the list does not have — and hands the outcome to
   * `resolveServerAnswer()` / `resolveLookupAnswer()`, which decide what the screen says. The
   * latch is still the server's conditional UPDATE, reached through the queue's record-then-send.
   *
   * Returns the verdict shown (or `null` when the scan was swallowed), so the manual form can
   * keep a typo on screen for correcting.
   */
  const processScan = useCallback(
    async (input: ScanInput, opts: { silent?: boolean } = {}): Promise<ScanVerdict | null> => {
      // `mode` is never null once the screen renders — the guard below the effects holds the
      // whole UI back until it is read — but the camera callback is created before that and a
      // default here would be a silent guess about which latch to close.
      if (!mode) return null;

      const key = scanKey(input);
      const now = Date.now();
      // A camera sighting while anything is in front of the viewfinder is not a scan: a card, a
      // scan still waiting for its answer, a batch, or any sheet (search, exit, sync, history) —
      // a check-in behind a sheet showed its card underneath it, unseen and unannounced.
      if (
        input.source === "qr" &&
        (showingRef.current || busyRef.current > 0 || batchingRef.current || scanSheetOpen())
      ) {
        debouncer.current.touch(key, now);
        return null;
      }
      // A typed scan (Enter, "Use this", a name picked) waits its turn too: two scans in flight
      // put two cards on screen milliseconds apart, and the first was never read. The batch's own
      // calls are `silent` and run one at a time.
      if (input.source === "typed" && !opts.silent && (busyRef.current > 0 || batchingRef.current)) {
        return null;
      }
      if (!debouncer.current.accept(key, now)) return null;

      busyRef.current += 1;
      syncWorking();
      try {
        const local = session ? await listQueue(session.eventId) : [];
        const resolved = resolveScan(input, { manifest, queue: local, operator: session?.label }, mode);

        let shown: ScanVerdict = resolved;
        if (resolved.kind === "admit") {
          const answer =
            resolved.couponId !== null
              ? await queue.recordRedemption({
                  couponId: resolved.couponId,
                  ticketId: resolved.ticketId,
                  name: resolved.name,
                  ...resolved.send,
                })
              : await queue.record({ ticketId: resolved.ticketId, name: resolved.name, ...resolved.send });
          shown = resolveServerAnswer(resolved, answer);
        } else if (
          resolved.kind === "not_found" &&
          resolved.serverLookup &&
          resolved.input &&
          typeof navigator !== "undefined" &&
          navigator.onLine
        ) {
          // Online and unknown locally — the server can still resolve a ticket code, and its
          // answer beats a possibly-stale list. Unanswered, it was abandoned, not queued: nobody
          // is checked in behind the operator's back.
          const { verdict: answer, answered } = await queue.lookupCode(resolved.input);
          shown = resolveLookupAnswer(resolved, { answer, answered }, { queue: local, operator: session?.label });
        }
        // A batch from the order picker shows one card at the end, not one per person.
        if (!opts.silent) show(shown);
        return shown;
      } finally {
        busyRef.current -= 1;
        syncWorking();
      }
    },
    [mode, session, manifest, queue, show, syncWorking]
  );

  const handlePayload = useCallback(
    (payload: string) => void processScan({ source: "qr", payload }),
    [processScan]
  );

  // Runs once there is something to scan against AND the operator has asked for it on this
  // device (U13) — see `camera-consent.ts`. The hook then starts, pauses and resumes it itself.
  const cameraEnabled = cameraMayRun({
    hasList: manifest !== null,
    mode,
    mealCount: manifest?.meals?.length ?? 0,
    requested: cameraRequested,
  });
  const {
    videoRef,
    canvasRef,
    state: cameraState,
    start: startCamera,
    stop: stopCamera,
    torch,
    toggleTorch,
    canSwitch,
    switchCamera,
  } = useQrCamera(handlePayload, { enabled: cameraEnabled });

  // Remember the choice only once the camera really runs: a tap followed by "Block", or a laptop
  // with no camera, must not turn every later reload into the same refusal.
  useEffect(() => {
    if (cameraState.status === "running") saveCameraConsent();
  }, [cameraState.status]);

  // Put the focus back where it was once the card is gone (see `returnFocus`).
  useEffect(() => {
    if (shown !== null) return;
    const el = returnFocus.current;
    returnFocus.current = null;
    if (el?.isConnected) el.focus({ preventScroll: true });
  }, [shown]);

  // ── Session ───────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    // Deferred rather than set inline: `loadSession()` reads localStorage, which cannot run
    // during render without a hydration mismatch, and setting state synchronously in the
    // commit cascades a second render before the first has painted.
    void (async () => {
      const s = loadSession();
      if (!s || s.eventId !== eventId) {
        // Carry the event over, so the sign-in form opens with it filled in and only the PIN
        // left to type. Dropping it here is what made the organizer's scanner link land on an
        // empty Event ID field (QA P2-5).
        router.replace(`/scan?event=${encodeURIComponent(eventId)}`);
        return;
      }
      if (!cancelled) {
        setSession(s);
        // So a reload with no signal reopens this screen rather than `/offline`.
        void warmScannerPage(eventId);
        // Read in the same tick as the session, and before anything paints. A phone that was
        // working the food counter and got its tab evicted comes back to the food counter.
        setMode(loadScanMode(eventId) ?? "entry");
        // Same tick: a device that started the camera before goes straight to the viewfinder.
        setCameraRequested(loadCameraConsent());
      }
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
    // Deduplicated by coupon id rather than concatenated: whether meals ride on the head page
    // only or repeat on every page is the manifest route's choice, and a scanner that doubles
    // its coupon list because the server was generous is a scanner whose "N on the list" lies.
    const meals = new Map<string, ManifestMealDto>();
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
      // `?? []` despite the DTO making `meals` required: an installed PWA runs a cached shell
      // against whatever deployment is live, so the field can genuinely be missing at runtime.
      for (const coupon of data.meals ?? []) meals.set(coupon.couponId, coupon);
      cursor = data.nextCursor;
      if (!cursor) break;
    }

    if (!head) throw new Error("Could not download the attendee list.");
    await saveManifest({ ...head, tickets, meals: [...meals.values()], nextCursor: null });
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
  const deltaSync = useCallback(async (current: ScannerSession, since: string): Promise<"applied" | "truncated"> => {
    const res = await fetch(
      `/api/events/${encodeURIComponent(current.eventId)}/manifest/delta?since=${encodeURIComponent(since)}`,
      { headers: authHeaders(current) }
    );
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.success) return "applied";
    const revoked: { id: string }[] = body.data?.revoked ?? [];
    const renamed: ManifestTicketDto[] = body.data?.renamed ?? [];
    const added: ManifestTicketDto[] = body.data?.added ?? [];
    // `mealsAdded` mirrors `added`+`renamed` for coupons — newly issued ones, and ones whose
    // name snapshot went stale when their ticket changed hands. Both are upserts by `couponId`.
    const mealsAdded: ManifestMealDto[] = body.data?.mealsAdded ?? body.data?.meals ?? [];
    const redeemed = parseRedemptions(body.data?.redeemed);
    // Check-ins from every scanner since the list was cut (docs/scanner/PROPOSAL-progress.md §A).
    // Evidence for amber and for the event-wide progress count — never a check-in.
    const checkedIn = parseDeltaCheckIns(body.data?.checkedIn);
    // Raw lists, before parsing drops anything: the cap is on what the route sent.
    const raw = (k: string): unknown[] => (Array.isArray(body.data?.[k]) ? body.data[k] : []);
    if (deltaTruncated(["revoked", "renamed", "added", "mealsAdded", "redeemed", "checkedIn"].map(raw))) {
      // Rows past the cap were left behind; advancing would lose them. Take the whole list.
      return "truncated";
    }
    const cutAt = typeof body.data?.issuedAt === "string" ? body.data.issuedAt : undefined;

    if (
      revoked.length ||
      renamed.length ||
      added.length ||
      mealsAdded.length ||
      redeemed.length ||
      checkedIn.length
    ) {
      // Additions and renames are both upserts by id, so they merge in the same call.
      await applyDelta(
        current.eventId,
        [...added, ...renamed],
        revoked.map((r) => r.id),
        { added: mealsAdded, redeemed },
        checkedIn,
        cutAt
      );
    } else {
      await markSynced(current.eventId, cutAt);
    }
    return "applied";
  }, []);

  const sync = useCallback(
    async (current: ScannerSession, mode: "auto" | "full" = "auto") => {
      syncInFlight.current = true;
      setSyncing(true);
      // The previous error is cleared on success, not here: clearing it up front made the chip
      // read "Synced" for as long as a doomed request hung, every time the poll fired.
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
          // From the last delta's cut, less an overlap — not from the download for ever, which
          // re-sent every check-in of the shift on every poll and lost rows past the cap.
          if ((await deltaSync(current, nextDeltaSince(cached))) === "truncated") {
            await fullSync(current);
          }
        }
        setManifest(await loadManifest(current.eventId));
        setSyncError(null);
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
        syncInFlight.current = false;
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

  /*
   * A delta every minute while the screen is visible and the browser reports a network. Before
   * the manifest carried check-ins, a delta only narrowed the refund window and reconnecting was
   * enough; now it is also what moves the event-wide progress bar and teaches this phone about
   * other gates' admissions, and a door with steady signal never fires "online". One small request
   * per phone per minute, and only during a shift — a hidden tab does nothing.
   */
  useEffect(() => {
    if (!session) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible" && navigator.onLine && !syncInFlight.current) {
        void sync(session);
      }
    }, DELTA_POLL_MS);
    return () => window.clearInterval(id);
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

  /**
   * Check in the people ticked in the order picker, one code at a time, through `processScan()` —
   * the same resolver and latch as a typed ticket code. One card at the end: the first refusal if
   * there was one (it needs reading), otherwise the last green, each saying how the batch went.
   */
  async function checkInBatch(reference: string, codes: string[]) {
    batchingRef.current = true;
    syncWorking();
    dismiss();
    const results: ScanVerdict[] = [];
    try {
      for (const code of codes) {
        const v = await processScan({ source: "typed", text: code }, { silent: true });
        if (v) results.push(v);
      }
    } finally {
      batchingRef.current = false;
      syncWorking();
    }
    const firstRefusal = results.find((v) => v.kind !== "admit");
    const chosen = firstRefusal ?? results[results.length - 1];
    if (!chosen) return;
    show(chosen, {
      reference,
      admitted: results.filter((v) => v.kind === "admit").length,
      total: codes.length,
    });
  }

  // The Exit button sits where a thumb rests, and signing out costs the volunteer the PIN — so it
  // asks first, in a sheet rather than `window.confirm` (which some installed PWAs suppress).
  function signOut() {
    setExitOpen(false);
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
   * human read the code off a ticket. Normalisation (case, spaces, a missing `EF-`) and order
   * codes are `resolveScan()`'s job.
   */
  async function submitManual(e: React.FormEvent) {
    e.preventDefault();
    const text = manualCode.trim();
    if (!text) return;
    const shown = await processScan({ source: "typed", text });
    // A code that matched nothing stays in the box, so a one-character typo is fixed rather than
    // retyped.
    if (shown && shown.kind !== "not_found") setManualCode("");
  }

  // Nothing paints until *both* the credential and the mode are known. Waiting on the mode is
  // the unobvious half: a viewfinder that renders before it, in whichever mode was hardcoded as
  // the placeholder, is a viewfinder somebody can scan into.
  if (!session || !mode) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <Loader2 aria-hidden="true" className="size-6 animate-spin text-[var(--ink-faint)]" />
      </main>
    );
  }

  const copy = SCAN_MODE_COPY[mode];
  // `meals` is optional on a record cached by an older build — defaulted once, here,
  // rather than at each of the places the count is read.
  const mealCount = manifest?.meals?.length ?? 0;
  const chip = syncChip({
    online: queue.online,
    pending: queue.pending,
    hasList: Boolean(manifest),
    // The last list refresh failed while the browser claimed to be online: wifi with no internet.
    unreachable: syncError !== null,
  });
  const progress = manifest ? progressSummary({ mode, manifest, queue: queue.entries }) : null;
  const current = shown?.verdict ?? null;
  const cardVerdict = current && current.kind !== "order_match" ? current : null;
  const view =
    shown && cardVerdict
      ? verdictView(cardVerdict, { manifest, eventTitle: session.eventTitle || null, now: shown.at })
      : null;
  // What the always-mounted live region says. Empty between cards, so the same sentence twice in
  // a row (two people called Asha Rao) is still a change and is still read out.
  const announcement = view ? verdictAnnouncement(view, shown?.batch ?? null) : "";

  return (
    <main className="flex min-h-dvh flex-col bg-scan-canvas text-scan-ink">
      {/* The verdict, for screen readers: one region that is ALWAYS in the page and changes text.
          A region that mounts already filled (as the card does, per scan) is often never read. */}
      <div aria-live="assertive" aria-atomic="true" data-testid="verdict-announcer" className="sr-only">
        {announcement}
      </div>

      {/* Everything a full-screen card covers is inert while it is up, so Tab cannot reach it. */}
      <div className="contents" inert={view !== null}>
      <ScannerTopBar
        eventTitle={session.eventTitle || "Door scanner"}
        roleLine={`${copy.role}${session.label ? ` · ${session.label}` : ""}`}
        chip={chip}
        onExit={() => setExitOpen(true)}
        sheet={{
          listSummary: manifestAgeLabel(manifest, mode),
          pending: queue.pending,
          online: queue.online,
          lastError: queue.lastError,
          syncError,
          syncing,
          draining: queue.draining,
          onSyncNow: () => void queue.drain(),
          onRedownload: () => void sync(session, "full"),
        }}
      />

      <ScanProgress summary={progress} />

      {/* ── Sync trouble. "1 waiting to sync" on its own, indefinitely, is how a stuck queue
          looked like a healthy one (QA, 06/12/2026). When the last drain left entries behind
          for a reason, the reason is said out loud and a retry is one tap away. Retries also
          happen on their own — the button is for the operator who has just fixed the wifi. */}
      {queue.lastError && queue.pending > 0 ? (
        <div className="mx-4 mb-3 flex items-center justify-between gap-3 rounded-[14px] border border-verdict-repeat/40 bg-status-wait-bg px-3 py-2">
          <p role="alert" data-testid="sync-error" className="min-w-0 text-[13px] font-semibold text-status-wait-ink">
            Couldn&apos;t sync {queue.pending} check-in{queue.pending === 1 ? "" : "s"} —{" "}
            {queue.lastError}. Retrying automatically.
          </p>
          <button
            type="button"
            onClick={() => void queue.drain()}
            disabled={queue.draining || !queue.online}
            className="flex min-h-11 shrink-0 items-center gap-1.5 rounded-[10px] border border-scan-line bg-scan-surface px-3 text-[14px] font-semibold disabled:opacity-50"
          >
            {queue.draining ? (
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <RefreshCw aria-hidden="true" className="size-4" />
            )}
            Sync now
          </button>
        </div>
      ) : null}

      {/* ── What the next scan will do. Always visible, above the camera. ──── */}
      <ScanModeBar mode={mode} onChange={changeMode} />

      {/* ── Post-flush rejections ──────────────────────────────────────────────
          The unavoidable cost of verifying offline: this person was admitted against a list
          that was already out of date, and the server only said so when the queue drained.
          Nobody can un-admit them, so the one useful act left is to name them to staff. */}
      {queue.rejections.length > 0 ? (
        <section
          aria-live="polite"
          className="mx-4 mt-3 rounded-[14px] border border-verdict-refuse/60 bg-status-off-bg px-3 py-2"
        >
          <p className="text-[15px] font-semibold text-status-off-ink">
            {/* Named for what actually happened, per entry kind. "Admitted" over a list that is
                really meals handed out sends staff looking for people who never came in. */}
            {queue.rejections.every((r) => queueKind(r) === "meal")
              ? "Meals handed over on coupons the server refused"
              : queue.rejections.some((r) => queueKind(r) === "meal")
                ? "Let through on tickets and coupons the server refused"
                : "Admitted on a ticket the server refused"}
          </p>
          <ul className="mt-1 divide-y divide-scan-line">
            {queue.rejections.slice(0, 4).map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-3 py-1">
                {/* 15 px: who to go and find is the instruction here, not a footnote. */}
                <span className="min-w-0 text-[15px]">
                  <span className="font-semibold">{r.name ?? r.code ?? r.ticketId}</span>
                  {queueKind(r) === "meal" ? " (meal)" : null}
                  {" — "}
                  {r.rejectedReason === "REFUNDED"
                    ? "ticket was refunded"
                    : r.rejectedReason === "WRONG_EVENT"
                      ? queueKind(r) === "meal"
                        ? "coupon is for another event"
                        : "ticket is for another event"
                      : "signature did not verify"}
                  {atTime(r.scannedAt)
                    ? ` · ${queueKind(r) === "meal" ? "served" : "let in"} at ${atTime(r.scannedAt)}`
                    : null}
                </span>
                <button
                  type="button"
                  onClick={() => void queue.dismissRejection(r.id)}
                  className="min-h-11 shrink-0 rounded-[10px] px-3 text-[14px] font-semibold text-scan-link"
                >
                  Got it
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <CameraPanel
        mode={mode}
        videoRef={videoRef}
        canvasRef={canvasRef}
        camera={cameraState}
        hasList={Boolean(manifest)}
        mealCount={mealCount}
        listAge={manifestAgeLabel(manifest, "food")}
        syncing={syncing}
        syncError={syncError}
        onDownload={() => void sync(session, "full")}
        cameraRequested={cameraRequested}
        // Flips `enabled`; the hook's own effect makes the one `getUserMedia` call, so there is a
        // single start path and the busy/sheet/card gates in `processScan` apply unchanged.
        onStartCamera={() => setCameraRequested(true)}
        onRetryCamera={() => void startCamera()}
        torch={torch}
        onToggleTorch={() => void toggleTorch()}
        canSwitch={canSwitch}
        onSwitchCamera={() => void switchCamera()}
      />

      <LastScanRow eventId={eventId} last={lastScan} />

      <ManualEntryBar
        mode={mode}
        value={manualCode}
        onChange={setManualCode}
        onSubmit={submitManual}
        busy={working}
        onSearch={manifest ? () => setSearchOpen(true) : undefined}
      />
      </div>

      {/* ── The verdict. Deliberately the biggest thing on the screen. ───── */}
      {!shown || !current ? null : current.kind === "order_match" ? (
        <OrderPickerSheet
          key={shown.seq}
          verdict={current}
          onCancel={dismiss}
          onConfirm={(codes) => void checkInBatch(current.reference, codes)}
        />
      ) : !view ? null : (
        <VerdictCard
          key={shown.seq}
          view={view}
          modeLabel={SCAN_MODE_COPY[current.mode].label}
          operator={session.label || null}
          progress={progress ? `${progress.done} of ${progress.total} in` : null}
          batch={shown.batch}
          resumeMs={verdictPersistence(current, { admitResumeMs: ADMIT_RESUME_MS }).autoDismissMs}
          onDismiss={dismiss}
          onAction={(action) => {
            if (action.kind === "switch_mode") changeMode(action.to);
            else {
              dismiss();
              void sync(session, "full");
            }
          }}
          onUseSuggestion={(code) => {
            setManualCode("");
            void processScan({ source: "typed", text: code });
          }}
          onSearch={() => {
            dismiss();
            setSearchOpen(true);
          }}
        />
      )}

      <NameSearchSheet
        open={searchOpen}
        onOpenChange={setSearchOpen}
        mode={mode}
        manifest={manifest}
        queue={queue.entries}
        onPick={(code) => {
          setSearchOpen(false);
          setManualCode("");
          // The same path as typing the code: the resolver decides, the queue records.
          void processScan({ source: "typed", text: code });
        }}
      />

      <ScanSheet
        open={exitOpen}
        onOpenChange={setExitOpen}
        title="Exit the scanner?"
        description="You will need the PIN to sign back in. Scans waiting to sync stay on this phone."
      >
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={signOut}
            className="min-h-12 w-full rounded-[14px] bg-verdict-refuse text-[17px] font-bold text-verdict-refuse-ink"
          >
            Exit and sign out
          </button>
          <button
            type="button"
            onClick={() => setExitOpen(false)}
            className="min-h-12 w-full rounded-[14px] border-2 border-scan-line text-[17px] font-bold"
          >
            Keep scanning
          </button>
        </div>
      </ScanSheet>
    </main>
  );
}

/** How often a visible scanner asks for a delta. See the effect that uses it. */
const DELTA_POLL_MS = 60_000;

/**
 * Read the delta's redemption list without being brittle about its exact spelling.
 *
 * The manifest routes are another agent's file and this list is the newest thing in them. A
 * shape this scanner does not recognise must degrade to *"this phone has not been told about
 * redemptions elsewhere"* — which is the pre-existing behaviour and is safe, because the server
 * is still the arbiter and answers 409 — and must never throw. A parse error here is a food
 * counter that goes blank on reconnect, which is the one moment it was least likely to be
 * tested.
 */
function parseRedemptions(input: unknown): RedeemedMealRecord[] {
  if (!Array.isArray(input)) return [];
  const out: RedeemedMealRecord[] = [];
  for (const raw of input) {
    if (typeof raw === "string") {
      out.push({ couponId: raw, at: null, by: "another scanner" });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const couponId = row.couponId ?? row.id;
    if (typeof couponId !== "string" || !couponId) continue;
    const at = row.redeemedAt ?? row.at;
    const by = row.by ?? row.redeemedBy;
    out.push({
      couponId,
      at: typeof at === "string" ? at : null,
      by: typeof by === "string" && by ? by : "another scanner",
    });
  }
  return out;
}
