"use client";

import { z } from "zod";
import { MANIFEST_DELTA_LIMIT, MANIFEST_DELTA_OVERLAP_MS } from "@/lib/constants";
import type { EventManifestDto, ManifestMealDto, ManifestTicketDto } from "@/app/api/_dto";

/**
 * The scanner's offline brain: an IndexedDB-backed manifest cache and check-in queue.
 *
 * BLUEPRINT.md is blunt about why this exists — *"venue wifi is reliably bad; a scanner that
 * stops working at the door is a worse failure than a double-entry"*. Everything here follows
 * from taking that literally.
 *
 * ── Two stores, two very different jobs ──────────────────────────────────────
 *
 * **`manifest`** is read-only reference data: every issued ticket's id, its HMAC, the
 * attendee's name and tier — and every meal coupon's, alongside. It is what lets a scan be
 * *verified* with no network — the QR carries `{keyVersion}.{subject}.{hmac}`, so verification
 * is a lookup plus a string comparison, not a request.
 *
 * The subject is namespaced: a ticket signs `{ticketId}`, a coupon signs `meal:{couponId}`, and
 * the namespace is **inside** the MAC. That is what lets one manifest serve a door and a food
 * counter without either being able to spend the other's codes.
 *
 * **`queue`** is the opposite: a write-ahead log of check-ins that have happened in the
 * physical world and have not yet been told to the server. It is the only place that
 * information exists. Losing it means someone walked through a door and nothing recorded it.
 *
 * ── Why the queue is append-only and drained separately ──────────────────────
 *
 * The naive design does the network call and, if it fails, stores it. That loses the record
 * whenever the tab dies mid-request — precisely when a phone is struggling. Here the entry is
 * written **first**, always, and only then attempted. A drain marks entries `sent`; nothing is
 * deleted until the server has confirmed it, and a duplicate drain is harmless because the
 * check-in endpoint is itself a conditional UPDATE.
 *
 * IndexedDB rather than localStorage: localStorage is synchronous (it janks the camera loop),
 * capped at ~5MB, and stores strings, while a manifest for a large event is thousands of rows.
 */

const DB_NAME = "eventsforge-scanner";
const DB_VERSION = 1;
const MANIFEST_STORE = "manifest";
const QUEUE_STORE = "queue";

/**
 * How this check-in was captured, which decides what the drain sends.
 *
 * A `qr` entry replays the exact payload the camera decoded. A `code` entry **must not** —
 * the manifest holds a truncated HMAC, so a payload rebuilt from it fails the server's
 * signature check and a hand-typed ticket is refused as a forgery. The check-in endpoint
 * accepts `{eventId, code}` precisely so the manual path has no signature to fake.
 */
export type CheckinMode = "qr" | "code";

/**
 * Which one-shot latch this entry drains against.
 *
 * `checkin` → `POST /api/tickets/[id]/checkin`; `meal` → `POST /api/coupons/[id]/redeem`.
 * Both are the same conditional UPDATE with the same 409-on-replay behaviour, which is why
 * they share a queue rather than getting a second one — a second queue is a second drain, a
 * second retention policy and a second chance to lose a record.
 *
 * **Optional, and absent means `checkin`.** Entries written before meal coupons existed are
 * still sitting in IndexedDB on real door phones, and a drain that read `undefined` as
 * anything other than a check-in would POST a ticket id to the coupon endpoint.
 */
export type QueueKind = "checkin" | "meal";

export type QueuedCheckin = {
  /** Client-generated. Also the idempotency handle if the drain is interrupted. */
  id: string;
  eventId: string;
  /** The ticket. For a `meal` entry this is the ticket the coupon belongs to, not the subject. */
  ticketId: string;
  /** Absent on legacy rows — see {@link QueueKind}. Treat `undefined` as `"checkin"`. */
  kind?: QueueKind;
  /** The redemption subject. Present iff `kind === "meal"`; it is the URL path segment. */
  couponId?: string;
  mode: CheckinMode;
  /** Present when `mode === "qr"`. */
  qr?: string;
  /** Present when `mode === "code"` — the printed `EF-XXXXXX-NN`. */
  code?: string;
  /** Carried so a post-flush rejection can name a person, not an id. */
  name?: string;
  /** When the person actually walked in — not when the server heard about it. */
  scannedAt: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  /** The server's last word, kept for the operator when something will not drain. */
  error?: string;
  /** Set when the server answered 403 — the reason a person was admitted on a bad ticket. */
  rejectedReason?: "REFUNDED" | "WRONG_EVENT" | "BAD_SIGNATURE";
  /**
   * Set when the server answered 409, so a later rescan can still name the first entry.
   *
   * Carries the prior *check-in* time on a `checkin` entry and the prior *redemption* time on a
   * `meal` one. Deliberately one field: both are "when this latch was already closed", both are
   * rendered by the same amber card, and a second field is a second thing to forget to read.
   */
  alreadyCheckedInAt?: string;
  by?: string;
  /**
   * True when the door actually waved this person through on local verification alone — i.e.
   * the screen showed green before any server answer. Only these can become a post-flush
   * rejection; an entry the server refused while the operator was still looking at the screen
   * was shown as red and the person was turned away, so listing it later as "admitted" would
   * be a false accusation and would train staff to ignore the list.
   */
  admittedLocally?: boolean;
  /** Cleared once a human has seen the rejection. */
  acknowledged?: boolean;
};

