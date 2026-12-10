"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Loader2, ShieldCheck, XCircle } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { formatDateTime, formatPaise } from "@/components/format";
import { CopyButton } from "@/components/copy-button";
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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { OrderDetail, OrderVerificationHistoryEntry } from "@/components/dashboard/data";
import { orderLiveBase, useOrderLive } from "@/components/dashboard/order-live-state";
import { useRefreshAfterMutation } from "@/components/use-refresh-after-mutation";
import { HelpLink } from "@/components/help/help-link";
import { WhatsappForwardButton } from "@/components/dashboard/whatsapp-forward-button";

/**
 * The organizer-facing half of direct-UPI collection — turning a buyer's claimed UTR into real
 * tickets, or clearing it so they can try again.
 *
 * There is no gateway on this rail (CLAUDE.md "Direct UPI collection"), so **Verify is the only
 * path from a claim to a ticket** — it calls `POST /api/orders/[id]/verify-payment`, which
 * delegates to the same `markOrderPaidManually()` every other manual-settlement order runs
 * through, so a UPI order is minted, answered and delivered by exactly the code a Razorpay
 * webhook runs elsewhere. That is also why this action is irreversible: unlike a refund, which
 * voids a ticket that already exists, Verify is the mint itself.
 *
 * **Recipients are read from the API response, never re-derived.** CLAUDE.md is explicit that a
 * panel naming an address the send skipped sends the organizer to the wrong inbox — the same
 * reasoning `DeliveryPanel` and `ResendButton` already follow for `groupByCurrentHolder()`. This
 * panel has nothing to derive from anyway: `OrderVerifyDto.recipients` is the only place the
 * addresses tickets were actually mailed to exist, this early.
 *
 * **Both outcomes now offer a WhatsApp message, right where the decision was just made** — this is
 * the moment a buyer is actually watching their phone, and it is also the moment the organizer has
 * the fewest clicks left in them. Verify offers the `ticket` forward (the tickets this action just
 * minted); Reject offers `claim-rejected` (no tickets exist, so there is nothing else to forward).
 * Both go through the same `WhatsappForwardButton` the delivery panel already uses — it reveals a
 * `wa.me` link rather than sending anything itself, so nothing here needs the hub, an opt-in row,
 * or a template.
 */

type OrderVerifyDto = {
  orderId: string;
  status: string;
  ticketCount: number;
  verifiedAt: string;
  recipients: string[];
};

type OrderRejectDto = {
  orderId: string;
  clearedUtr: string | null;
  rejectedAt: string;
};

const IST = "Asia/Kolkata";

/** A decision this session just made, shown until the refreshed history has caught up. */
type LocalEntry = { base: string; entry: OrderVerificationHistoryEntry };

const historyKey = (h: OrderVerificationHistoryEntry[]) => {
  const last = h[h.length - 1];
  return `${h.length}|${last ? `${last.action}|${last.at}` : ""}`;
};

