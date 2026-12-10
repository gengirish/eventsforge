import type { OrgPlan } from "@prisma/client";
import { formatPaise } from "@/components/format";
import { gatewayFeeRateText } from "@/components/dashboard/gateway-fee-text";
import { PLAN_LABELS, PLAN_LIMIT_KEYS, type PlanLimitKey, type PlanLimits, type PlanOverrides } from "@/lib/plan-limits";
import { gstPercentText } from "@/lib/gst-rules";
import type { OperatorActionDto } from "@/lib/operator-log";

/**
 * Pure helpers for the /admin console. Client-safe: type-only imports from server modules, and
 * `plan-limits.ts` is the client-safe half of the plan code.
 */

export const LIMIT_LABELS: Record<PlanLimitKey, string> = {
  maxLiveEvents: "Live events at once",
  maxSeatsPerEvent: "Seats per event",
  fileQuestions: "File-upload questions",
  razorpayConnect: "Own Razorpay account",
};

export function limitValueText<K extends PlanLimitKey>(key: K, value: PlanLimits[K]): string {
  if (typeof value === "boolean") return value ? "Allowed" : "Not allowed";
  if (value === null) return "Unlimited";
  const n = (value as number).toLocaleString("en-IN");
  return key === "maxLiveEvents" ? `${n} at once` : `${n} seats`;
}

/** "3.00% + ₹3.00 per paid ticket" — the organizer-facing wording, so both screens agree. */
export function feeText(rate: { bps: number; flatPaise: number }): string {
  return gatewayFeeRateText(rate);
}

/** bps → the value for a percent `<input>`: 300 → "3.00". */
export function bpsToPercentInput(bps: number): string {
  return (bps / 100).toFixed(2);
}

export type BpsParse = { ok: true; bps: number } | { ok: false; error: string };

/**
 * "3", "3.5", "2.75%" → bps. At most two decimals (one bp). Capped at `maxBps`: 25% by default to
 * match MAX_FEE_BPS; the GST forms pass MAX_GST_BPS.
 */
export function percentInputToBps(input: string, maxBps = 2500, what = "The fee"): BpsParse {
  const cleaned = input.trim().replace(/%$/, "").trim();
  if (cleaned === "") return { ok: false, error: "Enter a percentage, e.g. 3 or 2.5" };
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return { ok: false, error: "Use a percentage with at most two decimals, e.g. 2.75" };
  }
  const bps = Math.round(Number(cleaned) * 100);
  if (bps > maxBps) return { ok: false, error: `${what} cannot exceed ${maxBps / 100}%` };
  return { ok: true, bps };
}

export function actorText(a: Pick<OperatorActionDto, "actorKind" | "actorId" | "actorLabel">): string {
  if (a.actorKind === "ADMIN_SECRET") return "ADMIN_SECRET (curl)";
  return a.actorLabel ?? a.actorId ?? "an operator";
}

type Json = Record<string, unknown> | null | undefined;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function rateOrInherit(v: unknown): string {
  const o = obj(v);
  if (!o || o.inherit === true) return "platform rate";
  if (typeof o.bps === "number" && typeof o.flatPaise === "number") return feeText({ bps: o.bps, flatPaise: o.flatPaise });
  return "unknown";
}

/** One GST rate from a log row: a percentage, or "platform rate" for a cleared override (null). */
function gstOrInherit(v: unknown): string {
  return typeof v === "number" ? gstPercentText(v) : "platform rate";
}

/** A GST log row's two rates, naming only the ones that moved. */
function gstChange(before: Json, after: Json, inheritWord: boolean): string {
  const parts: string[] = [];
  for (const [key, label] of [
    ["ticketGstBps", "GST on tickets"],
    ["feeGstBps", "GST on fee"],
  ] as const) {
    const from = before ? before[key] : undefined;
    const to = after ? after[key] : undefined;
    if (from === to) continue;
    const fmt = (v: unknown) => (inheritWord ? gstOrInherit(v) : typeof v === "number" ? gstPercentText(v) : "unset");
    parts.push(`${label}: ${fmt(from)} → ${fmt(to)}`);
  }
  return parts.length > 0 ? parts.join("; ") : "GST rewritten (no effective change)";
}

function overrideText(key: PlanLimitKey, o: Json): string {
  if (!o || !(key in o)) return "plan default";
  return limitValueText(key, o[key] as PlanLimits[typeof key]);
}