/**
 * One meal coupon's offline-verifiable entry, re-exported so the scanner's own components have
 * a single import for everything the cache holds.
 *
 * Deliberately **not** redeclared here. It would be a second definition of a wire shape whose
 * producer is the manifest route, and the field this file actually depends on — `hmac`, a
 * *truncated* digest — is exactly the kind of thing a divergent local copy would let drift
 * silently past a compiler and into a door. `ticketId` matters as much: the revocation list is
 * keyed on tickets, not coupons, so a refunded admission revokes its meal through that hop.
 */
export type { ManifestMealDto };

/**
 * A coupon the server already knows was collected, folded in from the delta.
 *
 * Redemptions matter offline in a way check-ins do not: a venue runs *several* food counters
 * off one manifest, and the queue only remembers what **this** phone did. Without this, a
 * coupon collected at counter A reads green at counter B for as long as B has no signal. The
 * delta cannot close that window entirely, but it moves it from "the whole service" to "since
 * this phone last had a bar".
 */
export type RedeemedMealRecord = {
  couponId: string;
  /** ISO. Null when the server told us *that* but not *when* — still enough to refuse. */
  at: string | null;
  by: string;
};

/**
 * A ticket the server already knows is in, from the manifest's `checkedInAt` or the delta's
 * `checkedIn` (docs/scanner/PROPOSAL-progress.md §A). The ticket counterpart of
 * `RedeemedMealRecord`, and it exists for the same reason: the queue only remembers what **this**
 * phone did, so without it a ticket admitted at gate 1 reads green at gate 2 for as long as gate
 * 2 has no signal — and every phone's progress bar counts only itself.
 *
 * **Evidence for amber, never a check-in.** Nothing in this file or the resolver turns a record
 * here into a check-in; the server's conditional UPDATE is still the only latch (hard rule 5).
 */
export type CheckedInRecord = {
  ticketId: string;
  /** ISO. Null only for a record whose time could not be read — still enough to refuse. */
  at: string | null;
  by: string;
};

/**
 * One row of the delta's `checkedIn`, parsed at the boundary. A row that fails is dropped rather
 * than failing the whole delta: one unreadable check-in must not cost the phone the revocations
 * that arrived in the same response.
 */
const deltaCheckedInRowSchema = z.object({
  ticketId: z.string().min(1),
  checkedInAt: z.string().min(1),
  by: z.string().max(200).nullable().optional(),
});

export function parseDeltaCheckIns(input: unknown): CheckedInRecord[] {
  if (!Array.isArray(input)) return [];
  const out: CheckedInRecord[] = [];
  for (const raw of input) {
    const row = deltaCheckedInRowSchema.safeParse(raw);
    if (!row.success) continue;
    out.push({
      ticketId: row.data.ticketId,
      at: Number.isNaN(Date.parse(row.data.checkedInAt)) ? null : row.data.checkedInAt,
      by: row.data.by || "another scanner",
    });
  }
  return out;
}

/**
 * The check-ins a list of tickets carries, from `ManifestTicketDto.checkedInAt`. A ticket from a
 * server that predates the field simply contributes nothing.
 */
function checkInsFromTickets(tickets: readonly ManifestTicketDto[]): CheckedInRecord[] {
  return tickets.flatMap((t) =>
    t.checkedInAt ? [{ ticketId: t.id, at: t.checkedInAt, by: t.checkedInBy || "another scanner" }] : []
  );
}

/** Redemptions the cut-time list carries, from `ManifestMealDto.redeemedAt`. */
function redemptionsFromMeals(meals: readonly ManifestMealDto[]): RedeemedMealRecord[] {
  return meals.flatMap((m) =>
    m.redeemedAt ? [{ couponId: m.couponId, at: m.redeemedAt, by: "another counter" }] : []
  );
}

/**
 * Union by key, keeping the **earliest** time per key: the question every amber card answers is
 * "when did this first happen", and a later sighting of the same latch is not news. A null time
 * loses to a real one.
 */
export function mergeEarliest<T extends { at: string | null }>(key: (r: T) => string, ...lists: T[][]): T[] {
  const byKey = new Map<string, T>();
  for (const list of lists) {
    for (const record of list) {
      const k = key(record);
      const prev = byKey.get(k);
      if (!prev || (record.at !== null && (prev.at === null || record.at < prev.at))) {
        byKey.set(k, record);
      }
    }
  }
  return [...byKey.values()];
}

