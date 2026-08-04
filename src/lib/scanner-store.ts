"use client";

import type { EventManifestDto, ManifestTicketDto } from "@/app/api/_dto";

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
 * attendee's name and tier. It is what lets a scan be *verified* with no network — the QR
 * carries `{keyVersion}.{ticketId}.{hmac}`, so verification is a lookup plus a string
 * comparison, not a request.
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

export type QueuedCheckin = {
  /** Client-generated. Also the idempotency handle if the drain is interrupted. */
  id: string;
  eventId: string;
  ticketId: string;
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
  /** Set when the server answered 409, so a later rescan can still name the first entry. */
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

export type CachedManifest = {
  eventId: string;
  keyVersion: string;
  issuedAt: string;
  ttlSeconds: number;
  tickets: ManifestTicketDto[];
  /** Ticket ids revoked since `issuedAt` — refunded or voided after the manifest was cut. */
  revoked: string[];
  cachedAt: string;
};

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

export async function saveManifest(
  manifest: EventManifestDto,
  revoked: string[] = []
): Promise<void> {
  const record: CachedManifest = {
    eventId: manifest.eventId,
    keyVersion: manifest.keyVersion,
    issuedAt: manifest.issuedAt,
    ttlSeconds: manifest.ttlSeconds,
    tickets: manifest.tickets,
    revoked,
    cachedAt: new Date().toISOString(),
  };
  await tx(MANIFEST_STORE, "readwrite", (s) => s.put(record));
}

export async function loadManifest(eventId: string): Promise<CachedManifest | null> {
  const found = await tx<CachedManifest | undefined>(MANIFEST_STORE, "readonly", (s) =>
    s.get(eventId)
  );
  return found ?? null;
}

/** Fold a delta into what is already cached, without re-downloading the whole list. */
export async function applyDelta(
  eventId: string,
  added: ManifestTicketDto[],
  revokedIds: string[]
): Promise<void> {
  const current = await loadManifest(eventId);
  if (!current) return;

  const byId = new Map(current.tickets.map((t) => [t.id, t]));
  for (const ticket of added) byId.set(ticket.id, ticket);

  const revoked = new Set([...current.revoked, ...revokedIds]);
  await tx(MANIFEST_STORE, "readwrite", (s) =>
    s.put({
      ...current,
      tickets: [...byId.values()],
      revoked: [...revoked],
      cachedAt: new Date().toISOString(),
    } satisfies CachedManifest)
  );
}

export type OfflineVerdict =
  | { ok: true; ticket: ManifestTicketDto }
  | { ok: false; reason: "MALFORMED" | "WRONG_KEY" | "UNKNOWN" | "BAD_SIGNATURE" | "REVOKED" };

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
  const parts = payload.trim().split(".");
  if (parts.length !== 3) return { ok: false, reason: "MALFORMED" };

  const [version, ticketId, hmac] = parts;
  if (!version || !ticketId || !hmac) return { ok: false, reason: "MALFORMED" };

  // A manifest cut under a different signing key cannot judge this code. Says so rather than
  // calling a real ticket a forgery.
  if (version !== manifest.keyVersion) return { ok: false, reason: "WRONG_KEY" };

  if (manifest.revoked.includes(ticketId)) return { ok: false, reason: "REVOKED" };

  const ticket = manifest.tickets.find((t) => t.id === ticketId);
  if (!ticket) return { ok: false, reason: "UNKNOWN" };
  if (!hmacMatches(ticket.hmac, hmac)) return { ok: false, reason: "BAD_SIGNATURE" };

  return { ok: true, ticket };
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
  const record: QueuedCheckin = {
    id: `${entry.ticketId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    eventId: entry.eventId,
    ticketId: entry.ticketId,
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

/**
 * The most recent record of this ticket on *this device*, whatever its sync status.
 *
 * This is what makes a second scan read amber while offline. The server cannot be asked, and
 * the manifest carries no check-in state, so the queue itself is the only memory the door has
 * that someone already walked through it. Without this, the same person scanned twice with no
 * signal is waved in twice and both scans look identically green.
 */
export async function findLocalCheckin(
  eventId: string,
  ticketId: string
): Promise<QueuedCheckin | null> {
  const all = await listQueue(eventId);
  const mine = all
    .filter((q) => q.ticketId === ticketId && q.status !== "failed")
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

export async function markQueued(
  id: string,
  patch: Partial<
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
  >
): Promise<void> {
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