/** One log row as a sentence: what changed, from what, to what. */
export function describeAction(a: Pick<OperatorActionDto, "kind" | "before" | "after">): string {
  const before = obj(a.before);
  const after = obj(a.after);
  switch (a.kind) {
    case "PLAN_SET": {
      const from = PLAN_LABELS[before?.plan as OrgPlan] ?? String(before?.plan ?? "?");
      const to = PLAN_LABELS[after?.plan as OrgPlan] ?? String(after?.plan ?? "?");
      return `Plan: ${from} → ${to}`;
    }
    case "LIMITS_SET": {
      const changed = PLAN_LIMIT_KEYS.filter((k) => overrideText(k, before) !== overrideText(k, after));
      if (changed.length === 0) return "Limit overrides rewritten (no effective change)";
      if (after && Object.keys(after).length === 0 && changed.length > 1) return "All limit overrides cleared";
      return changed.map((k) => `${LIMIT_LABELS[k]}: ${overrideText(k, before)} → ${overrideText(k, after)}`).join("; ");
    }
    case "ORG_FEE_SET":
      return `Fee: ${rateOrInherit(a.before)} → ${rateOrInherit(a.after)}`;
    case "PLATFORM_FEE_SET":
      return `Platform rate: ${before ? rateOrInherit(before) : "unset"} → ${rateOrInherit(after)}`;
    case "SETTLEMENT_CUT": {
      const net = typeof after?.netPaise === "number" ? formatPaise(after.netPaise) : "?";
      const n = typeof after?.orderCount === "number" ? after.orderCount : "?";
      return `Cut settlement ${String(after?.reference ?? "")} for ${net} (${n} orders)`;
    }
    case "SETTLEMENT_PAID": {
      const ids = Array.isArray(after?.settlementIds) ? after.settlementIds.length : 0;
      return `Marked ${ids} settlement${ids === 1 ? "" : "s"} paid — reference ${String(after?.utrReference ?? "")}`;
    }
    case "WHATSAPP_PLATFORM_SET":
      return after?.enabled === true ? "WhatsApp switched on for every organization" : "WhatsApp paused for every organization";
    case "WHATSAPP_ORG_BLOCK_SET":
      return after?.blocked === true ? "WhatsApp blocked for this organization" : "WhatsApp block lifted";
    case "PLATFORM_GST_SET":
      return `Platform ${gstChange(before, after, false)}`;
    case "ORG_GST_SET":
      return gstChange(before, after, true);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The limits form
// ─────────────────────────────────────────────────────────────────────────────

/** One limit row: follow the plan, or set it — and for the numeric two, "unlimited" is a value. */
export type LimitDraft =
  | { mode: "plan" }
  | { mode: "unlimited" }
  | { mode: "number"; value: string }
  | { mode: "bool"; value: boolean };

export type LimitsDraft = Record<PlanLimitKey, LimitDraft>;

export function draftFromOverrides(overrides: PlanOverrides): LimitsDraft {
  const out = {} as LimitsDraft;
  for (const key of PLAN_LIMIT_KEYS) {
    if (!(key in overrides)) {
      out[key] = { mode: "plan" };
      continue;
    }
    const v = overrides[key];
    if (typeof v === "boolean") out[key] = { mode: "bool", value: v };
    else if (v === null) out[key] = { mode: "unlimited" };
    else out[key] = { mode: "number", value: String(v) };
  }
  return out;
}

export type LimitsPatch = Partial<Record<PlanLimitKey, number | boolean | null | "inherit">>;

export type PatchParse =
  | { ok: true; patch: LimitsPatch }
  | { ok: false; field: PlanLimitKey; error: string };

/**
 * The `limits` body for `POST /api/admin/orgs/limits`: only the keys that differ from what is
 * stored, so an untouched row is never restated. An empty patch means "nothing to save".
 */
export function patchFromDraft(draft: LimitsDraft, stored: PlanOverrides, max: Record<"maxLiveEvents" | "maxSeatsPerEvent", number>): PatchParse {
  const patch: LimitsPatch = {};
  for (const key of PLAN_LIMIT_KEYS) {
    const d = draft[key];
    const has = key in stored;
    let next: number | boolean | null | "inherit" | undefined;
    if (d.mode === "plan") next = has ? "inherit" : undefined;
    else if (d.mode === "unlimited") next = null;
    else if (d.mode === "bool") next = d.value;
    else {
      const raw = d.value.trim().replace(/,/g, "");
      if (!/^\d+$/.test(raw) || Number(raw) < 1) return { ok: false, field: key, error: "Enter a whole number of at least 1" };
      const n = Number(raw);
      const cap = max[key as "maxLiveEvents" | "maxSeatsPerEvent"];
      if (n > cap) return { ok: false, field: key, error: `At most ${cap.toLocaleString("en-IN")}` };
      next = n;
    }
    if (next === undefined || next === "inherit") {
      if (next === "inherit") patch[key] = "inherit";
      continue;
    }
    if (has && stored[key] === next) continue;
    patch[key] = next;
  }
  return { ok: true, patch };
}
