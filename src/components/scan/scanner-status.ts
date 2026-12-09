import type { ScanMode } from "@/components/scan/scan-mode";
import type { ScanVerdict } from "@/lib/scan-resolve";
import { queueKind, type CachedManifest, type QueuedCheckin } from "@/lib/scanner-store";

/**
 * What the scanner's top bar and progress strip say, as pure functions of state the screen
 * already holds. Kept out of the JSX so every wording rule here has a unit test
 * (`tests/unit/scanner-status.test.ts`).
 */

export type SyncChipTone = "ok" | "waiting" | "offline" | "none";

export type SyncChip = {
  tone: SyncChipTone;
  /** The chip's own words. Short — it shares a row with the event name. */
  label: string;
  /** A full sentence for the chip's accessible name and the sheet it opens. */
  description: string;
};

/**
 * The sync chip: **Synced**, **N waiting**, or **Offline**.
 *
 * Three rules, each of which was a real confusion:
 *
 * - **No list is not "Synced".** "All synced" on a phone with nothing downloaded reads as
 *   "ready" at exactly the moment every scan will be refused.
 * - **Offline outranks waiting, but keeps the count.** Offline with entries queued is the state a
 *   volunteer most needs to recognise, and "Offline" alone hides that there is work to deliver.
 * - **Waiting while online is still "waiting"**, not "Synced": the queue drains on its own, but a
 *   number that will not go down is how a stuck queue was spotted (QA, 06/12/2026).
 * - **Connected is not reachable.** On venue wifi with no internet behind it the browser still
 *   reports online, and the chip used to read "Synced" while nothing could reach the server
 *   (measured 2026-12-09 in the offline-reload check). `unreachable` — the last request to the
 *   server failed — reads "No connection" until a request succeeds again.
 */
export function syncChip(input: {
  online: boolean;
  pending: number;
  hasList: boolean;
  unreachable?: boolean;
}): SyncChip {
  const { online, pending, hasList, unreachable = false } = input;
  const waiting = `${pending} waiting to sync`;
  if (!online) {
    return {
      tone: "offline",
      label: pending > 0 ? `Offline · ${pending} waiting` : "Offline",
      description:
        pending > 0
          ? `Offline. ${waiting} — they send on their own when signal returns.`
          : "Offline. Scanning still works from the list on this phone.",
    };
  }
  if (!hasList) {
    return { tone: "none", label: "No list", description: "No attendee list on this phone yet." };
  }
  if (unreachable) {
    return {
      tone: "offline",
      label: pending > 0 ? `No connection · ${pending} waiting` : "No connection",
      description:
        pending > 0
          ? `On a network, but the server cannot be reached. ${waiting} — they send on their own once it can.`
          : "On a network, but the server cannot be reached. Scanning still works from the list on this phone.",
    };
  }
  if (pending > 0) {
    return {
      tone: "waiting",
      label: `${pending} waiting`,
      description: `Online. ${waiting} — sending automatically.`,
    };
  }
  return { tone: "ok", label: "Synced", description: "Online. Every scan on this phone has been sent." };
}

export type ProgressSummary = {
  done: number;
  total: number;
  /** 0..1, for the bar. */
  fraction: number;
  /** "of 412 checked in" — the number itself is rendered large, separately. */
  ofTotal: string;
  /** The honest scope of `done`. See below. */
  scope: string;
};

/** The slice of the cached manifest the progress bar reads. */
export type ProgressManifest = Pick<
  CachedManifest,
  "tickets" | "meals" | "revoked" | "checkedIn" | "redeemedMeals" | "serverCheckIns" | "syncedAt" | "cachedAt"
>;

/**
 * Who is already in (or which coupons are already served), with the earliest known time — **the
 * one definition** shared by the progress bar and the name search's "In 19:04" badges, so the two
 * can never disagree about the same person.
 *
 * `subjects` is what the door is waiting for: live tickets (or coupons on live tickets). `done`
 * is the union of the server's records (only when `serverCheckIns` — see `progressSummary`) and
 * this phone's own non-failed queue entries, keyed by ticket id (or coupon id in food mode).
 * Display only: the resolver, never this, decides a verdict.
 */
/**
 * Refunded or cancelled, as far as this phone knows: the list's revocations plus any refusal the
 * server already sent back for a queued scan (the delta that revokes it may not have arrived yet).
 * Mirrors `refusedOnPhone()` in scan-resolve.ts, which decides the verdict; this only counts.
 */
export function revokedIds(manifest: Pick<ProgressManifest, "revoked">, queue: readonly QueuedCheckin[]): Set<string> {
  const ids = new Set(manifest.revoked);
  for (const q of queue) if (q.status === "failed" && q.rejectedReason === "REFUNDED") ids.add(q.ticketId);
  return ids;
}

