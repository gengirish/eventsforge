"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime, formatPaise, paiseToRupeeInput, rupeesToPaise } from "@/components/format";
import { CopyButton } from "@/components/copy-button";
import { Field, FormError, fieldA11y } from "@/components/dashboard/form-parts";
import { RefundStatusBadge, TicketStatusBadge } from "@/components/dashboard/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import type { ApiResponse } from "@/lib/api-response";
import { siteUrl } from "@/lib/site-url";
import type {
  OrderRefundSummaryDto,
  QueuedRefundDto,
  RefundCreateDto,
  RefundRetryDto,
  RefundTicketSkipDto,
} from "@/app/api/_dto";
import type { RefundErrorDto } from "@/app/api/refunds/route";
import type { RefundRequestVpaDto } from "@/app/api/refunds/[id]/request-vpa/route";
import type { RefundPayoutDto } from "@/app/api/refunds/[id]/payout/route";
import type { OfflineRefundState, OrderDetail } from "@/components/dashboard/data";
import { HelpLink } from "@/components/help/help-link";

/**
 * The organizer-facing refund surface — PLAN-REFUNDS-SCANNER.md §R4.
 *
 * Three things this file exists to get right (the parent task's framing, restated at the code
 * that implements each one):
 *
 *   1. A money-only refund that drains the *entire remaining balance* strands every still-issued
 *      ticket's seat forever — no money is left for a later refund to attach a void to. See
 *      `dangerous` in `RefundForm` and the distinct confirmation copy it gates.
 *   2. `skipped` renders per-reason (`skipMessage`), never as a bare count.
 *   3. Every number shown comes from `OrderRefundSummaryDto.fee` / `RefundCreateDto`, never
 *      recomputed here. The one client-side comparison (`amountPaise === remainingPaise`) is
 *      just picking which confirmation copy to show — it writes nothing and is not shown as a
 *      fact about money.
 */

const REFUND_SKIP_REASON_TEXT: Record<RefundTicketSkipDto["reason"], (who: string, when: string) => string> = {
  CHECKED_IN: (who, when) => `${who} was scanned${when ? ` at ${when}` : ""} and cannot be refunded.`,
  ALREADY_VOIDED: (who) => `${who} has already been refunded.`,
  WRONG_ORDER: (who) => `${who} does not belong to this order.`,
  NOT_FOUND: (who) => `${who} could not be found.`,
  UNRESOLVED: (who) => `${who} could not be refunded — try again.`,
};