export function UpiVerifyPanel({
  order,
  history = [],
}: {
  order: OrderDetail;
  history?: OrderVerificationHistoryEntry[];
}) {
  const router = useRouter();
  // Prefer the page-level provider so the header badge and "Paid" cell share this refresh's
  // `refreshing` flag; fall back to a private one wherever the panel is mounted bare.
  const own = useRefreshAfterMutation();
  const live = useOrderLive();
  const { refresh, refreshing } = live ?? own;
  const [local, setLocal] = useState<LocalEntry | null>(null);

  const [note, setNote] = useState("");
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [busy, setBusy] = useState<"verify" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<OrderVerifyDto | null>(null);
  const [rejectResult, setRejectResult] = useState<OrderRejectDto | null>(null);

  // Not a UPI order, or one with no claim on file — and not something this render just did
  // itself. The second half of that check matters for Reject specifically: `rejectUpiClaim()`
  // NULLs `upiUtr` server-side, so the `router.refresh()` below would otherwise make this whole
  // panel disappear the instant the confirmation it exists to show would first render.
  if (order.paymentMode !== "UPI_VPA") return null;
  // History keeps the panel on screen after a reject-and-reload: the reject NULLs `upiUtr`, and
  // hiding the panel would hide the only record of who rejected what and why.
  if (order.upiUtr === null && !rejectResult && !verifyResult && history.length === 0) return null;

  // What the server says, then what this session has just done — `verifyResult` / `rejectResult`
  // are held in state, so the buttons go and the verdict shows the instant the API answers,
  // rather than after a refresh that on production latency takes seconds (QA P2-4).
  const pending =
    order.status === "PENDING" &&
    order.verifiedAt === null &&
    order.upiUtr !== null &&
    !verifyResult &&
    !rejectResult;

  // Drop the local line the moment the refreshed history differs from the one it was made against.
  const shown = local && local.base === historyKey(history) ? [...history, local.entry] : history;

  async function verify() {
    setBusy("verify");
    setError(null);
    const res = await api.post<OrderVerifyDto>(`/api/orders/${order.id}/verify-payment`, {
      ...(note.trim() ? { note: note.trim() } : {}),
    });
    setBusy(null);
    setVerifyOpen(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/orders");
        return;
      }
      setError(res.error);
      return;
    }

    setVerifyResult(res.data);
    setLocal({
      base: historyKey(history),
      entry: {
        action: "VERIFIED",
        at: res.data.verifiedAt,
        actor: "You",
        note: note.trim() || null,
        utr: order.upiUtr,
      },
    });
    live?.apply(orderLiveBase(order.status, order.paidAt), {
      status: "PAID",
      paidAt: res.data.verifiedAt,
    });
    toast.success(
      `Verified — ${res.data.ticketCount} ticket${res.data.ticketCount === 1 ? "" : "s"} issued`
    );
    setNote("");
    refresh();
  }

  async function reject() {
    setBusy("reject");
    setError(null);
    const res = await api.post<OrderRejectDto>(`/api/orders/${order.id}/reject-payment`, {
      ...(note.trim() ? { note: note.trim() } : {}),
    });
    setBusy(null);
    setRejectOpen(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/orders");
        return;
      }
      setError(res.error);
      return;
    }

    setRejectResult(res.data);
    setLocal({
      base: historyKey(history),
      entry: {
        action: "REJECTED",
        at: res.data.rejectedAt,
        actor: "You",
        note: note.trim() || null,
        utr: res.data.clearedUtr,
      },
    });
    toast.success("Claim rejected — the reference has been cleared");
    setNote("");
    refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>UPI payment verification</CardTitle>
        <CardDescription>
          The buyer paid the organizer&rsquo;s UPI id directly. There is no gateway on this rail —
          this is the only thing that turns their claim into a ticket.{" "}
          <HelpLink to="organizers/verifying-a-upi-payment" />
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {order.upiUtr !== null ? (
          <dl className="grid gap-4 text-sm sm:grid-cols-2">
            <div className="sm:col-span-2">
              <dt className="text-[var(--ink-muted)]">Submitted UTR</dt>
              <dd className="mt-1 flex flex-wrap items-center gap-2">
                <span className="numeric text-lg font-bold break-all">{order.upiUtr}</span>
                <CopyButton value={order.upiUtr} label="Copy UTR" />
              </dd>
            </div>
            <div>
              <dt className="text-[var(--ink-muted)]">Amount to match</dt>
              <dd className="numeric font-medium">{formatPaise(order.totalPaise)}</dd>
            </div>
            <div>
              <dt className="text-[var(--ink-muted)]">Buyer</dt>
              <dd>
                {order.buyerName}
                <span className="block text-xs text-[var(--ink-muted)]">{order.buyerEmail}</span>
              </dd>
            </div>
            <div>
              <dt className="text-[var(--ink-muted)]">Claimed</dt>
              <dd>{order.paymentClaimedAt ? formatDateTime(order.paymentClaimedAt, IST) : "—"}</dd>
            </div>
          </dl>
        ) : null}

        {error ? (
          <p
            role="alert"
            className="flex gap-2 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
          >
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--critical)]" />
            <span>{error}</span>
          </p>
        ) : null}

        {verifyResult ? (
          <div className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_92%)] px-4 py-3 text-sm">
            <CheckCircle2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-[var(--positive)]" />
            <div className="space-y-1">
              <p className="font-semibold text-[var(--positive)]">
                Verified — {verifyResult.ticketCount} ticket
                {verifyResult.ticketCount === 1 ? "" : "s"} issued
              </p>
              <p className="text-[var(--ink-muted)]">
                {formatDateTime(verifyResult.verifiedAt, IST)}. Emailed to{" "}
                {verifyResult.recipients.length > 0 ? verifyResult.recipients.join(", ") : "the buyer"}.
              </p>
              {/*
                The tickets `verify()` just minted, forwardable from the organizer's own WhatsApp —
                right while the buyer is still watching their phone for a confirmation.
              */}
              <WhatsappForwardButton orderId={order.id} kind="ticket" />
            </div>
          </div>
        ) : rejectResult ? (
          <div className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-4 py-3 text-sm">
            <XCircle aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-[var(--warning)]" />
            <div className="space-y-1">
              <p className="font-semibold text-[var(--warning)]">Claim rejected</p>
              <p className="text-[var(--ink-muted)]">
                {formatDateTime(rejectResult.rejectedAt, IST)}. The reference
                {rejectResult.clearedUtr ? ` (${rejectResult.clearedUtr})` : ""} has been cleared
                from this order — the buyer can submit a corrected one from their checkout page.
                No ticket has been issued.
              </p>
              {/*
                No link in this message — there is nothing to send someone to yet, only a reason to
                go back and retype the reference on the same checkout tab.
              */}
              <WhatsappForwardButton orderId={order.id} kind="claim-rejected" />
            </div>
          </div>
        ) : order.verifiedAt !== null && shown.length === 0 ? (
          <div className="flex gap-3 rounded-[var(--radius-base)] border border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_92%)] px-4 py-3 text-sm">
            <CheckCircle2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-[var(--positive)]" />
            <p className="text-[var(--ink-muted)]">
              Verified {formatDateTime(order.verifiedAt, IST)}.
            </p>
          </div>
        ) : null}

        {refreshing ? (
          <p
            role="status"
            data-testid="upi-refreshing"
            className="flex items-center gap-2 text-sm text-[var(--ink-muted)]"
          >
            <Loader2 aria-hidden="true" className="size-4 animate-spin" />
            Updating order…
          </p>
        ) : null}

        {shown.length > 0 ? (
          <div className="space-y-2 border-t border-[var(--line)] pt-4">
            <h3 className="text-sm font-semibold">Verification history</h3>
            <ul data-testid="upi-verification-history" className="space-y-1.5 text-sm">
              {shown.map((h, i) => (
                <li key={`${h.action}-${h.at}-${i}`} data-testid="upi-verification-entry">
                  <span
                    className={
                      h.action === "VERIFIED"
                        ? "font-medium text-[var(--positive)]"
                        : "font-medium text-[var(--warning)]"
                    }
                  >
                    {h.action === "VERIFIED" ? "Verified" : "Rejected"}
                  </span>{" "}
                  {formatDateTime(h.at, IST)} by {h.actor}
                  {h.note ? <> &mdash; {h.note}</> : null}
                  {h.action === "REJECTED" && h.utr ? (
                    <span className="text-[var(--ink-muted)]"> (UTR {h.utr})</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {pending ? (
          <div className="space-y-3 border-t border-[var(--line)] pt-4">
            <div className="space-y-1.5">
              <Label htmlFor="upi-verify-note">Note (optional)</Label>
              <Textarea
                id="upi-verify-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                rows={2}
                placeholder="Matched HDFC statement 14/08, or why you're rejecting this…"
                disabled={busy !== null}
              />
              <p className="text-xs text-[var(--ink-muted)]">
                Internal record of who confirmed this and why — not shown to the buyer.
              </p>
            </div>

            <div className="flex flex-wrap gap-3">
              <Button
                type="button"
                data-testid="upi-verify"
                onClick={() => setVerifyOpen(true)}
                disabled={busy !== null}
              >
                <ShieldCheck aria-hidden="true" className="size-4" />
                Verify payment
              </Button>
              <Button
                type="button"
                variant="outline"
                data-testid="upi-reject"
                onClick={() => setRejectOpen(true)}
                disabled={busy !== null}
              >
                <XCircle aria-hidden="true" className="size-4" />
                Reject
              </Button>
            </div>
          </div>
        ) : null}
      </CardContent>

      {/* Verify — irreversible, mints real tickets. The weight of the button below matches the
          weight of the consequence: this is the only path from a claim to a ticket on this rail. */}
      <Dialog open={verifyOpen} onOpenChange={(open) => { if (busy === null) setVerifyOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldCheck aria-hidden="true" className="size-5 text-[var(--positive)]" />
              Confirm you have seen this payment
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 text-[var(--ink)]">
                <p>
                  This confirms that UTR <strong className="numeric">{order.upiUtr}</strong> for{" "}
                  <strong>{formatPaise(order.totalPaise)}</strong> is genuinely in your bank
                  account, matching order {order.reference}.
                </p>
                <p className="font-semibold">
                  This cannot be undone. It mints real tickets and emails them immediately — check
                  your bank app before confirming, not after.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setVerifyOpen(false)} disabled={busy !== null}>
              Cancel
            </Button>
            <Button type="button" onClick={() => void verify()} disabled={busy !== null} aria-busy={busy === "verify"}>
              {busy === "verify" ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Verifying…
                </>
              ) : (
                "Yes — I've seen this payment, issue tickets"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Reject — clears the UTR so the buyer can submit a corrected one. Nothing is minted. */}
      <Dialog open={rejectOpen} onOpenChange={(open) => { if (busy === null) setRejectOpen(open); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <XCircle aria-hidden="true" className="size-5 text-[var(--warning)]" />
              Reject this reference?
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 text-[var(--ink)]">
                <p>
                  This clears UTR <strong className="numeric">{order.upiUtr}</strong> from order{" "}
                  {order.reference}. No ticket is issued and no money moves. The buyer is not
                  notified automatically; after rejecting, use &ldquo;Tell them it didn&apos;t
                  match&rdquo; to message them on WhatsApp. They can then submit a corrected
                  reference from their checkout page.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRejectOpen(false)} disabled={busy !== null}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void reject()}
              disabled={busy !== null}
              aria-busy={busy === "reject"}
            >
              {busy === "reject" ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Rejecting…
                </>
              ) : (
                "Reject and clear reference"
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
