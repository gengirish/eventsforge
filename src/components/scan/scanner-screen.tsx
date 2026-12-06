"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CircleCheck,
  CircleX,
  CloudOff,
  Loader2,
  RefreshCw,
  Repeat,
  TriangleAlert,
  UtensilsCrossed,
} from "lucide-react";
import type { EventManifestDto, ManifestTicketDto } from "@/app/api/_dto";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  applyDelta,
  loadManifest,
  queueKind,
  saveManifest,
  verifyAgainstManifest,
  verifyMealAgainstManifest,
  type CachedManifest,
  type ManifestMealDto,
  type QueuedCheckin,
  type RedeemedMealRecord,
  type ScanRefusal,
} from "@/lib/scanner-store";
import { localDuplicateEvidence } from "@/components/scan/checkin-sync";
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
import { HelpLink } from "@/components/help/help-link";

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

type Verdict =
  | { kind: "ok"; mode: ScanMode; name: string; tierName: string; code: string; pending: boolean }
  | {
      kind: "duplicate";
      mode: ScanMode;
      name: string;
      at: string | null;
      by: string;
      /** The evidence is this phone's own queue, not a server answer. */
      local: boolean;
      /** …and that queue entry has not reached the server yet. */
      unsynced?: boolean;
    }
  /**
   * The right code, the wrong scanner. Kept apart from `reject` because it is neither red nor
   * an accusation: nothing is wrong with the ticket, the *phone* is in the other mode. Rendering
   * it as "Do not admit" would turn an operator's slip into a turned-away attendee, which is the
   * exact mistake the refusal reasons exist to prevent.
   */
  | { kind: "wrongType"; scanned: ScanMode; switchTo: ScanMode }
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
   * Switch what the next scan does.
   *
   * Three things happen, and the last two are the ones that would be forgotten:
   *
   * 1. The choice is persisted, so a reload at a busy counter does not silently flip back.
   * 2. **The verdict is cleared.** A green "Let them in" left hanging under a FOOD band is a
   *    screen that says two contradictory things, and the one an operator reads is the big one.
   * 3. **The scan debounce is reset.** Without this, the overwhelmingly common recovery from a
   *    `WRONG_TYPE` — switch mode, scan the same QR again immediately — is swallowed by the
   *    three-second same-payload guard, and the scanner looks frozen at exactly the moment the
   *    operator has just been told to try again.
   */
  const changeMode = useCallback(
    (next: ScanMode) => {
      setMode(next);
      saveScanMode(eventId, next);
      setVerdict(null);
      if (verdictTimer.current) window.clearTimeout(verdictTimer.current);
      lastScan.current = null;
      setManualCode("");
    },
    [eventId]
  );

  /** The amber card from this phone's own record. No queue entry is written for it. */
  const showLocalDuplicate = useCallback(
    (mode: ScanMode, name: string, seen: QueuedCheckin) => {
      const evidence = localDuplicateEvidence(seen, session?.label);
      show({
        kind: "duplicate",
        mode,
        name,
        at: evidence.at,
        by: evidence.by,
        local: true,
        unsynced: evidence.unsynced,
      });
      if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
    },
    [session, show]
  );

  /**
   * Turn a verified ticket into a check-in and a screen.
   *
   * **This device's own record is consulted first, online or offline.** If this phone already
   * recorded this ticket, the person is standing here a second time and no round trip can
   * change that. It used to run only offline, on the theory that online the server's 409 would
   * arrive inside the 900 ms window — and in production it never did (a round trip measured
   * over two seconds), so a rescan timed out to green every time: QA, 06/12/2026, one code typed
   * twice, "Let them in" twice. The server's 409 still covers what this phone cannot know — a
   * check-in at another door — whenever it answers in time, and the drain is the arbiter either
   * way.
   */
  const admit = useCallback(
    async (ticket: ManifestTicketDto, input: { mode: "qr" | "code"; qr?: string; code?: string }) => {
      const seen = await queue.localDuplicate(ticket.id, ticket.code);
      if (seen) {
        showLocalDuplicate("entry", ticket.name, seen);
        return;
      }

      const result = await queue.record({ ticketId: ticket.id, name: ticket.name, ...input });

      if (result.kind === "duplicate") {
        show({
          kind: "duplicate",
          mode: "entry",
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
        mode: "entry",
        name: ticket.name,
        tierName: ticket.tierName,
        code: ticket.code,
        pending: result.kind === "queued",
      });
      if (navigator.vibrate) navigator.vibrate(40);
    },
    [queue, show, showLocalDuplicate]
  );

  /**
   * The food counter's half of `admit`, and a deliberate mirror of it.
   *
   * Same order, same evidence: this device's own memory first, online or offline (the only
   * thing that stops the same coupon collecting two dinners on a slow connection), then the
   * queue, then the server's 409 if it answers inside the window. The amber card carries *when*
   * and *by whom* for the same reason it does at a door — "collected at 19:42 by Priya" ends an
   * argument and "Error" ends it by handing over another plate. The meal ledger is keyed on the
   * coupon and stays independent of the door's: a checked-in ticket is not a collected meal.
   */
  const serve = useCallback(
    async (
      coupon: ManifestMealDto,
      input: { mode: "qr" | "code"; qr?: string; code?: string }
    ) => {
      const seen = await queue.localRedemption(coupon.couponId);
      if (seen) {
        showLocalDuplicate("food", coupon.name, seen);
        return;
      }

      const result = await queue.recordRedemption({
        couponId: coupon.couponId,
        ticketId: coupon.ticketId,
        name: coupon.name,
        ...input,
      });

      if (result.kind === "duplicate") {
        show({
          kind: "duplicate",
          mode: "food",
          name: coupon.name,
          at: result.alreadyCheckedInAt,
          by: result.by,
          local: false,
        });
        if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
        return;
      }

      if (result.kind === "rejected") {
        show({
          kind: "reject",
          title: "Do not hand one over",
          detail: rejectionCopy(result.reason, "food"),
        });
        if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
        return;
      }

      show({
        kind: "ok",
        mode: "food",
        name: coupon.name,
        tierName: "Meal",
        code: coupon.code,
        pending: result.kind === "queued",
      });
      if (navigator.vibrate) navigator.vibrate(40);
    },
    [queue, show, showLocalDuplicate]
  );

  /**
   * Render a refusal, in the words that tell an operator what to do about *this* one.
   *
   * The reasons are kept apart all the way from `scanner-store.ts` to here on purpose: they
   * differ in who made the mistake and what fixes it. `WRONG_KEY` is "re-download"; `UNKNOWN`
   * is "your list is old, do not turn anyone away"; `BAD_SIGNATURE` is a forgery; `WRONG_TYPE`
   * is "this phone is in the other mode". Collapsing any pair of them into "Error" is how a
   * volunteer ends up waving a queue through or turning away someone holding a valid ticket.
   */
  const showRefusal = useCallback(
    (reason: ScanRefusal, current: ScanMode) => {
      if (navigator.vibrate) navigator.vibrate([80, 60, 80]);

      /*
       * WRONG_TYPE is not red and does not say "do not admit". Nothing is wrong with what was
       * scanned — the *scanner* is in the other mode — so it gets its own card that names the
       * mode to switch to. Showing this as a refusal would train staff to turn people away for
       * their own mis-set phone.
       */
      if (reason === "WRONG_TYPE") {
        show({
          kind: "wrongType",
          scanned: current === "entry" ? "food" : "entry",
          switchTo: current === "entry" ? "food" : "entry",
        });
        return;
      }

      /*
       * UNKNOWN is not the attendee's fault and must not be phrased as if it were.
       *
       * It means "this is not in the copy of the list on THIS PHONE" — which is at least as
       * likely to be a stale cache as a bad ticket. On 2026-08-08 it was entirely the cache: a
       * manifest taken during a test four days early held 2 of 51 tickets, and the door read
       * "Do not admit — Not on the list for this event" to 96% of the event. A volunteer
       * following that copy turns away people holding valid tickets, confidently.
       *
       * So UNKNOWN gets its own title and tells the operator to refresh, with the age of the
       * list they are trusting. Every other reason is still a straight refusal.
       */
      if (reason === "UNKNOWN") {
        show({
          kind: "reject",
          title: "Not on this device's list",
          detail: `${manifestAgeLabel(manifest, current)} Tap Refresh list, then scan again. Do not turn anyone away on this screen alone.`,
        });
        return;
      }

      const meal = current === "food";
      const detail =
        reason === "WRONG_KEY"
          ? `This ${meal ? "coupon" : "ticket"} was issued under a different signing key. Re-download the list.`
          : reason === "REVOKED"
            ? meal
              ? "The ticket this meal belongs to was refunded or cancelled."
              : "This ticket was refunded or cancelled."
            : "This code is not one of ours.";
      show({ kind: "reject", title: meal ? "Do not hand one over" : "Do not admit", detail });
    },
    [manifest, show]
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

      // `mode` is never null once the screen renders — the guard below the effects holds the
      // whole UI back until it is read — but the camera callback is created before that and a
      // default here would be a silent guess about which latch to close.
      if (!mode) return;

      if (mode === "food") {
        const result = verifyMealAgainstManifest(payload, manifest);
        if (result.ok) {
          await serve(result.coupon, { mode: "qr", qr: payload });
          return;
        }
        if (result.reason === "ALREADY_REDEEMED") {
          // Known from the manifest delta rather than from this device's own queue: another
          // counter served this one. Same card either way — the operator does not care which
          // phone recorded it, only that it is gone and who has it.
          show({
            kind: "duplicate",
            mode: "food",
            name: result.coupon.name,
            at: result.at,
            by: result.by,
            local: false,
          });
          if (navigator.vibrate) navigator.vibrate([80, 60, 80]);
          return;
        }
        showRefusal(result.reason, "food");
        return;
      }

      const result = verifyAgainstManifest(payload, manifest);
      if (!result.ok) {
        showRefusal(result.reason, "entry");
        return;
      }

      await admit(result.ticket, { mode: "qr", qr: payload });
    },
    [manifest, mode, show, showRefusal, admit, serve]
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
        // Carry the event over, so the sign-in form opens with it filled in and only the PIN
        // left to type. Dropping it here is what made the organizer's scanner link land on an
        // empty Event ID field (QA P2-5).
        router.replace(`/scan?event=${encodeURIComponent(eventId)}`);
        return;
      }
      if (!cancelled) {
        setSession(s);
        // Read in the same tick as the session, and before anything paints. A phone that was
        // working the food counter and got its tab evicted comes back to the food counter.
        setMode(loadScanMode(eventId) ?? "entry");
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
    // `mealsAdded` mirrors `added`+`renamed` for coupons — newly issued ones, and ones whose
    // name snapshot went stale when their ticket changed hands. Both are upserts by `couponId`.
    const mealsAdded: ManifestMealDto[] = body.data?.mealsAdded ?? body.data?.meals ?? [];
    const redeemed = parseRedemptions(body.data?.redeemed);

    if (revoked.length || renamed.length || added.length || mealsAdded.length || redeemed.length) {
      // Additions and renames are both upserts by id, so they merge in the same call.
      await applyDelta(
        current.eventId,
        [...added, ...renamed],
        revoked.map((r) => r.id),
        { added: mealsAdded, redeemed }
      );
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

    /*
     * Food mode resolves against the *coupon* list, and stops there.
     *
     * There is deliberately no server fallback for an unknown coupon code the way there is for
     * a ticket: a coupon code the manifest does not know is either a stale list or a ticket code
     * typed into the wrong box, and POSTing a bare string to the redeem endpoint to find out
     * turns a typo into a redemption attempt. A ticket code typed here is caught explicitly,
     * because "no such coupon" would send an operator hunting for a printing problem that does
     * not exist.
     */
    if (mode === "food") {
      const coupon = manifest?.meals?.find((m) => m.code.toUpperCase() === code);
      if (coupon) {
        await serve(coupon, { mode: "code", code: coupon.code });
        setManualCode("");
        return;
      }
      const asTicket = manifest?.tickets.find((t) => t.code.toUpperCase() === code);
      if (asTicket) {
        showRefusal("WRONG_TYPE", "food");
      } else {
        show({
          kind: "reject",
          title: "Not on this device's list",
          detail: `No meal coupon ${code} on this device. ${manifestAgeLabel(manifest, "food")} Tap Refresh list, then try again.`,
        });
      }
      setManualCode("");
      return;
    }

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
      // Typed on this phone before, while the list did not know it either? The entry was stored
      // under the code (`ticketId = code`), so the repeat is answered from that, with no post.
      const seen = await queue.localDuplicate(code);
      if (seen) {
        showLocalDuplicate("entry", code, seen);
        setManualCode("");
        return;
      }

      // Online and unknown locally — the server can still resolve it, and its answer beats a
      // possibly-stale list. The path segment is unused for code lookups.
      const { verdict: result, answered } = await queue.lookupCode(code);
      if (!answered) {
        // Nothing local to show green on, and no answer: the entry was marked failed inside
        // `lookupCode`, so a background drain will not check this person in later.
        show({
          kind: "reject",
          title: "Couldn't check this code",
          detail: `${code} is not on this device's list and the server did not answer. They have not been checked in. Tap Refresh list, then try again.`,
        });
        setManualCode("");
        return;
      }
      if (result.kind === "duplicate") {
        show({
          kind: "duplicate",
          mode: "entry",
          name: code,
          at: result.alreadyCheckedInAt,
          by: result.by,
          local: false,
        });
      } else if (result.kind === "rejected") {
        show({ kind: "reject", title: "Do not admit", detail: rejectionCopy(result.reason) });
      } else if (result.kind === "confirmed") {
        show({ kind: "ok", mode: "entry", name: code, tierName: "Checked in", code, pending: false });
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
  // rather than at each of the four places the count is read.
  const mealCount = manifest?.meals?.length ?? 0;

  return (
    <main className="flex min-h-dvh flex-col [padding-bottom:env(safe-area-inset-bottom)]">
      {/* ── Status bar: the two facts a volunteer needs at a glance ────────── */}
      <header className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-3 [padding-top:max(0.75rem,env(safe-area-inset-top))]">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">
            {/* Counts what *this mode* will scan. A coupon counter told "412 on the list" while
                holding 60 meal coupons is being given a number for somebody else's job. */}
            {!manifest
              ? "No list yet"
              : mode === "food"
                ? `${mealCount} meal coupon${mealCount === 1 ? "" : "s"} on the list`
                : `${manifest.tickets.length} on the list`}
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
            {/* Served *from this phone*, never "meals left". This device does not know what the
                counter across the hall has handed out, and a remaining figure that ignores them
                is a figure someone stops serving on. */}
            {mode === "food" && queue.mealsServed > 0
              ? ` · ${queue.mealsServed} served from this phone`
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

      {/* ── Sync trouble. "1 waiting to sync" on its own, indefinitely, is how a stuck queue
          looked like a healthy one (QA, 06/12/2026). When the last drain left entries behind
          for a reason, the reason is said out loud and a retry is one tap away. Retries also
          happen on their own — the button is for the operator who has just fixed the wifi. */}
      {queue.lastError && queue.pending > 0 ? (
        <div className="flex items-center justify-between gap-3 border-b border-warning/40 bg-warning/10 px-4 py-2">
          <p role="alert" data-testid="sync-error" className="min-w-0 text-xs font-semibold text-warning">
            Couldn&apos;t sync {queue.pending} check-in{queue.pending === 1 ? "" : "s"} —{" "}
            {queue.lastError}. Retrying automatically.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => void queue.drain()}
            disabled={queue.draining || !queue.online}
          >
            {queue.draining ? (
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            ) : (
              <RefreshCw aria-hidden="true" className="size-4" />
            )}
            Sync now
          </Button>
        </div>
      ) : null}

      {/* ── What the next scan will do. Directly under the status bar, above
          everything else, always visible. ─────────────────────────────────── */}
      <ScanModeBar mode={mode} onChange={changeMode} mealCount={mealCount} />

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
            {/* Named for what actually happened, per entry kind. "Admitted" over a list that is
                really meals handed out sends staff looking for people who never came in. */}
            {queue.rejections.every((r) => queueKind(r) === "meal")
              ? "Meals handed over on coupons the server refused"
              : queue.rejections.some((r) => queueKind(r) === "meal")
                ? "Let through on tickets and coupons the server refused"
                : "Admitted on a ticket the server refused"}
          </p>
          <ul className="mt-2 space-y-2">
            {queue.rejections.slice(0, 4).map((r) => (
              <li key={r.id} className="flex items-start justify-between gap-3">
                <span className="min-w-0 text-xs">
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
        ) : mode === "food" && mealCount === 0 ? (
          /*
           * A list with no coupons in it is, for a food counter, the same failure as no list at
           * all — every scan will come back UNKNOWN — but it looks like a working scanner, so it
           * gets said out loud instead of being discovered one refusal at a time.
           *
           * Both plausible causes are offered, because they need opposite actions: the list is
           * old (refresh), or this event genuinely sells no meals (switch back to ENTRY).
           */
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[var(--canvas)] px-6 text-center">
            <UtensilsCrossed aria-hidden="true" className="size-8 text-brand" />
            <p className="font-[family-name:var(--font-display)] text-lg font-bold">
              No meal coupons on this device
            </p>
            <p className="max-w-xs text-sm text-[var(--ink-muted)]">
              {manifestAgeLabel(manifest, "food")} Either the list predates the coupons, or this event
              has none — in which case switch back to ENTRY.
            </p>
            <Button type="button" onClick={() => void sync(session, "full")} disabled={syncing}>
              {syncing ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Downloading…
                </>
              ) : (
                "Re-download the list"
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
                    : mode === "food"
                      ? "Point the camera at a meal coupon QR."
                      : "Point the camera at a ticket QR."}
                </p>
                <Button type="button" onClick={() => void startCamera()}>
                  Start camera
                </Button>
              </>
            )}
          </div>
        ) : (
          // A frame to aim at, tinted to the mode. Purely visual, so it is hidden from assistive
          // tech — but it means the one part of the screen an operator is actually looking at
          // while scanning also carries the mode, not just the band they stopped reading an hour
          // ago. Static class strings; an interpolated Tailwind class is silently purged.
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
          >
            <div
              className={
                mode === "food"
                  ? "size-56 rounded-[var(--radius-xl)] border-4 border-brand sm:size-64"
                  : "size-56 rounded-[var(--radius-xl)] border-2 border-white/70 sm:size-64"
              }
            />
            {mode === "food" ? (
              <span className="absolute bottom-6 flex items-center gap-1.5 rounded-[var(--radius-pill)] bg-brand px-3 py-1 text-xs font-bold text-[var(--canvas)]">
                <UtensilsCrossed className="size-3.5" />
                FOOD
              </span>
            ) : null}
          </div>
        )}

        {/* ── The verdict. Deliberately the biggest thing on the screen. ───── */}
        {verdict ? (
          <div role="status" aria-live="assertive" className="absolute inset-x-0 bottom-0 p-4">
            {verdict.kind === "ok" ? (
              <div className="rounded-[var(--radius-lg)] border border-positive bg-positive/20 p-5 text-center backdrop-blur-sm">
                <CircleCheck aria-hidden="true" className="mx-auto size-8 text-positive" />
                {/* Green in both modes, because the operator's action is the same class of thing
                    — but never the same *words*. "Let them in" on a meal scan is a sentence
                    somebody acts on. */}
                <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                  {SCAN_MODE_COPY[verdict.mode].admit}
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
            ) : verdict.kind === "wrongType" ? (
              /*
               * Neither green nor red: a real code, the wrong scanner.
               *
               * Violet, so it cannot be mistaken for either verdict at a glance, and worded as
               * an instruction to the *operator* rather than a judgement on the holder. This is
               * the card that stops a mis-set phone from becoming a turned-away attendee.
               */
              <div className="rounded-[var(--radius-lg)] border border-[var(--violet-glow)] bg-[var(--violet-glow)]/25 p-5 text-center backdrop-blur-sm">
                <Repeat aria-hidden="true" className="mx-auto size-8 text-[var(--violet-text)]" />
                <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                  Wrong scanner mode
                </p>
                <p className="mt-1 text-base font-semibold">
                  {verdict.scanned === "food"
                    ? "That is a meal coupon, not an entry ticket."
                    : "That is an entry ticket, not a meal coupon."}
                </p>
                <p className="mt-1 text-sm text-[var(--ink-muted)]">
                  Nothing was recorded. Tap {SCAN_MODE_COPY[verdict.switchTo].label} above, then
                  scan again.
                </p>
              </div>
            ) : verdict.kind === "duplicate" ? (
              <div className="rounded-[var(--radius-lg)] border border-warning bg-warning/20 p-5 text-center backdrop-blur-sm">
                <TriangleAlert aria-hidden="true" className="mx-auto size-8 text-warning" />
                <p className="mt-2 font-[family-name:var(--font-display)] text-2xl font-bold">
                  {verdict.mode === "food" ? "Already collected" : "Already checked in"}
                </p>
                {/* The whole reason this state is not a generic error: a volunteer can settle
                    the dispute on the spot with a time and a name. At a food counter that is
                    the entire replay defence — "Error" gets resolved by handing over a second
                    plate to make the queue move. */}
                <p className="mt-1 text-base font-semibold">
                  {verdict.mode === "food"
                    ? atTime(verdict.at)
                      ? `Collected at ${atTime(verdict.at)} by ${verdict.by}`
                      : `Already collected by ${verdict.by}`
                    : atTime(verdict.at)
                      ? `Checked in at ${atTime(verdict.at)} by ${verdict.by}`
                      : `Already checked in by ${verdict.by}`}
                </p>
                <p className="mt-1 text-sm text-[var(--ink-muted)]">{verdict.name}</p>
                {verdict.local ? (
                  // Says where the evidence came from — this phone's own record — and, while it
                  // has not reached the server, that too. Online or offline alike: the record is
                  // what the card stands on, not the connection.
                  <p className="mt-2 text-xs text-[var(--ink-muted)]">
                    {verdict.unsynced
                      ? "Recorded on this phone · not yet synced"
                      : "Recorded on this phone"}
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
        {/*
          The camera-denied fallback, and it follows the mode like everything else: a form
          labelled "Check in" under a FOOD band is the same class of mistake as a mis-set
          scanner, only typed by hand.
        */}
        <form
          onSubmit={submitManual}
          className="flex gap-2"
          aria-label={mode === "food" ? "Redeem by coupon code" : "Check in by ticket code"}
        >
          <Input
            value={manualCode}
            onChange={(e) => setManualCode(e.target.value)}
            placeholder={copy.codePlaceholder}
            aria-label={copy.codeLabel}
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            className="font-[family-name:var(--font-mono)]"
          />
          <Button type="submit" variant="outline" disabled={!manualCode.trim()}>
            {mode === "food" ? "Redeem" : "Check in"}
          </Button>
        </form>

        {syncError && manifest ? (
          // Already stated over the viewfinder when there is no list; saying it twice buries
          // the one thing that matters.
          <p className="text-xs text-warning">{syncError}</p>
        ) : (
          <p className="text-xs text-[var(--ink-muted)]">
            {mode === "food"
              ? "A green badge means hand the meal over. Redemptions sync when there is signal — the counter above shows any still waiting."
              : "A green badge means admitted. Check-ins sync when there is signal — the counter above shows any still waiting."}{" "}
            <HelpLink to="door/what-each-verdict-means" label="What the verdicts mean" />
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
function manifestAgeLabel(
  manifest: { cachedAt: string; tickets: unknown[]; meals?: unknown[] } | null,
  mode: ScanMode = "entry"
): string {
  if (!manifest) return "This device has no list downloaded.";
  const mins = Math.floor((Date.now() - new Date(manifest.cachedAt).getTime()) / 60000);
  // Counts the thing this mode scans. "412 tickets" is no answer at all to a counter wondering
  // why a coupon is not on the list.
  const n = mode === "food" ? (manifest.meals?.length ?? 0) : manifest.tickets.length;
  const noun = mode === "food" ? "meal coupons" : "tickets";
  if (mins < 60) return `This device's list has ${n} ${noun}, downloaded ${mins} min ago.`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `This device's list has ${n} ${noun}, downloaded ${hours}h ago.`;
  const days = Math.floor(hours / 24);
  return `This device's list has ${n} ${noun} and is ${days} day${days === 1 ? "" : "s"} old.`;
}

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

/** Named reasons, never "Error". Each one tells a volunteer something different to do. */
function rejectionCopy(
  reason: "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE",
  mode: ScanMode = "entry"
): string {
  const noun = mode === "food" ? "coupon" : "ticket";
  // REFUNDED reaches a food counter through the ticket, not the coupon — the coupon was never
  // refunded, the admission it hangs off was — and saying so is the difference between an
  // operator who can explain it and one who cannot.
  if (reason === "REFUNDED") {
    return mode === "food"
      ? "The ticket this meal belongs to was refunded or cancelled."
      : "This ticket was refunded or cancelled.";
  }
  if (reason === "WRONG_EVENT") return `This ${noun} is for a different event.`;
  return "This code is not one of ours.";
}