export type CachedManifest = {
  eventId: string;
  keyVersion: string;
  issuedAt: string;
  ttlSeconds: number;
  tickets: ManifestTicketDto[];
  /**
   * Meal coupons for this event. Empty for an event that sells no meals.
   *
   * **Optional, and every reader defaults it.** Records cached by a build that predates meal
   * coupons are sitting in IndexedDB on real door phones right now, and an installed PWA runs
   * whatever shell it cached. The alternative to `?? []` is a food counter that throws on
   * `undefined.find` at the first scan of the evening — which is also the least-tested moment
   * in the product's life. `loadManifest()` fills them in on the way out, so the common path
   * still deals in real arrays.
   */
  meals?: ManifestMealDto[];
  /** Ticket ids revoked since `issuedAt` — refunded or voided after the manifest was cut. */
  revoked: string[];
  /** Coupons redeemed since `issuedAt`, learned from the delta. Optional for the same reason. */
  redeemedMeals?: RedeemedMealRecord[];
  /**
   * Tickets the server says are in, from any scanner. Optional for the same reason as `meals`.
   * **This, not `ManifestTicketDto.checkedInAt`, is what readers consult** — it is also fed by
   * the delta, and it survives a full re-download.
   */
  checkedIn?: CheckedInRecord[];
  /**
   * When this phone last heard from the server about this list (full download or delta). Kept
   * apart from `cachedAt` on purpose: `cachedAt` drives the TTL backstop, and bumping it on every
   * delta would mean a phone with signal never takes the whole list again.
   */
  syncedAt?: string;
  /**
   * Where the next delta asks from: the last delta's server-side cut (or the full download's,
   * until the first delta). It used to be `issuedAt` for ever, so every poll re-sent every
   * check-in since the download — a response that grew all shift, and past the delta's row cap
   * the newest check-ins never arrived at all. Optional: older records fall back to `issuedAt`.
   */
  deltaSince?: string;
  /**
   * The server sends check-in state (`ManifestTicketDto.checkedInAt` is present). Without this an
   * older server and a new one with nobody in yet look identical — an empty `checkedIn` — and the
   * progress bar would claim "at this event" while counting only this phone.
   */
  serverCheckIns?: boolean;
  cachedAt: string;
};

/**
 * Fill in fields a record written by an older build does not have.
 *
 * The store is not versioned past `DB_VERSION 1` deliberately — an `onupgradeneeded` that
 * rewrites every cached manifest is a migration running on a phone at a door, and if it throws
 * the scanner opens with no list at all. Defaulting on read costs nothing and cannot fail.
 */
