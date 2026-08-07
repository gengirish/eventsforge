"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Loader2, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime, formatPaise, paiseToRupeeInput, rupeesToPaise } from "@/components/format";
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
import type {
  OrderRefundSummaryDto,
  QueuedRefundDto,
  RefundCreateDto,
  RefundRetryDto,
  RefundTicketSkipDto,
} from "@/app/api/_dto";
import type { RefundErrorDto } from "@/app/api/refunds/route";
import type { OrderDetail } from "@/components/dashboard/data";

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
// Refund history
// ─────────────────────────────────────────────────────────────────────────────

function RefundHistory({
  refunds,
  onRetried,
}: {
  refunds: QueuedRefundDto[];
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
        {refunds.map((refund) => (
          <li
            key={refund.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-base)] border border-[var(--line)] px-3.5 py-3"
          >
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
            </div>
            {refund.status === "FAILED" ? (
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
          </li>
        ))}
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
                  Order {order.reference} was settled outside Razorpay, so the gateway has no
                  payment to refund against. <strong>Nothing has been changed yet.</strong>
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

export function RefundPanel({ order, isOwner }: { order: OrderDetail; isOwner: boolean }) {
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
          Every refund on this order, and the platform fee actually retained after each one.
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
                <RefundHistory refunds={summary.refunds} onRetried={() => void loadSummary()} />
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
