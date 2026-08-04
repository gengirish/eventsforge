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

export type QueuedCheckin = {
  /** Client-generated. Also the idempotency handle if the drain is interrupted. */
  id: string;
  eventId: string;
  ticketId: string;
  qr: string;
  /** When the person actually walked in — not when the server heard about it. */
  scannedAt: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  /** The server's last word, kept for the operator when something will not drain. */
  error?: string;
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
  if (ticket.hmac !== hmac) return { ok: false, reason: "BAD_SIGNATURE" };

  return { ok: true, ticket };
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
  qr: string;
}): Promise<QueuedCheckin> {
  const record: QueuedCheckin = {
    id: `${entry.ticketId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    eventId: entry.eventId,
    ticketId: entry.ticketId,
    qr: entry.qr,
    scannedAt: new Date().toISOString(),
    status: "pending",
    attempts: 0,
  };
  await tx(QUEUE_STORE, "readwrite", (s) => s.put(record));
  return record;
}

export async function listQueue(eventId?: string): Promise<QueuedCheckin[]> {
  const all = await tx<QueuedCheckin[]>(QUEUE_STORE, "readonly", (s) => s.getAll());
  return eventId ? all.filter((q) => q.eventId === eventId) : all;
}

export async function pendingCount(eventId: string): Promise<number> {
  const all = await listQueue(eventId);
  return all.filter((q) => q.status !== "sent").length;
}

export async function markQueued(
  id: string,
  patch: Partial<Pick<QueuedCheckin, "status" | "attempts" | "error">>
): Promise<void> {
  const existing = await tx<QueuedCheckin | undefined>(QUEUE_STORE, "readonly", (s) => s.get(id));
  if (!existing) return;
  await tx(QUEUE_STORE, "readwrite", (s) => s.put({ ...existing, ...patch }));
}

/**
 * Drop entries the server has confirmed. Kept separate from `markQueued` so that clearing is
 * always a deliberate act — an automatic delete-on-success would make a failed drain
 * indistinguishable from an empty queue.
 */
export async function purgeSent(eventId: string): Promise<number> {
  const all = await listQueue(eventId);
  const sent = all.filter((q) => q.status === "sent");
  for (const entry of sent) {
    await tx(QUEUE_STORE, "readwrite", (s) => s.delete(entry.id));
  }
  return sent.length;
}
