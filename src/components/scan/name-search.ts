import type { QueuedCheckin } from "@/lib/scanner-store";
import type { ScanMode } from "@/components/scan/scan-mode";
import { admissions, revokedIds, type ProgressManifest } from "@/components/scan/scanner-status";

/**
 * Find someone on this phone's list by name — for the attendee whose phone is dead, whose
 * screenshot is unreadable, and who does not know their code (Phase 4 of the 2026-12 redesign; the
 * NotFound design's "Search name").
 *
 * **Offline by construction.** It reads only the cached list and this phone's queue (hard rule 3),
 * so it works in the basement exactly as it does at the gate.
 *
 * **It finds; it never admits.** A result is a *code*. Picking one sends that code through
 * `processScan()` → `resolveScan()`, the same path as typing it, so the resolver alone decides
 * what the card says (hard rule 5). The badges here ("In 19:04", "Refunded") are display, read
 * from the same `admissions()` the progress bar uses.
 *
 * Matching is deliberately forgiving and deliberately predictable: every word typed must be the
 * start of some word in the name, ignoring case and accents. "pri sha" finds "Priya Sharma";
 * "riya" does not, because a substring match on a 400-person list returns half of it. Exact names
 * rank first, then names that start with the query, then the rest, alphabetically within each.
 */

export const NAME_SEARCH_MIN_CHARS = 2;
export const NAME_SEARCH_LIMIT = 20;

export type NameMatch = {
  /** What a pick submits — a ticket code, or a coupon code in food mode. */
  code: string;
  name: string;
  tierName: string | null;
  status: "ready" | "in" | "revoked";
  /** When they were checked in / served, if known. */
  at: string | null;
};

export type NameSearchResult =
  | { kind: "too_short" }
  | { kind: "results"; matches: NameMatch[]; total: number };

/** Lower case, accents off, punctuation to spaces. "Zoë O'Brien-Iyer" → "zoe o brien iyer". */
export function foldName(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function rank(name: string, query: string, queryTokens: string[]): number | null {
  const tokens = name.split(" ").filter(Boolean);
  if (!queryTokens.every((q) => tokens.some((t) => t.startsWith(q)))) return null;
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  return 2;
}

export function searchByName(input: {
  query: string;
  mode: ScanMode;
  manifest: ProgressManifest;
  queue: readonly QueuedCheckin[];
  limit?: number;
}): NameSearchResult {
  const query = foldName(input.query);
  if (query.replace(/\s/g, "").length < NAME_SEARCH_MIN_CHARS) return { kind: "too_short" };
  const queryTokens = query.split(" ").filter(Boolean);
  const { manifest, mode, queue } = input;
  const revoked = revokedIds(manifest, queue);
  const { done } = admissions({ mode, manifest, queue });

  type Candidate = { id: string; ticketId: string; code: string; name: string; tierName: string | null };
  const tierOf = new Map(manifest.tickets.map((t) => [t.id, t.tierName]));
  const candidates: Candidate[] =
    mode === "food"
      ? (manifest.meals ?? []).map((m) => ({
          id: m.couponId,
          ticketId: m.ticketId,
          code: m.code,
          name: m.name,
          tierName: tierOf.get(m.ticketId) ?? null,
        }))
      : manifest.tickets.map((t) => ({ id: t.id, ticketId: t.id, code: t.code, name: t.name, tierName: t.tierName }));

  const scored: { c: Candidate; score: number; folded: string }[] = [];
  for (const c of candidates) {
    const folded = foldName(c.name);
    const score = rank(folded, query, queryTokens);
    if (score !== null) scored.push({ c, score, folded });
  }
  scored.sort((a, b) => a.score - b.score || a.folded.localeCompare(b.folded) || a.c.code.localeCompare(b.c.code));

  const matches = scored.slice(0, input.limit ?? NAME_SEARCH_LIMIT).map(({ c }): NameMatch => {
    const isRevoked = revoked.has(c.ticketId);
    const at = done.get(c.id);
    return {
      code: c.code,
      name: c.name,
      tierName: c.tierName,
      status: isRevoked ? "revoked" : at !== undefined ? "in" : "ready",
      at: isRevoked ? null : (at ?? null),
    };
  });
  return { kind: "results", matches, total: scored.length };
}