function skipMessage(skip: RefundTicketSkipDto, timezone: string): string {
  const who = skip.attendeeName
    ? skip.code
      ? `${skip.attendeeName} (${skip.code})`
      : skip.attendeeName
    : (skip.code ?? "This ticket");
  const when = skip.checkedInAt ? formatDateTime(skip.checkedInAt, timezone) : "";
  return REFUND_SKIP_REASON_TEXT[skip.reason](who, when);
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/refunds — a dedicated fetch, not `api.post()`.
//
// `RefundErrorDto` (exported, type-only, from the route file itself) carries `reason` and
// `skipped` beyond the base `{success:false; error}` shape `api-client.ts`'s `ApiResult<T>`
// types down to. Duplicating the fetch/parse here — rather than widening the shared
// `ApiResult<T>` every other dashboard form also uses — keeps that change local to the one
// caller that needs the extra fields.
// ─────────────────────────────────────────────────────────────────────────────

type RefundCreateSuccessBody = Extract<ApiResponse<RefundCreateDto>, { success: true }>;

type PostRefundResult =
  | { ok: true; data: RefundCreateDto }
  | {
      ok: false;
      status: number;
      error: string;
      skipped: RefundTicketSkipDto[];
      /** Carried out so `GATEWAY_UNREFUNDABLE` can be answered rather than merely displayed. */
      reason: RefundErrorDto["reason"] | null;
    };

async function postRefund(body: unknown): Promise<PostRefundResult> {
  let res: Response;
  try {
    res = await fetch("/api/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      error: "Could not reach the server. Check your connection.",
      skipped: [],
      reason: null,
    };
  }

  let parsed: RefundCreateSuccessBody | RefundErrorDto | null = null;
  try {
    parsed = (await res.json()) as RefundCreateSuccessBody | RefundErrorDto;
  } catch {
    parsed = null;
  }

  if (parsed && parsed.success) return { ok: true, data: parsed.data };
  if (parsed && !parsed.success) {
    return {
      ok: false,
      status: res.status,
      error: parsed.error,
      skipped: parsed.skipped ?? [],
      reason: parsed.reason ?? null,
    };
  }
  return {
    ok: false,
    status: res.status,
    error: `Something went wrong (${res.status})`,
    skipped: [],
    reason: null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Offline refund — asking the buyer where their money should go, and recording that a human
// sent it. See CLAUDE.md "Offline refunds — where the money goes, and whether it went".
//
// Reached only for a refund that is `FAILED` on an order whose payment was never a real
// gateway reference (`order.gatewayRefundable === false`) — the terminal state
// `voidAndQueueRefund()` / `processRefund()` produce for the direct-UPI and cash-at-door
// rails. A `FAILED` refund on a gateway order is a different, retryable failure and keeps the
// existing "Retry" button instead; the two are never both shown for the same row.
// ─────────────────────────────────────────────────────────────────────────────

function OfflineRefundControls({
  refund,
  extras,
  timezone,
  accountLost,
  onChanged,
}: {
  refund: QueuedRefundDto;
  /** A `RAZORPAY_CONNECT` order whose Razorpay account is no longer the one connected: the
   *  refund cannot be executed by us, for a different reason than the direct-UPI rail. */
  accountLost: boolean;
  /** Undefined only in the render frame right after the refund row is created and before
   *  `onChanged()`'s `router.refresh()` has produced fresh server props — every other state
   *  (no link sent yet, link sent, VPA collected, paid) is a real value here. */
  extras: OfflineRefundState | undefined;
  timezone: string;
  onChanged: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [payoutReference, setPayoutReference] = useState("");
  // Set only by a request-vpa call this component itself just made. The claim token is minted
  // once and never read back from the row (`requestBuyerVpa`'s doc comment) — this is the one
  // and only moment the link can be shown, so it lives in local state, not in `extras`.
  const [justSent, setJustSent] = useState<{ claimPath: string; expiresAt: string } | null>(null);

  const buyerVpa = extras?.buyerVpa ?? null;
  const payoutMarkedAt = extras?.payoutMarkedAt ?? null;
  const vpaClaimExpiresAt = extras?.vpaClaimExpiresAt ?? null;

  async function requestLink(replace: boolean) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await api.post<RefundRequestVpaDto>(`/api/refunds/${refund.id}/request-vpa`, {
      replace,
    });
    setBusy(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(res.error);
      return;
    }

    setJustSent({ claimPath: res.data.claimPath, expiresAt: res.data.expiresAt });
    toast.success(
      res.data.replaced
        ? "New link ready — the previous destination was cleared"
        : "Link ready to send to the buyer"
    );
    onChanged();
  }

  async function recordPayout(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const reference = payoutReference.trim();
    if (!reference) {
      setError("Enter the reference your bank or UPI app gave you for the transfer");
      return;
    }
    setBusy(true);
    setError(null);
    const res = await api.post<RefundPayoutDto>(`/api/refunds/${refund.id}/payout`, {
      payoutReference: reference,
    });
    setBusy(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(res.error);
      return;
    }

    toast.success("Recorded — this is a note, not a payment. Nothing was sent just now.");
    setPayoutReference("");
    onChanged();
  }

  const claimUrl = justSent ? `${siteUrl()}${justSent.claimPath}` : null;

  return (
    <div className="mt-3 space-y-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_94%)] p-3 text-sm">
      <p className="flex items-start gap-2 font-medium text-[var(--warning)]">
        <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        {accountLost
          ? "This payment went to a Razorpay account that is no longer connected, so we cannot send the refund — refund it from that account's Razorpay dashboard. "
          : "Settled outside Razorpay — "}
        this row stays &ldquo;Failed&rdquo; permanently; that is the
        gateway&rsquo;s status for a payment it never touched, not a claim that nobody has been
        paid back. Use the tools below to record what actually happened by hand.
      </p>

      <FormError message={error} />

      {payoutMarkedAt ? (
        <div className="space-y-1.5">
          <Badge variant="outline">Paid by hand</Badge>
          <p>
            Recorded {formatDateTime(payoutMarkedAt, timezone)} — reference{" "}
            <span className="numeric font-medium">{extras?.payoutReference}</span>
            {buyerVpa ? (
              <>
                {" "}
                sent to <span className="numeric">{buyerVpa}</span>
              </>
            ) : null}
            .
          </p>
          <p className="text-xs text-[var(--ink-muted)]">
            This is only a note that a transfer already happened outside the platform — recording
            it moved no money, and the refund above will keep reading &ldquo;Failed&rdquo; because
            Razorpay never processed it.
          </p>
        </div>
      ) : buyerVpa ? (
        <div className="space-y-3">
          <div>
            <p className="text-xs text-[var(--ink-muted)]">
              UPI id the buyer gave for this refund
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <span className="numeric font-medium break-all">{buyerVpa}</span>
              <CopyButton value={buyerVpa} label="Copy the buyer's UPI id" />
            </div>
          </div>

          <form onSubmit={(e) => void recordPayout(e)} className="space-y-2">
            <Field
              id={`payout-ref-${refund.id}`}
              label="Reference for the transfer you made"
              hint="Whatever your bank or UPI app gave you — IMPS and NEFT references are fine too, this is not checked as a UTR."
            >
              <Input
                {...fieldA11y(`payout-ref-${refund.id}`, true)}
                value={payoutReference}
                onChange={(e) => setPayoutReference(e.target.value)}
                disabled={busy}
                maxLength={128}
              />
            </Field>
            <Button type="submit" size="sm" disabled={busy} aria-busy={busy}>
              {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
              Record the transfer I made
            </Button>
            <p className="text-xs text-[var(--ink-muted)]">
              <strong>This does not send anything.</strong> It only notes, for your own records,
              that you already paid the buyer back by hand — the money moves only when you send
              it yourself, outside this screen.
            </p>
          </form>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void requestLink(true)}
            disabled={busy}
          >
            This UPI id is wrong — send a new link
          </Button>
        </div>
      ) : justSent && claimUrl ? (
        <div className="space-y-2">
          <p>Send this link to the buyer so they can tell you where to send their refund:</p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs break-all">{claimUrl}</span>
            <CopyButton value={claimUrl} label="Copy refund claim link" />
          </div>
          <p className="text-xs text-[var(--ink-muted)]">
            Expires {formatDateTime(justSent.expiresAt, timezone)}. Nobody has been paid — this
            link only lets the buyer tell you where.
          </p>
        </div>
      ) : vpaClaimExpiresAt ? (
        <div className="space-y-2">
          <p>
            Waiting on the buyer — a link was already sent and expires{" "}
            {formatDateTime(vpaClaimExpiresAt, timezone)}.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void requestLink(false)}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
            Send another link
          </Button>
        </div>
      ) : (
        <Button
          type="button"
          size="sm"
          onClick={() => void requestLink(false)}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
          Ask the buyer where to send this refund
        </Button>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Refund history
// ─────────────────────────────────────────────────────────────────────────────

function RefundHistory({
  order,
  refunds,
  offlineRefunds,
  onRetried,
}: {
  order: OrderDetail;
  refunds: QueuedRefundDto[];
  offlineRefunds: Record<string, OfflineRefundState>;
  onRetried: () => void;
}) {
  const router = useRouter();
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  async function retry(id: string) {
    if (retryingId) return;
    setRetryError(null);
    setRetryingId(id);
    const res = await api.post<RefundRetryDto>(`/api/refunds/${id}/retry`, undefined);
    setRetryingId(null);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setRetryError(res.error);
      return;
    }

    toast.success(res.data.message);
    onRetried();
    router.refresh();
  }

  if (refunds.length === 0) {
    return (
      <p className="text-sm text-[var(--ink-muted)]">No refunds have been issued on this order.</p>
    );
  }

  return (
    <div className="space-y-2">
      <FormError message={retryError} />
      <ul className="space-y-2">
        {refunds.map((refund) => {
          // The two "Failed" sub-states never overlap for one row: a `FAILED` refund on a
          // gateway-backed order is a transient send that is worth retrying identically; a
          // `FAILED` refund on an order that was never gateway-refundable is the offline rail's
          // terminal state, where retrying would just reproduce the same refusal. See
          // `order.gatewayRefundable`'s doc comment in `data.ts`.
          const offlineFailure = refund.status === "FAILED" && !order.gatewayRefundable;
          const retryableFailure = refund.status === "FAILED" && order.gatewayRefundable;
          return (
            <li
              key={refund.id}
              className="rounded-[var(--radius-base)] border border-[var(--line)] px-3.5 py-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="numeric font-semibold">{formatPaise(refund.amountPaise)}</span>
                    <RefundStatusBadge status={refund.status} />
                    {refund.ticketIds.length === 0 ? <Badge variant="outline">Goodwill</Badge> : null}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                    {refund.ticketIds.length > 0
                      ? `${refund.ticketIds.length} ticket${refund.ticketIds.length === 1 ? "" : "s"} voided`
                      : "No ticket voided"}
                    {refund.reason ? ` · ${refund.reason}` : ""}
                  </p>
                  {order.refundExecutor === "CONNECTED" && refund.status === "PROCESSED" ? (
                    <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
                      Refunded from your Razorpay account.
                    </p>
                  ) : null}
                </div>
                {retryableFailure ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void retry(refund.id)}
                    disabled={retryingId === refund.id}
                    aria-busy={retryingId === refund.id}
                  >
                    {retryingId === refund.id ? (
                      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                    ) : (
                      <RotateCcw aria-hidden="true" className="size-4" />
                    )}
                    Retry
                  </Button>
                ) : null}
              </div>
              {offlineFailure ? (
                <OfflineRefundControls
                  refund={refund}
                  extras={offlineRefunds[refund.id]}
                  timezone={order.eventTimezone}
                  accountLost={order.paymentMode === "RAZORPAY_CONNECT"}
                  onChanged={onRetried}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// The refund form — full / partial / goodwill
// ─────────────────────────────────────────────────────────────────────────────

type Mode = "full" | "partial" | "goodwill";

function newGoodwillKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `gw-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function RefundForm({
  order,
  remainingPaise,
  onIssued,
}: {
  order: OrderDetail;
  remainingPaise: number;
  onIssued: () => void;
}) {
  const router = useRouter();
  const eligibleTickets = order.tickets.filter((t) => t.status === "ISSUED" && t.checkedInAt === null);
  const eligibleCount = eligibleTickets.length;
  const totalTickets = order.tickets.length;

  const [mode, setMode] = useState<Mode>(eligibleCount > 0 ? "full" : "goodwill");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [amountRupees, setAmountRupees] = useState("");
  const [reason, setReason] = useState("");
  // Generated once when the goodwill form is opened, not per submit — see the file header and
  // PLAN-REFUNDS-SCANNER.md §R4: regenerating this per click turns a double-click into two real
  // refunds, because the money-only path has no ticket-void latch to protect it.
  const [goodwillKey, setGoodwillKey] = useState<string>(() => newGoodwillKey());
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** Opened when the API answers `GATEWAY_UNREFUNDABLE`. Nothing has been voided at that point. */
  const [offlineConfirmOpen, setOfflineConfirmOpen] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSkips, setSubmitSkips] = useState<RefundTicketSkipDto[]>([]);
  const [lastResult, setLastResult] = useState<RefundCreateDto | null>(null);

  function switchMode(next: Mode) {
    setMode(next);
    setSubmitError(null);
    setSubmitSkips([]);
    setLastResult(null);
    setUnderstood(false);
    if (next === "goodwill") setGoodwillKey(newGoodwillKey());
  }

  const amount = mode === "goodwill" ? rupeesToPaise(amountRupees) : null;
  const amountPaise = amount && amount.ok ? amount.paise : null;
  const amountExceedsRemaining = amountPaise !== null && amountPaise > remainingPaise;
  // The dangerous case: a goodwill refund that uses up everything left on the order. No ticket
  // is voided by this mode, so once `remainingPaise` hits zero every still-issued ticket's seat
  // is unrecoverable — there is no money left for a later refund to attach a void to.
  const dangerous = mode === "goodwill" && amountPaise !== null && amountPaise === remainingPaise;

  const formBlocked =
    submitting ||
    (mode === "partial" && selected.size === 0) ||
    (mode === "goodwill" && (!amount || !amount.ok || amountExceedsRemaining));

  function validationMessage(): string | null {
    if (mode === "partial" && selected.size === 0) return "Select at least one ticket to refund";
    if (mode === "goodwill") {
      if (!amountRupees.trim()) return "Enter an amount to refund";
      if (amount && !amount.ok) return amount.error;
      if (amountExceedsRemaining) return "That is more than this order has left to refund";
    }
    return null;
  }

  function openConfirm() {
    const problem = validationMessage();
    if (problem) {
      setSubmitError(problem);
      return;
    }
    setSubmitError(null);
    setConfirmOpen(true);
  }

  /**
   * @param acknowledgeOffline set only by the second submit, after the organizer has read the
   *   `GATEWAY_UNREFUNDABLE` warning and chosen to take on returning the money by hand.
   */
  async function submit(acknowledgeOffline = false) {
    if (submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    setSubmitSkips([]);

    const ack = acknowledgeOffline ? { acknowledgeOfflineRefund: true } : {};
    const body =
      mode === "full"
        ? { orderId: order.id, reason: reason.trim() || undefined, ...ack }
        : mode === "partial"
          ? {
              orderId: order.id,
              ticketIds: [...selected],
              reason: reason.trim() || undefined,
              ...ack,
            }
          : {
              orderId: order.id,
              ticketIds: [] as string[],
              amountPaise: amountPaise ?? 0,
              reason: reason.trim() || undefined,
              idempotencyKey: goodwillKey,
              ...ack,
            };

    const res = await postRefund(body);
    setSubmitting(false);
    setConfirmOpen(false);
    // Closed unconditionally; the GATEWAY_UNREFUNDABLE branch below re-opens it.
    setOfflineConfirmOpen(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      // The order was settled outside Razorpay. Nothing has been voided — the guard runs before
      // the void — so this is a question, not a failure, and it is asked once rather than
      // silently answered on the organizer's behalf.
      if (res.reason === "GATEWAY_UNREFUNDABLE") {
        setOfflineConfirmOpen(true);
        return;
      }
      setSubmitError(res.error);
      setSubmitSkips(res.skipped);
      return;
    }

    setLastResult(res.data);
    toast.success(
      res.data.alreadyQueued
        ? "This refund was already queued"
        : `Refund of ${formatPaise(res.data.refund.amountPaise)} queued`
    );
    setSelected(new Set());
    setAmountRupees("");
    setReason("");
    setUnderstood(false);
    if (mode === "goodwill") setGoodwillKey(newGoodwillKey());
    onIssued();
  }

  return (
    <div className="space-y-4">
      <h3 className="text-sm font-semibold">Issue a refund</h3>

      <fieldset className="space-y-2">
        <legend className="label-caps text-[var(--ink-muted)]">What to refund</legend>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-base)] border border-[var(--line)] px-3.5 py-2 has-[:checked]:border-[var(--violet-glow)] has-[:checked]:bg-[var(--surface-raised)] has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50">
            <input
              type="radio"
              name="refund-mode"
              value="full"
              checked={mode === "full"}
              onChange={() => switchMode("full")}
              disabled={eligibleCount === 0}
              className="size-4 shrink-0 accent-[var(--violet-glow)] focus-visible:ring-2 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            />
            <span>
              <span className="block font-medium">Refund everything eligible</span>
              <span className="block text-xs text-[var(--ink-muted)]">
                {eligibleCount} of {totalTickets} ticket{totalTickets === 1 ? "" : "s"} can still be voided
              </span>
            </span>
          </label>

          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-base)] border border-[var(--line)] px-3.5 py-2 has-[:checked]:border-[var(--violet-glow)] has-[:checked]:bg-[var(--surface-raised)] has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50">
            <input
              type="radio"
              name="refund-mode"
              value="partial"
              checked={mode === "partial"}
              onChange={() => switchMode("partial")}
              disabled={eligibleCount === 0}
              className="size-4 shrink-0 accent-[var(--violet-glow)] focus-visible:ring-2 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            />
            <span>
              <span className="block font-medium">Choose tickets</span>
              <span className="block text-xs text-[var(--ink-muted)]">Refund a subset, by attendee</span>
            </span>
          </label>

          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-base)] border border-[var(--line)] px-3.5 py-2 has-[:checked]:border-[var(--violet-glow)] has-[:checked]:bg-[var(--surface-raised)]">
            <input
              type="radio"
              name="refund-mode"
              value="goodwill"
              checked={mode === "goodwill"}
              onChange={() => switchMode("goodwill")}
              className="size-4 shrink-0 accent-[var(--violet-glow)] focus-visible:ring-2 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
            />
            <span>
              <span className="block font-medium">Money only (goodwill)</span>
              <span className="block text-xs text-[var(--ink-muted)]">
                Returns money without voiding any ticket
              </span>
            </span>
          </label>
        </div>
      </fieldset>

      {mode === "partial" ? (
        <div className="space-y-2">
          <p className="label-caps text-[var(--ink-muted)]">Tickets</p>
          <ul className="max-h-72 space-y-1.5 overflow-y-auto rounded-[var(--radius-base)] border border-[var(--line)] p-2">
            {order.tickets.map((t) => {
              const eligible = t.status === "ISSUED" && t.checkedInAt === null;
              const checked = selected.has(t.id);
              return (
                <li key={t.id}>
                  <label
                    className={`flex min-h-11 items-center justify-between gap-3 rounded-[var(--radius-base)] px-2.5 py-2 ${
                      eligible ? "cursor-pointer hover:bg-[var(--surface-raised)]" : "opacity-60"
                    }`}
                  >
                    <span className="flex items-center gap-3">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!eligible}
                        onChange={(e) => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(t.id);
                            else next.delete(t.id);
                            return next;
                          });
                        }}
                        className="size-4 shrink-0 accent-[var(--violet-glow)] focus-visible:ring-2 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
                      />
                      <span>
                        <span className="block font-medium">{t.attendeeName}</span>
                        <span className="block font-mono text-xs text-[var(--ink-muted)]">
                          {t.code} · {t.tierName}
                          {!eligible
                            ? t.checkedInAt
                              ? ` · scanned ${formatDateTime(t.checkedInAt, order.eventTimezone)}`
                              : " · already refunded"
                            : ""}
                        </span>
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      <TicketStatusBadge status={t.status} />
                      <span className="numeric text-sm">{formatPaise(t.unitPricePaise)}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {mode === "goodwill" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="goodwill-amount"
            label="Amount to refund (₹)"
            required
            hint={`Up to ${formatPaise(remainingPaise)} remaining on this order.`}
          >
            <Input
              {...fieldA11y("goodwill-amount", true)}
              inputMode="decimal"
              value={amountRupees}
              onChange={(e) => {
                setAmountRupees(e.target.value);
                setUnderstood(false);
              }}
              placeholder={paiseToRupeeInput(remainingPaise)}
            />
          </Field>
        </div>
      ) : null}

      <Field id="refund-reason" label="Reason" hint="Internal note — not shown to the buyer.">
        <Input
          {...fieldA11y("refund-reason", true)}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Event postponed, attendee no-show waiver, …"
        />
      </Field>

      <FormError message={submitError} />
      {submitSkips.length > 0 ? (
        <div
          role="alert"
          className="space-y-1 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
        >
          {submitSkips.map((s) => (
            <p key={s.ticketId}>{skipMessage(s, order.eventTimezone)}</p>
          ))}
        </div>
      ) : null}

      {lastResult ? (
        <div className="space-y-1 rounded-[var(--radius-base)] border border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_92%)] px-4 py-3 text-sm">
          <p className="font-semibold">
            {lastResult.alreadyQueued
              ? "This refund was already queued."
              : `Refund of ${formatPaise(lastResult.refund.amountPaise)} queued.`}
          </p>
          {lastResult.quote && lastResult.quote.ticketIds.length > 0 ? (
            <p>
              {lastResult.quote.ticketIds.length} ticket
              {lastResult.quote.ticketIds.length === 1 ? "" : "s"} voided.
            </p>
          ) : null}
          {lastResult.skipped.map((s) => (
            <p key={s.ticketId}>{skipMessage(s, order.eventTimezone)}</p>
          ))}
        </div>
      ) : null}

      <Button type="button" onClick={openConfirm} disabled={formBlocked}>
        {mode === "full"
          ? "Refund everything eligible"
          : mode === "partial"
            ? `Refund ${selected.size} ticket${selected.size === 1 ? "" : "s"}`
            : "Send goodwill refund"}
      </Button>

      <Dialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!submitting) setConfirmOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {dangerous ? (
                <AlertTriangle aria-hidden="true" className="size-5 text-[var(--critical)]" />
              ) : null}
              Confirm refund
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 text-[var(--ink)]">
                {mode === "full" ? (
                  <p>
                    This refunds every ticket that can still be voided ({eligibleCount} of {totalTickets})
                    on order {order.reference} and returns money to the buyer through Razorpay. Voided
                    tickets stop working at the door immediately.
                  </p>
                ) : mode === "partial" ? (
                  <p>
                    This permanently voids {selected.size} selected ticket{selected.size === 1 ? "" : "s"} on
                    order {order.reference} — they stop working at the door — and returns the corresponding
                    money to the buyer through Razorpay.
                  </p>
                ) : dangerous ? (
                  <>
                    <p className="font-semibold text-[var(--critical)]">
                      This returns the entire remaining balance of order {order.reference} without voiding
                      any ticket.
                    </p>
                    <p>
                      All {eligibleCount} still-issued ticket{eligibleCount === 1 ? "" : "s"} on this order
                      stay valid and can still be scanned at the door. Because this uses up everything left
                      to refund, there is no money remaining for a later refund to attach a void to —
                      {eligibleCount === 1 ? " that seat" : " those seats"} will show as sold forever, even
                      though the order itself is fully refunded. This cannot be undone.
                    </p>
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={understood}
                        onChange={(e) => setUnderstood(e.target.checked)}
                        className="mt-0.5 size-4 shrink-0 accent-[var(--critical)] focus-visible:ring-2 focus-visible:ring-[var(--critical)] focus-visible:outline-none"
                      />
                      I understand this permanently strands {eligibleCount} seat
                      {eligibleCount === 1 ? "" : "s"} and cannot be undone.
                    </label>
                  </>
                ) : (
                  <p>
                    This returns {amountPaise !== null ? formatPaise(amountPaise) : "the entered amount"} to
                    the buyer on order {order.reference} without voiding any ticket — every ticket on this
                    order stays valid.
                  </p>
                )}
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirmOpen(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={dangerous ? "destructive" : "default"}
              onClick={() => void submit()}
              disabled={submitting || (dangerous && !understood)}
              aria-busy={submitting}
            >
              {submitting ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Refunding…
                </>
              ) : (
                "Confirm refund"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/*
        Settled outside Razorpay.

        Reached only when the API refused with `GATEWAY_UNREFUNDABLE`, which runs *before* the
        void — so at this moment nothing has changed: every ticket is still valid and no seat has
        moved. That is the whole point of asking here rather than discovering it afterwards. The
        failure this replaces left a real attendee with a dead ticket and no refund, while the
        order read REFUNDED and no alert fired.
      */}
      <Dialog
        open={offlineConfirmOpen}
        onOpenChange={(open) => {
          if (!submitting) setOfflineConfirmOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangle aria-hidden="true" className="size-5 text-[var(--critical)]" />
              This money cannot be returned automatically
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 text-[var(--ink)]">
                <p>
                  {order.paymentMode === "RAZORPAY_CONNECT"
                    ? `Order ${order.reference} was paid to a Razorpay account that is no longer connected, so we cannot refund it from there.`
                    : `Order ${order.reference} was settled outside Razorpay, so the gateway has no payment to refund against.`} <strong>Nothing has been changed yet.</strong>
                </p>
                <p>
                  If you continue, the tickets are voided and the seats are freed immediately, but
                  the money is <strong>not</strong> sent. Someone has to pay the buyer back through
                  whichever channel collected it, and the refund will stay on this order as an
                  outstanding liability until they do.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOfflineConfirmOpen(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void submit(true)}
              disabled={submitting}
              aria-busy={submitting}
            >
              {submitting ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Refunding…
                </>
              ) : (
                "Void tickets, pay by hand"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// The panel — summary + history + form
// ─────────────────────────────────────────────────────────────────────────────

export function RefundPanel({
  order,
  isOwner,
  offlineRefunds,
}: {
  order: OrderDetail;
  isOwner: boolean;
  /** `loadOfflineRefundState()` — keyed by refund id, `{}` when `!isOwner` (the caller skips
   *  the read entirely rather than fetch-and-hide it, matching `GET /api/refunds`'s own floor). */
  offlineRefunds: Record<string, OfflineRefundState>;
}) {
  const router = useRouter();
  const [summary, setSummary] = useState<OrderRefundSummaryDto | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(isOwner);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    if (!isOwner) return;
    setSummaryLoading(true);
    setSummaryError(null);
    const res = await api.get<OrderRefundSummaryDto>(`/api/refunds?orderId=${order.id}`);
    setSummaryLoading(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setSummaryError(res.error);
      return;
    }
    setSummary(res.data);
  }, [isOwner, order.id, router]);

  useEffect(() => {
    // Deferred inside an async IIFE rather than calling `loadSummary()` inline — same shape as
    // `scanner-screen.tsx`'s mount effect: setting state synchronously in the effect body
    // cascades a second render before the first paints.
    void (async () => {
      await loadSummary();
    })();
  }, [loadSummary]);

  if (!isOwner) {
    // `GET /api/refunds` requires OWNER, same as the write (CLAUDE.md's role ranking, and
    // PLAN-REFUNDS-SCANNER.md §R4 names refunds as the OWNER-only surface). This is a courtesy
    // hide, the same posture `DashboardNav` already takes with Billing/Settings for a MANAGER —
    // the route itself is the real guard. See the handoff's DEFERRED note on whether MANAGER
    // should get read access to refund history; this file does not change the route to decide.
    return (
      <Card>
        <CardHeader>
          <CardTitle>Refunds</CardTitle>
          <CardDescription>Only organization owners can issue or view refunds.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Refunds</CardTitle>
        <CardDescription>
          Every refund on this order, and the platform fee actually retained after each one.{" "}
          <HelpLink to="organizers/refunds" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {summaryLoading ? (
          <div
            aria-hidden="true"
            className="h-24 animate-pulse rounded-[var(--radius-base)] bg-[var(--surface-sunk)]"
          />
        ) : summaryError ? (
          <FormError message={summaryError} />
        ) : summary ? (
          <>
            <dl className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <dt className="text-[var(--ink-muted)]">Order total</dt>
                <dd className="numeric font-medium">{formatPaise(summary.totalPaise)}</dd>
              </div>
              <div>
                <dt className="text-[var(--ink-muted)]">Refunded so far</dt>
                <dd className="numeric font-medium">{formatPaise(summary.refundedPaise)}</dd>
              </div>
              <div>
                <dt className="text-[var(--ink-muted)]">Remaining</dt>
                <dd className="numeric font-medium">{formatPaise(summary.remainingPaise)}</dd>
              </div>
              <div>
                <dt className="text-[var(--ink-muted)]">Platform fee retained</dt>
                <dd className="numeric font-medium">{formatPaise(summary.fee.retainedAfterPaise)}</dd>
              </div>
            </dl>
            <p className="text-xs text-[var(--ink-muted)]">
              Fee charged {formatPaise(summary.fee.chargedPaise)}, already returned{" "}
              {formatPaise(summary.fee.alreadyReturnedPaise)}. The platform fee is always returned in
              full on the first refund of an order — a money-only refund books against it before any
              ticket-value money, which can lower the fee retained even though it holds no ticket back.
            </p>

            <Separator />

            <div>
              <h3 className="text-sm font-semibold">Refund history</h3>
              <div className="mt-3">
                <RefundHistory
                  order={order}
                  refunds={summary.refunds}
                  offlineRefunds={offlineRefunds}
                  onRetried={() => {
                    void loadSummary();
                    router.refresh();
                  }}
                />
              </div>
            </div>

            {summary.remainingPaise > 0 &&
            (order.status === "PAID" || order.status === "PARTIALLY_REFUNDED") ? (
              <>
                <Separator />
                <RefundForm
                  order={order}
                  remainingPaise={summary.remainingPaise}
                  onIssued={() => {
                    void loadSummary();
                    router.refresh();
                  }}
                />
              </>
            ) : (
              <p className="text-sm text-[var(--ink-muted)]">
                {summary.remainingPaise <= 0
                  ? "This order has been refunded in full. There is nothing left to return."
                  : "Only a paid order can be refunded."}
              </p>
            )}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