export function admissions(input: {
  mode: ScanMode;
  manifest: ProgressManifest;
  queue: readonly QueuedCheckin[];
}): { subjects: Set<string>; done: Map<string, string | null> } {
  const { mode, manifest, queue } = input;
  const revoked = revokedIds(manifest, queue);
  const live = (q: QueuedCheckin) => q.status !== "failed";
  const done = new Map<string, string | null>();
  const note = (id: string, at: string | null) => {
    const prev = done.get(id);
    if (prev === undefined || (at !== null && (prev === null || Date.parse(at) < Date.parse(prev)))) done.set(id, at);
  };

  if (mode === "food") {
    const subjects = new Set(
      (manifest.meals ?? []).filter((m) => !revoked.has(m.ticketId)).map((m) => m.couponId)
    );
    if (manifest.serverCheckIns) {
      for (const r of manifest.redeemedMeals ?? []) if (subjects.has(r.couponId)) note(r.couponId, r.at);
    }
    for (const q of queue) {
      if (queueKind(q) === "meal" && live(q) && q.couponId && subjects.has(q.couponId)) {
        note(q.couponId, q.scannedAt ?? null);
      }
    }
    return { subjects, done };
  }

  const tickets = manifest.tickets.filter((t) => !revoked.has(t.id));
  const subjects = new Set(tickets.map((t) => t.id));
  const byCode = new Map(tickets.map((t) => [t.code.toUpperCase(), t.id]));
  if (manifest.serverCheckIns) {
    for (const r of manifest.checkedIn ?? []) if (subjects.has(r.ticketId)) note(r.ticketId, r.at);
  }
  for (const q of queue) {
    if (queueKind(q) !== "checkin" || !live(q)) continue;
    // A code typed before the list knew the ticket is stored under the code.
    const id = subjects.has(q.ticketId) ? q.ticketId : byCode.get(q.ticketId.toUpperCase());
    if (id) note(id, q.scannedAt ?? null);
  }
  return { subjects, done };
}

/**
 * "N of M checked in".
 *
 * **N is the union of the server's check-ins and this phone's own**, de-duplicated by ticket id —
 * the server's from the manifest and its delta (docs/scanner/PROPOSAL-progress.md §A), this
 * phone's from its queue so a scan counts the moment it is recorded rather than after the next
 * delta. Then the scope reads "at this event · as of 19:42", the time being the last time the
 * server was heard from: a phone offline for an hour says so rather than passing an old count off
 * as current.
 *
 * **Against a server that sends no check-in state** (`serverCheckIns` false — an older deployment,
 * or a list cached before the field existed) N is this phone's count alone and the scope says
 * "on this phone", because "12 of 400 checked in" there would be a number someone plans the doors
 * around while every other gate's admissions are invisible to it.
 *
 * There is no "to go" in either case: even event-wide, the count is as of the last sync.
 *
 * In food mode the same strip counts meals collected against the coupons on the list. M excludes
 * revoked tickets (and coupons on them) — a refunded seat is not one the door is waiting for.
 */
export function progressSummary(input: {
  mode: ScanMode;
  manifest: ProgressManifest;
  queue: readonly QueuedCheckin[];
}): ProgressSummary {
  const { mode, manifest, queue } = input;
  const food = mode === "food";
  const { subjects, done: inside } = admissions({ mode, manifest, queue });
  const done = inside.size;
  const total = subjects.size;

  const asOf = atTime(manifest.syncedAt ?? manifest.cachedAt);
  return {
    done,
    total,
    fraction: total === 0 ? 0 : Math.min(1, done / total),
    ofTotal: food ? `of ${total} meal${total === 1 ? "" : "s"} served` : `of ${total} checked in`,
    scope: manifest.serverCheckIns ? (asOf ? `at this event · as of ${asOf}` : "at this event") : "on this phone",
  };
}

/** The venue's wall clock, 24-hour: "19:42" is what a volunteer compares against a phone. */
export function atTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    // `hourCycle`, not `hour12: false`: some ICU builds render midnight as "24:00" under the latter.
    hourCycle: "h23",
    timeZone: "Asia/Kolkata",
  });
}

/**
 * "just now", "12 min ago", "3 h ago", "2 days ago". Paired with {@link atTime} on the scanner:
 * the clock time settles a dispute, the relative one tells a volunteer whether it was this
 * person's friend a minute ago or a different day entirely.
 */
export function relativeAgo(iso: string | null | undefined, now: number): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const mins = Math.floor(Math.max(0, now - then) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

export type LastScanTone = "admit" | "repeat" | "refuse" | "info";

/**
 * One line for the "Last scan" row: who, and what happened, at a glance. Copy only — the verdict
 * itself was decided by `resolveScan()`. `at` is when the scan happened on this phone.
 */
export function lastScanSummary(
  v: ScanVerdict,
  at: string
): { tone: LastScanTone; title: string; detail: string } {
  const time = atTime(at) ?? "";
  switch (v.kind) {
    case "admit":
      return {
        tone: "admit",
        title: v.name,
        detail: `${v.mode === "food" ? "Meal given" : "Admitted"} ${time} · ${v.tierName}`,
      };
    case "already_in":
      return { tone: "repeat", title: v.name, detail: `Already in · scanned ${time}` };
    case "food_coupon_used":
      return { tone: "repeat", title: v.name, detail: `Meal already collected · scanned ${time}` };
    case "order_match":
      return {
        tone: "info",
        title: `Order ${v.reference}`,
        detail: `${v.tickets.length} ticket${v.tickets.length === 1 ? "" : "s"} · ${time}`,
      };
    case "wrong_mode":
      return { tone: "info", title: "Wrong mode", detail: `Nothing recorded · ${time}` };
    case "revoked":
      return { tone: "refuse", title: v.name ?? v.code ?? "Refunded ticket", detail: `Refunded or cancelled · ${time}` };
    case "wrong_event":
      return { tone: "refuse", title: v.name ?? v.code ?? "Another event", detail: `Different event · ${time}` };
    case "no_list":
      return { tone: "refuse", title: "No attendee list", detail: time };
    case "not_found":
      return {
        tone: "refuse",
        title: v.input ?? "Unrecognised code",
        detail: `${v.reason === "UNKNOWN" ? "Not on this list" : v.reason === "LOOKUP_FAILED" ? "Could not check" : "Refused"} · ${time}`,
      };
  }
}
