import { createHash } from "node:crypto";

import { LAYOUT_VERSION, type LabelScale } from "./geometry";
import type { TicketLabel } from "./svg";

/**
 * A bounded, module-scope cache of *composed and rasterized* labelled QRs.
 *
 * ── Why it exists ───────────────────────────────────────────────────────────
 *
 * `/t/[token]` is `force-dynamic` (it has to be — check-in state must be current), so every
 * load re-runs the whole pipeline: encode the symbol, lay out three lines of type through
 * fontkit, then ~55 ms of sharp. The real traffic pattern is one person reloading their own
 * ticket over and over while standing in a queue, which is exactly the shape a cache is for.
 *
 * ── Why the key is a content hash, and why that is the whole point ──────────
 *
 * The key is `sha256(payload | title | stamp | ident | scale | LAYOUT_VERSION)` — every byte
 * that can change a pixel, and nothing else. **Do not "simplify" this to a ticket id.**
 *
 * A ticket id is not stable content. `claimTransfer()` mutates `attendeeName` in place — that
 * is the whole design of transfer, the QR payload survives precisely so an offline scanner
 * still recognises the ticket — so an id-keyed entry would keep serving the *previous holder's*
 * name on the caption at a door, on an image we tell people to screenshot and keep. The same
 * applies to an event rename, a tier rename, and a re-signed payload after a key rotation.
 *
 * Content addressing means there is no invalidation to get wrong: a changed input is a
 * different key, and the stale entry is simply never asked for again (it ages out under the
 * bound). `LAYOUT_VERSION` is in the key for the same reason — a geometry change must not be
 * able to serve pixels drawn to the old layout.
 *
 * ── What is deliberately not cached ─────────────────────────────────────────
 *
 * Only successful renders are stored. A `null` render (unencodable payload, corrupt font,
 * sharp failing) must stay retryable: caching the failure would pin a degraded ticket image
 * for the life of the lambda, and the fallback path exists precisely because the failure may
 * be transient.
 */

/**
 * The cached value. Structurally the `RenderedPng` that `index.ts` exports.
 *
 * The same `Buffer` object is handed to every caller that hits — **treat it as immutable**. It
 * is only ever base64-encoded (the wallet page) or attached to an email (`ticket-delivery`),
 * both read-only; an in-place edit would corrupt the image for everyone who asks afterwards.
 */
export type LabelledPng = { png: Buffer; width: number; height: number };

/**
 * ~5 KB per entry (palette PNG, 16 colours) → ~530 KB at the bound. Small against a Vercel
 * function's memory and large enough to hold every ticket a door is actively reloading.
 */
const MAX_ENTRIES = 100;

/**
 * Insertion-ordered, so the first key is the least recently used and eviction is `delete` on
 * `keys().next()`. A hit re-inserts to refresh recency — without that this would be FIFO, and
 * the one ticket being reloaded hardest would be evicted by a burst of first-time loads.
 */
const entries = new Map<string, LabelledPng>();

/**
 * Length-prefix every field rather than joining on a separator: an event title containing the
 * separator could otherwise shift a byte across a field boundary and collide two genuinely
 * different labels onto one key. Cheap to do, and the failure it prevents is somebody else's
 * caption on your ticket.
 */
function field(value: string): string {
  return `${value.length}:${value}`;
}

export function labelCacheKey(payload: string, label: TicketLabel, scale: LabelScale): string {
  const material = [
    field(payload),
    field(label.title),
    field(label.stamp),
    field(label.ident),
    field(String(scale)),
    field(LAYOUT_VERSION),
  ].join("");

  return createHash("sha256").update(material, "utf8").digest("base64url");
}

export function getCachedPng(key: string): LabelledPng | undefined {
  const hit = entries.get(key);
  if (!hit) return undefined;
  entries.delete(key);
  entries.set(key, hit);
  return hit;
}

export function putCachedPng(key: string, value: LabelledPng): void {
  // Delete first so a re-put also refreshes recency rather than keeping the old position.
  entries.delete(key);
  entries.set(key, value);

  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    entries.delete(oldest.value);
  }
}

/** Entry count. For tests and for a sanity check in a script — not a hit-rate metric. */
export function qrLabelCacheSize(): number {
  return entries.size;
}

/** Drop everything. Exists so a test can assert a cold render; nothing in `src/` calls it. */
export function clearQrLabelCache(): void {
  entries.clear();
}