function hydrate(record: CachedManifest): CachedManifest {
  return {
    ...record,
    tickets: record.tickets ?? [],
    meals: record.meals ?? [],
    revoked: record.revoked ?? [],
    redeemedMeals: record.redeemedMeals ?? [],
    checkedIn: record.checkedIn ?? [],
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(MANIFEST_STORE)) {
        db.createObjectStore(MANIFEST_STORE, { keyPath: "eventId" });
      }
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        const queue = db.createObjectStore(QUEUE_STORE, { keyPath: "id" });
        queue.createIndex("by_status", "status");
        queue.createIndex("by_event", "eventId");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function tx<T>(
  store: string,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    const transaction = db.transaction(store, mode);
    const request = fn(transaction.objectStore(store));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => db.close();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Manifest
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `meals` is optional here even though the DTO makes it required, and that is not laziness: a
 * scanner installed as a PWA runs whatever HTML it cached, against whatever deployment is live.
 * A phone holding an older shell talking to a newer server (or the reverse) must degrade to
 * "this device knows about no meals" rather than writing `undefined` into the cache and
 * throwing on the first scan of the evening.
 */
export async function saveManifest(
  manifest: Omit<EventManifestDto, "meals"> & { meals?: ManifestMealDto[] },
  revoked: string[] = []
): Promise<void> {
  /*
   * ── Redemptions survive a full re-download; nothing else does ──────────────
   *
   * A fresh manifest replaces the cache outright, which is right for tickets: the route ships
   * only `ISSUED` rows, so a refunded ticket is absent rather than needing to stay in a
   * revocation list. It is **wrong for meals**. The manifest lists every coupon whether or not
   * it has been collected and carries no `redeemedAt`, so a plain replace throws away
   * everything the deltas taught this phone about other counters — and the TTL guarantees a
   * full re-sync happens mid-service. A coupon collected at counter A would go back to reading
   * green at counter B the moment B refreshed its list, offline, with nothing on screen to
   * suggest anything had been forgotten.
   *
   * Carrying them forward is safe in the one direction that matters: a redemption never
   * un-happens, and the server is still the arbiter, so the worst case of a stale entry is an
   * amber card on a coupon that is genuinely spent. They are pruned to coupons the new list
   * still contains, so this cannot grow without bound.
   */
  const previous = await loadManifest(manifest.eventId);
  const meals = manifest.meals ?? [];
  const stillListed = new Set(meals.map((m) => m.couponId));
  const carried = (previous?.redeemedMeals ?? []).filter((r) => stillListed.has(r.couponId));
  // Check-ins carry forward on the same argument: a check-in never un-happens, and pruning to
  // tickets still listed drops refunded ones (the route ships ISSUED only) so this stays bounded.
  const ticketIds = new Set(manifest.tickets.map((t) => t.id));
  const carriedIn = (previous?.checkedIn ?? []).filter((r) => ticketIds.has(r.ticketId));
  const now = new Date().toISOString();

  const record: CachedManifest = {
    eventId: manifest.eventId,
    keyVersion: manifest.keyVersion,
    issuedAt: manifest.issuedAt,
    ttlSeconds: manifest.ttlSeconds,
    tickets: manifest.tickets,
    meals,
    revoked,
    redeemedMeals: mergeEarliest((r) => r.couponId, carried, redemptionsFromMeals(meals)),
    checkedIn: mergeEarliest((r) => r.ticketId, carriedIn, checkInsFromTickets(manifest.tickets)),
    syncedAt: now,
    deltaSince: manifest.issuedAt,
    serverCheckIns: manifest.tickets.every((t) => "checkedInAt" in t),
    cachedAt: now,
  };
  await tx(MANIFEST_STORE, "readwrite", (s) => s.put(record));
}

export async function loadManifest(eventId: string): Promise<CachedManifest | null> {
  const found = await tx<CachedManifest | undefined>(MANIFEST_STORE, "readonly", (s) =>
    s.get(eventId)
  );
  return found ? hydrate(found) : null;
}

/**
 * Fold a delta into what is already cached, without re-downloading the whole list.
 *
 * Tickets and meals both merge as **upsert by id**, which is what lets additions and renames
 * share one path. Revocations and redemptions both merge as a **union of sets**: a delta is
 * scoped to "since this list was cut", so a later delta does not repeat an earlier one and
 * replacing rather than unioning would silently un-revoke a refunded ticket.
 */
export async function applyDelta(
  eventId: string,
  added: ManifestTicketDto[],
  revokedIds: string[],
  meal: { added?: ManifestMealDto[]; redeemed?: RedeemedMealRecord[] } = {},
  checkedIn: CheckedInRecord[] = [],
  /** The delta's own `issuedAt`; the next delta asks from here (less an overlap). */
  cutAt?: string
): Promise<void> {
  const current = await loadManifest(eventId);
  if (!current) return;

  const byId = new Map(current.tickets.map((t) => [t.id, t]));
  for (const ticket of added) byId.set(ticket.id, ticket);

  const mealsById = new Map((current.meals ?? []).map((m) => [m.couponId, m]));
  for (const coupon of meal.added ?? []) mealsById.set(coupon.couponId, coupon);

  // Earliest time wins per coupon — but an entry that only ever existed locally must not be
  // dropped, hence a merge seeded from the cache.
  const redeemedMeals = mergeEarliest(
    (r) => r.couponId,
    current.redeemedMeals ?? [],
    meal.redeemed ?? [],
    redemptionsFromMeals(meal.added ?? [])
  );
  const checkedInMerged = mergeEarliest(
    (r) => r.ticketId,
    current.checkedIn ?? [],
    checkedIn,
    checkInsFromTickets(added)
  );

  const revoked = new Set([...current.revoked, ...revokedIds]);
  await tx(MANIFEST_STORE, "readwrite", (s) =>
    s.put({
      ...current,
      tickets: [...byId.values()],
      meals: [...mealsById.values()],
      revoked: [...revoked],
      redeemedMeals,
      checkedIn: checkedInMerged,
      syncedAt: new Date().toISOString(),
      deltaSince: laterOf(current.deltaSince, cutAt),
      // `cachedAt` deliberately keeps its value: the TTL backstop measures from the last FULL
      // download (see `CachedManifest.syncedAt`). It used to be bumped here, so a phone whose
      // deltas kept changing something never took the whole list again.
    } satisfies CachedManifest)
  );
}

/**
 * Record that a delta came back with nothing to fold in. `applyDelta` is skipped in that case, so
 * without this the "as of HH:mm" on the progress bar would freeze at the last change rather than
 * the last time the server was asked.
 */
export async function markSynced(eventId: string, cutAt?: string): Promise<void> {
  const current = await loadManifest(eventId);
  if (!current) return;
  await tx(MANIFEST_STORE, "readwrite", (s) =>
    s.put({
      ...current,
      syncedAt: new Date().toISOString(),
      deltaSince: laterOf(current.deltaSince, cutAt),
    } satisfies CachedManifest)
  );
}

/** A server cut only ever moves forward; a delayed response must not rewind it. */
function laterOf(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return b > a ? b : a;
}

/**
 * The `since` for the next delta: the last server cut, less MANIFEST_DELTA_OVERLAP_MS for a
 * check-in stamped before the cut but committed after it, and for clock skew between server
 * instances. Before the first delta that is the full download's cut, which needs the same
 * overlap for the same reason. Pure, so it is tested without IndexedDB.
 */
export function nextDeltaSince(
  manifest: Pick<CachedManifest, "issuedAt" | "deltaSince">,
  overlapMs: number = MANIFEST_DELTA_OVERLAP_MS
): string {
  const from = manifest.deltaSince ?? manifest.issuedAt;
  const t = Date.parse(from);
  if (Number.isNaN(t)) return manifest.issuedAt;
  return new Date(t - overlapMs).toISOString();
}

/**
 * True when any list in a delta came back at the route's row cap, so rows past it were left
 * behind. The caller downloads the whole manifest instead: advancing past a truncated delta
 * would lose those rows for good.
 */
export function deltaTruncated(lists: unknown[][], limit: number = MANIFEST_DELTA_LIMIT): boolean {
  return lists.some((l) => l.length >= limit);
}

/**
 * Every way a scan can be refused, and each one exists because it tells an operator to do
 * something different. Collapsing any two of them into "Error" is the failure this whole file
 * is written against.
 *
 * - `MALFORMED`      — not a payload of ours at all. Someone scanned a parcel label.
 * - `WRONG_KEY`      — a real code under a rotated signing key. *Re-download the list.*
 * - `UNKNOWN`        — not in the copy of the list on **this phone**. Usually a stale cache,
 *                      not a bad code, so it is never phrased as the holder's fault.
 * - `BAD_SIGNATURE`  — the id is on the list and the signature is not. A forgery.
 * - `REVOKED`        — refunded or cancelled.
 * - `WRONG_TYPE`     — a real code of the **other kind**: an entry ticket at a food counter, or
 *                      a meal coupon at a door. The scanner is in the wrong mode.
 * - `ALREADY_REDEEMED` — this meal has been collected, and by whom and when.
 *
 * `WRONG_TYPE` is the newest and the most easily got wrong. It must never surface as
 * `BAD_SIGNATURE`: an operator who forgot which mode they were in has made an *operator*
 * mistake, and rendering it as a forgery accuses an attendee of something they did not do —
 * in front of a queue, with staff who will believe the screen.
 */
export type ScanRefusal =
  | "MALFORMED"
  | "WRONG_KEY"
  | "UNKNOWN"
  | "BAD_SIGNATURE"
  | "REVOKED"
  | "WRONG_TYPE";

export type OfflineVerdict =
  | { ok: true; ticket: ManifestTicketDto }
  | { ok: false; reason: ScanRefusal };

export type OfflineMealVerdict =
  | { ok: true; coupon: ManifestMealDto }
  | { ok: false; reason: ScanRefusal }
  /**
   * Carries `at` and `by` for the same reason the duplicate check-in card does: *"collected at
   * 19:42 by Priya"* is what lets a counter settle an argument, and "Error" is what makes them
   * hand over a second dinner to end it.
   */
  | { ok: false; reason: "ALREADY_REDEEMED"; at: string | null; by: string; coupon: ManifestMealDto };

/**
 * The namespace a meal coupon's QR carries **inside** the signed portion:
 * `{keyVersion}.meal:{couponId}.{HMAC}`.
 *
 * Inside, not outside, and that is the whole reason one signer can serve two subjects safely:
 * if `meal:` sat outside the MAC, stripping it would turn a coupon into a ticket QR or the
 * reverse. Here it is the discriminator *and* it is authenticated, so this file can dispatch on
 * it before any comparison and be sure it is dispatching on something a forger cannot rewrite
 * without invalidating the signature.
 */
const MEAL_SUBJECT_PREFIX = "meal:";

type ParsedPayload = { version: string; subject: string; hmac: string };

/** `{keyVersion}.{subject}.{hmac}` — the one shape both kinds share. */
function parsePayload(payload: string): ParsedPayload | null {
  const parts = payload.trim().split(".");
  if (parts.length !== 3) return null;
  const [version, subject, hmac] = parts;
  if (!version || !subject || !hmac) return null;
  return { version, subject, hmac };
}

/**
 * Verify a scanned payload against the cached manifest. No network, no crypto — the server
 * already did the HMAC when it cut the manifest, so this is a lookup and a comparison.
 *
 * That is the whole trick: the scanner does not need the signing secret, which means a stolen
 * scanner phone cannot mint tickets. It can only recognise ones the server already issued.
 *
 * ── The manifest's HMAC is a *prefix* of the QR's, and that is deliberate ─────
 *
 * `signTicketQr()` emits a full base64url SHA-256 digest (43 chars); the manifest ships only
 * the first `HMAC_TRUNC_CHARS` (24) of it, because the list of every attendee leaves the
 * building on a shared door device and there is no reason to hand out full signatures.
 *
 * So the comparison here is prefix-against-prefix, **not** equality. Comparing the two whole
 * strings makes every genuine ticket fail as `BAD_SIGNATURE` — a scanner that refuses the
 * entire venue. 24 base64url chars is 144 bits of digest, which is far past the point where
 * guessing one is the easy attack.
 */
export function verifyAgainstManifest(
  payload: string,
  manifest: CachedManifest
): OfflineVerdict {
  const parsed = parsePayload(payload);
  if (!parsed) return { ok: false, reason: "MALFORMED" };

  const { version, subject: ticketId, hmac } = parsed;

  // ── Wrong kind, before anything else ──────────────────────────────────────
  // A meal coupon at a door. Dispatching on the namespace *first* is what guarantees a
  // cross-mode scan can never reach the signature comparison below and come back as a forgery.
  if (ticketId.startsWith(MEAL_SUBJECT_PREFIX)) {
    const couponId = ticketId.slice(MEAL_SUBJECT_PREFIX.length);
    // Only claim WRONG_TYPE for a coupon this device actually knows. Otherwise "switch to Food
    // mode" sends the operator to a second screen that also refuses it — two refusals for one
    // problem, at a door, with a queue.
    const known = (manifest.meals ?? []).some((m) => m.couponId === couponId);
    return { ok: false, reason: known ? "WRONG_TYPE" : "UNKNOWN" };
  }

  // A manifest cut under a different signing key cannot judge this code. Says so rather than
  // calling a real ticket a forgery.
  if (version !== manifest.keyVersion) return { ok: false, reason: "WRONG_KEY" };

  if (manifest.revoked.includes(ticketId)) return { ok: false, reason: "REVOKED" };

  const ticket = manifest.tickets.find((t) => t.id === ticketId);
  if (!ticket) return { ok: false, reason: "UNKNOWN" };
  if (!hmacMatches(ticket.hmac, hmac)) return { ok: false, reason: "BAD_SIGNATURE" };

  return { ok: true, ticket };
}

/**
 * The food counter's half, and a deliberate mirror of {@link verifyAgainstManifest}: same
 * parse, same key check, same revocation check, and **the same `hmacMatches()`** — not a second
 * comparison that looks equivalent.
 *
 * That last point is not stylistic. The manifest ships a *truncated* 24-char HMAC and a QR
 * carries the full 43-char digest; a `!==` between them once refused every genuine ticket at a
 * real door while its unit test stayed green, because the fixture used the same string on both
 * sides. There is exactly one comparison in this file and both kinds of scan go through it.
 *
 * Two things it checks that the ticket path does not:
 *
 * - **The coupon's ticket being revoked revokes the meal.** A refunded ticket must not still
 *   collect dinner, and the revocation list is keyed on ticket ids, so the hop through
 *   `coupon.ticketId` is the only thing that connects the two.
 * - **`ALREADY_REDEEMED` from the manifest itself**, folded in from the delta, so a coupon
 *   collected at another counter is refused here even with no signal.
 */
export function verifyMealAgainstManifest(
  payload: string,
  manifest: CachedManifest
): OfflineMealVerdict {
  const parsed = parsePayload(payload);
  if (!parsed) return { ok: false, reason: "MALFORMED" };

  const { version, subject, hmac } = parsed;

  // ── Wrong kind, before anything else ──────────────────────────────────────
  // An entry ticket at a food counter. Same rule as the door: decided on the namespace, and
  // decided before the signature is ever compared, so a mode mistake cannot read as a forgery.
  if (!subject.startsWith(MEAL_SUBJECT_PREFIX)) {
    const known = manifest.tickets.some((t) => t.id === subject);
    return { ok: false, reason: known ? "WRONG_TYPE" : "UNKNOWN" };
  }

  const couponId = subject.slice(MEAL_SUBJECT_PREFIX.length);
  if (!couponId) return { ok: false, reason: "MALFORMED" };

  if (version !== manifest.keyVersion) return { ok: false, reason: "WRONG_KEY" };

  const coupon = (manifest.meals ?? []).find((m) => m.couponId === couponId);
  if (!coupon) return { ok: false, reason: "UNKNOWN" };

  // The ticket, not the coupon: a refund voids the admission and the meal with it.
  if (manifest.revoked.includes(coupon.ticketId)) return { ok: false, reason: "REVOKED" };

  if (!hmacMatches(coupon.hmac, hmac)) return { ok: false, reason: "BAD_SIGNATURE" };

  const redeemed = (manifest.redeemedMeals ?? []).find((r) => r.couponId === couponId);
  if (redeemed) {
    return {
      ok: false,
      reason: "ALREADY_REDEEMED",
      at: redeemed.at,
      by: redeemed.by,
      coupon,
    };
  }

  return { ok: true, coupon };
}

/** A base64url SHA-256 digest is always exactly this long — what `signTicketQr()` puts in a QR. */
const FULL_DIGEST_CHARS = 43;

/**
 * `stored` is the manifest's truncated digest; `scanned` is the full one off the QR.
 *
 * Prefix matching alone would be too loose: it admits anything that merely *starts* with the
 * stored value, so appending a character to a known truncation would forge a pass. So a
 * prefix is only accepted when the candidate is a whole digest — a genuine QR always carries
 * one, and a value of any other length has no legitimate way to exist.
 *
 * Exact equality is kept as the other branch so a manifest that was never truncated (and the
 * unit fixtures, which are not real digests) still verify.
 */
function hmacMatches(stored: string, scanned: string): boolean {
  if (!stored || !scanned) return false;
  if (scanned === stored) return true;
  if (scanned.length !== FULL_DIGEST_CHARS) return false;
  if (stored.length >= scanned.length) return false;
  return scanned.slice(0, stored.length) === stored;
}

// ─────────────────────────────────────────────────────────────────────────────
// Queue
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Record a check-in **before** attempting to send it. Never the other way round: a tab that
 * dies mid-request would otherwise lose the only record that a person walked through a door.
 */
export async function enqueueCheckin(entry: {
  eventId: string;
  ticketId: string;
  mode: CheckinMode;
  qr?: string;
  code?: string;
  name?: string;
}): Promise<QueuedCheckin> {
  return enqueue({ ...entry, kind: "checkin" });
}

/**
 * The same discipline for a meal, and it is the same function underneath on purpose.
 *
 * A food counter loses signal exactly like a door does, and the temptation to "just POST it,
 * it's only a samosa" is how a service ends with no record of who was fed. Record first, send
 * second, drain later — one queue, one drain, one retention policy.
 */
export async function enqueueRedemption(entry: {
  eventId: string;
  couponId: string;
  ticketId: string;
  mode: CheckinMode;
  qr?: string;
  code?: string;
  name?: string;
}): Promise<QueuedCheckin> {
  return enqueue({ ...entry, kind: "meal" });
}

async function enqueue(entry: {
  eventId: string;
  ticketId: string;
  kind: QueueKind;
  couponId?: string;
  mode: CheckinMode;
  qr?: string;
  code?: string;
  name?: string;
}): Promise<QueuedCheckin> {
  // Keyed on the *subject* being latched, so a ticket's check-in and its meal never collide.
  const subject = entry.kind === "meal" ? (entry.couponId ?? entry.ticketId) : entry.ticketId;
  const record: QueuedCheckin = {
    id: `${subject}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    eventId: entry.eventId,
    ticketId: entry.ticketId,
    kind: entry.kind,
    ...(entry.couponId ? { couponId: entry.couponId } : {}),
    mode: entry.mode,
    ...(entry.qr ? { qr: entry.qr } : {}),
    ...(entry.code ? { code: entry.code } : {}),
    ...(entry.name ? { name: entry.name } : {}),
    scannedAt: new Date().toISOString(),
    status: "pending",
    attempts: 0,
  };
  await tx(QUEUE_STORE, "readwrite", (s) => s.put(record));
  return record;
}

/** `undefined` means an entry written before meals existed, and those are all check-ins. */
export function queueKind(entry: QueuedCheckin): QueueKind {
  return entry.kind ?? "checkin";
}

/**
 * The most recent record of this ticket on *this device*, whatever its sync status.
 *
 * This is what makes a second scan on this phone read amber — **online as well as offline**.
 * The manifest carries no check-in state, and the server cannot be relied on to answer inside
 * the scan window (in production it measured over two seconds against 900 ms), so the queue is
 * the only memory the door is sure to have that someone already walked through it. It used to be
 * consulted only offline, and on 06/12/2026 a code typed twice on a connected phone read "Let
 * them in" both times.
 */
export async function findLocalCheckin(
  eventId: string,
  ticketId: string
): Promise<QueuedCheckin | null> {
  const all = await listQueue(eventId);
  const mine = all
    .filter((q) => queueKind(q) === "checkin" && q.ticketId === ticketId && q.status !== "failed")
    .sort((a, b) => a.scannedAt.localeCompare(b.scannedAt));
  return mine[0] ?? null;
}

/**
 * The same memory for a coupon, keyed on the coupon rather than the ticket.
 *
 * Keying it on the ticket would be a bug in one direction and a worse one in the other: a
 * ticket that was checked in at the door would look like a meal already collected, and a
 * second coupon on the same ticket (there is only one today, but the schema is the guard, not
 * this file) would be swallowed.
 */
export async function findLocalRedemption(
  eventId: string,
  couponId: string
): Promise<QueuedCheckin | null> {
  const all = await listQueue(eventId);
  const mine = all
    .filter((q) => queueKind(q) === "meal" && q.couponId === couponId && q.status !== "failed")
    .sort((a, b) => a.scannedAt.localeCompare(b.scannedAt));
  return mine[0] ?? null;
}

/**
 * Entries the server refused outright, still unseen by a human.
 *
 * These are the honest cost of offline-first: the ticket verified against a manifest that was
 * already stale, the door admitted the person, and only the flush found out it was void. The
 * scanner cannot un-admit anyone, so the one useful thing left is to name them to staff rather
 * than bury a string in IndexedDB.
 */
export async function listRejections(eventId: string): Promise<QueuedCheckin[]> {
  const all = await listQueue(eventId);
  return all
    .filter((q) => q.status === "failed" && q.admittedLocally && !q.acknowledged)
    .sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
}

export async function acknowledgeRejection(id: string): Promise<void> {
  await markQueued(id, { acknowledged: true });
}

export async function listQueue(eventId?: string): Promise<QueuedCheckin[]> {
  const all = await tx<QueuedCheckin[]>(QUEUE_STORE, "readonly", (s) => s.getAll());
  return eventId ? all.filter((q) => q.eventId === eventId) : all;
}

/**
 * Only genuinely-unsent entries. A `failed` one is never going to drain — it is surfaced
 * through `listRejections()` instead — and counting it as "waiting to sync" would leave a
 * number on screen that never reaches zero no matter how good the signal gets.
 */
export async function pendingCount(eventId: string): Promise<number> {
  const all = await listQueue(eventId);
  return all.filter((q) => q.status === "pending").length;
}

/**
 * How many of a kind this device has recorded, refusals excluded.
 *
 * Only ever shown as *"served from this phone"*, never as *"meals left"*. This device knows
 * what it did and what the last delta told it; it does not know what the counter on the other
 * side of the hall is doing, and a "remaining" number that ignores them is the kind of figure
 * someone stops ordering food on.
 */
export async function countLocal(eventId: string, kind: QueueKind): Promise<number> {
  const all = await listQueue(eventId);
  return all.filter((q) => queueKind(q) === kind && q.status !== "failed").length;
}

/**
 * The fields a queue entry may change after it is written. Everything else — what was scanned,
 * when, on which mode — is the record of a physical event and is never rewritten.
 *
 * Exported so `src/components/scan/checkin-sync.ts` can name the shape of a store write without
 * importing IndexedDB, which is what lets the drain be tested with an in-memory store.
 */
export type QueuePatch = Partial<
  Pick<
    QueuedCheckin,
    | "status"
    | "attempts"
    | "error"
    | "rejectedReason"
    | "alreadyCheckedInAt"
    | "by"
    | "admittedLocally"
    | "acknowledged"
  >
>;

export async function markQueued(id: string, patch: QueuePatch): Promise<void> {
  const existing = await tx<QueuedCheckin | undefined>(QUEUE_STORE, "readonly", (s) => s.get(id));
  if (!existing) return;
  await tx(QUEUE_STORE, "readwrite", (s) => s.put({ ...existing, ...patch }));
}

/**
 * Drop entries the server has confirmed *and* which are old enough that nobody is going to
 * present that ticket again this shift. Kept separate from `markQueued` so that clearing is
 * always a deliberate act — an automatic delete-on-success would make a failed drain
 * indistinguishable from an empty queue.
 *
 * ── Why confirmed entries are not deleted immediately ────────────────────────
 *
 * A `sent` entry is no longer needed for *syncing*, but it is still the only record this
 * device holds that a given person came through the door. Deleting it the moment the server
 * acknowledges means a rescan during the next signal drop reads green a second time, because
 * the manifest carries no check-in state and the server cannot be asked. Holding them for the
 * length of a door shift keeps that memory; the entries are a couple of hundred bytes each,
 * so even a five-thousand-person event is about a megabyte.
 */
const SENT_RETENTION_MS = 12 * 60 * 60 * 1000;

export async function purgeSent(eventId: string): Promise<number> {
  const all = await listQueue(eventId);
  const cutoff = Date.now() - SENT_RETENTION_MS;
  const stale = all.filter(
    (q) => q.status === "sent" && Date.parse(q.scannedAt) < cutoff
  );
  for (const entry of stale) {
    await tx(QUEUE_STORE, "readwrite", (s) => s.delete(entry.id));
  }
  return stale.length;
}
