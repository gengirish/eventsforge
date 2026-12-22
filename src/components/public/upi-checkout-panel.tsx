"use client";

import { useEffect, useId, useRef, useState } from "react";
import QRCode from "qrcode";
import { AlertTriangle, Download, ExternalLink, Loader2 } from "lucide-react";
import { formatDateTime, formatPaise, formatTime12, zoneLabel } from "@/components/format";
import { Labelled } from "@/components/public/registration-fields";
import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { useErrorFocus } from "@/components/use-error-focus";
import { Input } from "@/components/ui/input";
import { describeUtrInput, normalizeUtr, upiTapLink } from "@/lib/upi";
import { HelpLink } from "@/components/help/help-link";

/**
 * The direct-UPI branch of checkout — rendered instead of the Razorpay handoff when
 * `HoldDto.upi` is non-null.
 *
 * There is no webhook on this rail (CLAUDE.md "Direct UPI collection"), so the only thing this
 * component can honestly report after a claim is "recorded, not confirmed" — an organizer has
 * to read a bank statement before a ticket exists. Every string on the post-claim screen is
 * chosen against that fact: it must not read like success, because the failure mode of getting
 * that wrong is someone arriving at a door holding nothing.
 *
 * The QR is generated **client-side** from `intentUri`, deliberately not through
 * `src/lib/qr-label/` — that renders a *captioned ticket* QR baked server-side for a
 * `TICKET_SIGNING_SECRET` payload, and confusing the two would either leak the signing key to
 * the browser or ship a caption for a ticket that does not exist yet. This is a plain payment
 * QR, generated the same way `/t/[token]`'s own plain-QR fallback is: `scale:` (px per module,
 * integer-clean at every symbol version), never `width:` (a pixel target `qrcode` reaches by
 * nearest-neighbour, unevenly), and `margin: 4` — ISO/IEC 18004's quiet zone, baked into the
 * pixels rather than left to CSS padding that would not survive a screenshot.
 */

const QR_SCALE = 8;
const QR_MARGIN = 4;

export type UpiHold = {
  intentUri: string;
  vpa: string;
  /** The UPI account holder (`pn=`); shown as a secondary line when it differs. */
  payeeName: string;
  /** The organization the buyer bought from — the headline. */
  organizerName: string;
  amountPaise: number;
  reference: string;
};

type UpiClaimSuccess = {
  orderId: string;
  reference: string;
  utr: string;
  claimedAt: string;
  alreadyClaimed: boolean;
};

type ClaimReason =
  | "INVALID_UTR"
  | "ORDER_NOT_FOUND"
  | "ORDER_NOT_PENDING"
  | "NOT_UPI_ORDER"
  | "FREE_ORDER"
  | "ALREADY_CLAIMED"
  | "UTR_ALREADY_USED"
  | "WRITE_FAILED";

const CLAIM_REASON_MESSAGES: Record<ClaimReason, string> = {
  INVALID_UTR:
    "That doesn't look like a 12-digit UTR. Check your UPI app's transaction history and enter it exactly as shown, with no spaces or extra characters.",
  ORDER_NOT_FOUND: "We could not find this order. Refresh the page and start again from the event listing.",
  ORDER_NOT_PENDING:
    "This order is no longer pending — it may already be confirmed, cancelled, or its hold has expired. Refresh the page to see its current status.",
  NOT_UPI_ORDER: "This order is not on the direct UPI rail — there is nothing to submit here.",
  FREE_ORDER: "This order has nothing to pay — no payment reference is needed.",
  ALREADY_CLAIMED:
    "You've already submitted a different reference for this order. If you paid again by mistake, contact the organizer rather than submitting a second one here.",
  UTR_ALREADY_USED:
    "That reference is already recorded against another order — check you copied the right transaction ID from your UPI app.",
  WRITE_FAILED: "Something went wrong recording your payment. Please try again in a moment.",
};

type PostClaimResult =
  | { ok: true; data: UpiClaimSuccess }
  | { ok: false; status: number; error: string; reason: ClaimReason | null };

async function postUpiClaim(body: { orderId: string; utr: string }): Promise<PostClaimResult> {
  let res: Response;
  try {
    res = await fetch("/api/checkout/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return {
      ok: false,
      status: 0,
      error: "Could not reach the server. Check your connection and try again.",
      reason: null,
    };
  }

  let parsed: { success: true; data: UpiClaimSuccess } | { success: false; error: string; reason?: ClaimReason } | null =
    null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }

  if (parsed?.success) return { ok: true, data: parsed.data };
  if (parsed && parsed.success === false) {
    return { ok: false, status: res.status, error: parsed.error, reason: parsed.reason ?? null };
  }
  return {
    ok: false,
    status: res.status,
    error: `Something went wrong (${res.status})`,
    reason: null,
  };
}

type QrState = { intentUri: string; dataUri: string | null; side: number | null; failed: boolean };

/** The QR image, generated on mount and whenever the intent URI changes. Never throws. */
function usePaymentQr(intentUri: string): { dataUri: string | null; side: number | null; failed: boolean } {
  const [state, setState] = useState<QrState>(() => ({
    intentUri,
    dataUri: null,
    side: null,
    failed: false,
  }));

  // Reset *during render* when the input changes, not in an effect — the same pattern
  // `order-filters.tsx` uses to sync from the URL (react.dev, "You Might Not Need an Effect").
  // An effect that calls `setState` synchronously in its body is a cascading extra commit; this
  // adjustment lands in the same commit as the prop change instead.
  if (state.intentUri !== intentUri) {
    setState({ intentUri, dataUri: null, side: null, failed: false });
  }

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const uri = await QRCode.toDataURL(intentUri, {
          errorCorrectionLevel: "M",
          margin: QR_MARGIN,
          scale: QR_SCALE,
          color: { dark: "#000000FF", light: "#FFFFFFFF" },
        });
        const modules = QRCode.create(intentUri, { errorCorrectionLevel: "M" }).modules.size;
        if (!cancelled) {
          setState({ intentUri, dataUri: uri, side: (modules + QR_MARGIN * 2) * QR_SCALE, failed: false });
        }
      } catch {
        if (!cancelled) setState({ intentUri, dataUri: null, side: null, failed: true });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [intentUri]);

  return { dataUri: state.dataUri, side: state.side, failed: state.failed };
}

type CancelReason = "ORDER_NOT_FOUND" | "ORDER_NOT_PENDING" | "NOT_UPI_ORDER" | "PAYMENT_CLAIMED";

/** `POST /api/checkout/cancel`. Never throws; the server's sentence is shown verbatim. */
type CancelOutcome =
  | { ok: true }
  | { ok: false; error: string; reason: CancelReason | null }
  /** The request may or may not have reached the server — the order's state is unknown. */
  | { ok: false; unknown: true };

async function postCancelOnce(orderId: string): Promise<CancelOutcome> {
  let res: Response;
  try {
    res = await fetch("/api/checkout/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId }),
    });
  } catch {
    return { ok: false, unknown: true };
  }
  const body = (await res.json().catch(() => null)) as
    | { success: true }
    | { success: false; error?: string; reason?: CancelReason }
    | null;
  if (res.ok && body?.success) return { ok: true };
  if (res.status === 429) {
    return { ok: false, error: "Too many attempts. Wait a minute and try again.", reason: null };
  }
  const failure = body && body.success === false && body.reason ? body : null;
  // A refusal with a reason is a definite answer: nothing changed. Anything else (a 5xx, a body
  // that did not parse) may have committed the cancel before failing — the state is unknown.
  if (!failure) return { ok: false, unknown: true };
  return { ok: false, error: failure.error ?? "This order could not be released.", reason: failure.reason ?? null };
}

/**
 * Release the order, never telling the buyer "your seats are still held" unless the server said
 * so. A lost response can hide a committed cancel, and a buyer told their seats are held then pays
 * an order `/claim` will refuse — money in the organizer's VPA, no ticket (review, 2026-12-09).
 * So an unknown outcome is retried once: the cancel is idempotent in effect, and a second answer
 * of ORDER_NOT_PENDING means the first one went through.
 */
async function postCancel(
  orderId: string
): Promise<{ ok: true } | { ok: false; error: string; reason: CancelReason | null }> {
  let outcome = await postCancelOnce(orderId);
  if (!outcome.ok && "unknown" in outcome) {
    await new Promise((r) => setTimeout(r, 1500));
    outcome = await postCancelOnce(orderId);
    if (!outcome.ok && !("unknown" in outcome) && outcome.reason === "ORDER_NOT_PENDING") {
      return { ok: true };
    }
  }
  if (outcome.ok) return outcome;
  if ("unknown" in outcome) {
    return {
      ok: false,
      error:
        "We couldn't confirm whether your seats were released. Don't pay for this order — start " +
        "over instead. Any seats still held free up automatically at the deadline.",
      reason: null,
    };
  }
  return outcome;
}

/**
 * Milliseconds until `expiresAt`, ticking once a second — `null` until the first client tick.
 *
 * The clock is read only inside the effect (the first tick is a zero-delay timeout, then an
 * interval), never during render, so no render depends on `Date.now()`: no hydration mismatch, and
 * no synchronous `setState` in an effect body for the React compiler lint to reject.
 */
function useCountdown(expiresAt: string): number | null {
  const [remaining, setRemaining] = useState<number | null>(null);
  useEffect(() => {
    const deadline = new Date(expiresAt).getTime();
    if (!Number.isFinite(deadline)) return;
    const tick = () => setRemaining(Math.max(0, deadline - Date.now()));
    const first = window.setTimeout(tick, 0);
    const every = window.setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [expiresAt]);
  return remaining;
}

/** `2:59:07` from an hour up, `4:05` below it. */
function formatRemaining(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function UpiCheckoutPanel({
  orderId,
  expiresAt,
  upi,
  timezone,
  quantity,
  buyerEmail,
  appliedPromo,
  onBack,
  onReleased,
}: {
  orderId: string;
  /** ISO instant — ~3 hours out on this rail, not the 10-minute gateway hold. */
  expiresAt: string;
  upi: UpiHold;
  /** The event's own IANA zone, so the deadline reads the same way the event's own times do. */
  timezone: string;
  quantity: number;
  buyerEmail: string;
  /** The discount the server applied, echoed from the hold. `null` when no code was used. */
  appliedPromo: { code: string; discountPaise: number } | null;
  /**
   * Leave this step WITHOUT releasing anything. Only offered once the server has said the order
   * is no longer open (so there is nothing to release) — every other exit goes through the
   * "Continue paying" / "Release seats and start over" choice.
   */
  onBack: () => void;
  /** The seats were released by `POST /api/checkout/cancel`; return to the form. */
  onReleased: () => void;
}) {
  const formId = useId();
  const { dataUri, side, failed } = usePaymentQr(upi.intentUri);
  const remaining = useCountdown(expiresAt);

  /**
   * Back opens a choice rather than leaving. Leaving silently stranded the seats for the whole
   * UPI hold and a retry took a second set (live test 2026-12-09, B4); releasing silently would
   * cancel the order of a buyer who has just paid in their UPI app and not yet typed the UTR.
   * So the buyer decides, with the deadline in front of them. Nothing here runs on unmount or
   * navigation — switching to a UPI app backgrounds this tab, and that must never cost the order.
   */
  const [leaving, setLeaving] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState<{ message: string; closed: boolean } | null>(
    null
  );
  const releaseErrorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(releaseErrorRef, releaseError?.message ?? null);

  async function release() {
    if (releasing) return;
    setReleasing(true);
    setReleaseError(null);
    const res = await postCancel(orderId);
    setReleasing(false);
    if (res.ok) {
      onReleased();
      return;
    }
    setReleaseError({
      message: res.error,
      // Nothing left to release: offer a plain way back instead of a button that cannot work.
      closed: res.reason === "ORDER_NOT_PENDING" || res.reason === "ORDER_NOT_FOUND",
    });
  }

  const [utrInput, setUtrInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * Announced *and* focused — see `useErrorFocus`. This is the rail with no callback: a
   * rejected UTR is the buyer's only signal that the twelve digits they copied out of a bank
   * app did not land, and it renders under a field they have already scrolled past.
   */
  const errorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(errorRef, error);
  const [claim, setClaim] = useState<UpiClaimSuccess | null>(null);

  const normalized = normalizeUtr(utrInput);
  const utrValid = normalized !== null;
  /** Why the submit button is disabled, said beside it. `null` once the reference is valid. */
  const utrHint = describeUtrInput(utrInput);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;

    if (!normalized) {
      setError("Enter the 12-digit UTR from your UPI app's transaction history.");
      return;
    }

    setError(null);
    setSubmitting(true);
    const res = await postUpiClaim({ orderId, utr: normalized });
    setSubmitting(false);

    if (!res.ok) {
      setError(res.reason ? CLAIM_REASON_MESSAGES[res.reason] : res.error);
      return;
    }

    setClaim(res.data);
  }

  // ── After a successful claim: the buyer does NOT have a ticket yet. ────────────────────────
  if (claim) {
    return (
      <div
        data-testid="upi-claim-pending"
        role="status"
        className="space-y-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] p-5"
      >
        <p className="font-[family-name:var(--font-display)] text-[19px] font-bold text-[var(--warning)]">
          Payment submitted — not confirmed yet
        </p>
        <p className="text-sm text-[var(--ink)]">
          {claim.alreadyClaimed
            ? "This reference was already on file for this order — nothing new was submitted."
            : "We've recorded your payment reference."}{" "}
          <strong>You do not have a ticket yet.</strong> The organizer checks this against their
          bank account by hand, and {quantity === 1 ? "your ticket" : `your ${quantity} tickets`}{" "}
          will be emailed to {buyerEmail ? <strong>{buyerEmail}</strong> : "you"} once they confirm
          it — this is usually within a day.{" "}
          <HelpLink to="attendees/paying-by-upi-and-what-the-utr-is" label="What happens next" />
        </p>
        <dl className="grid gap-3 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] p-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-xs text-[var(--ink-muted)]">Order reference</dt>
            <dd className="numeric font-bold text-[var(--ink)]">{claim.reference}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--ink-muted)]">UTR you submitted</dt>
            <dd className="numeric font-bold text-[var(--ink)]">{claim.utr}</dd>
          </div>
        </dl>
        <p className="text-xs text-[var(--ink-faint)]">
          Keep both of these. If your tickets have not arrived after a day, contact the organizer
          and quote the reference above — do not pay again.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Hold expiry — prominent and first, because this is a 3-hour window, not the usual
          10-minute gateway hold, and the buyer needs to know both facts: there is time, and it
          is not unlimited. */}
      <div className="rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] px-4 py-3 text-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="font-bold text-[var(--warning)]">
            Pay and submit your reference by {formatDateTime(expiresAt, timezone)}{" "}
            {zoneLabel(expiresAt, timezone)}
          </p>
          {/* `role="timer"` is implicitly `aria-live="off"`: a region announcing every second
              would drown a screen reader. Empty until the first client tick — the clock is read
              only inside an effect, so the first render never depends on it. */}
          <p
            role="timer"
            aria-label="Time left to pay"
            data-testid="upi-hold-countdown"
            className="numeric text-sm font-bold text-[var(--ink)]"
          >
            {remaining === null
              ? null
              : remaining > 0
                ? `${formatRemaining(remaining)} left`
                : "Time is up"}
          </p>
        </div>
        <p className="mt-1 text-[var(--ink-muted)]">
          Your seats are held until then. After that they may be released to someone else, even if
          you have already paid — if that happens, contact the organizer with your reference.
        </p>
      </div>

      {/* The QR, always — this is the primary surface, not the button below it. */}
      <div className="space-y-2">
        <div
          data-testid="upi-qr"
          className="flex items-center justify-center rounded-[var(--radius-base)] border border-[var(--line)] bg-white p-4"
        >
          {dataUri ? (
            // eslint-disable-next-line @next/next/no-img-element -- a data URI generated client-side; next/image would round-trip it through the optimizer for nothing
            <img
              src={dataUri}
              alt={`UPI payment QR code for ${upi.organizerName}, ${formatPaise(upi.amountPaise)}`}
              width={side ?? undefined}
              height={side ?? undefined}
              className="h-auto w-56 bg-white sm:w-64"
            />
          ) : failed ? (
            <p className="max-w-xs py-8 text-center text-sm text-[var(--critical)]">
              Could not generate the QR code. Use the UPI id below to pay manually.
            </p>
          ) : (
            <div
              aria-hidden="true"
              className="size-56 animate-pulse rounded-[var(--radius-base)] bg-[var(--surface-sunk)]"
            />
          )}
        </div>
        <p className="text-center text-xs text-[var(--ink-muted)]">
          Scan with any UPI app — GPay, PhonePe, Paytm and others all work.
        </p>
      </div>

      {/* Secondary surfaces for a buyer already on their phone, who cannot point its camera at
          its own screen. The link is `upiTapLink()` (no `tr`); many UPI apps still refuse a link
          to a personal UPI id "for security reasons", so the saved QR — scanned from the
          gallery, which goes through the same path as a camera scan — is the dependable one. */}
      <div className="space-y-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <Button asChild type="button" variant="outline" size="lg" className="w-full">
            <a href={upiTapLink(upi.intentUri)}>
              <ExternalLink aria-hidden="true" className="size-4" />
              Open in UPI app
            </a>
          </Button>
          {dataUri ? (
            <Button asChild type="button" variant="outline" size="lg" className="w-full">
              <a href={dataUri} download={`upi-${upi.reference}.png`} data-testid="upi-qr-save">
                <Download aria-hidden="true" className="size-4" />
                Save QR
              </a>
            </Button>
          ) : null}
        </div>
        <p className="text-center text-xs text-[var(--ink-faint)]">
          Paying on this phone? If your UPI app says the payment was blocked for security reasons,
          save the QR, then in your UPI app choose Scan and pick the image from your gallery. Or
          pay to the UPI id below.
        </p>
      </div>

      {/* Payee details, verbatim and copyable — the fallback for anyone the deeplink and the QR
          both fail. */}
      <div className="space-y-3 rounded-[var(--radius-base)] border border-[var(--line)] p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs text-[var(--ink-muted)]">Paying</p>
            <p className="font-semibold break-words">{upi.organizerName}</p>
            {upi.payeeName.trim().toLowerCase() !== upi.organizerName.trim().toLowerCase() && (
              <p className="text-xs break-words text-[var(--ink-muted)]">
                Your UPI app may show the account name: {upi.payeeName}
              </p>
            )}
            <p className="font-mono text-xs break-all text-[var(--ink-muted)]">{upi.vpa}</p>
          </div>
          <CopyButton value={upi.vpa} label="Copy UPI id" />
        </div>
        <div className="grid grid-cols-2 gap-3 border-t border-[var(--line)] pt-3">
          <div>
            <p className="text-xs text-[var(--ink-muted)]">Amount</p>
            <p className="numeric font-bold">{formatPaise(upi.amountPaise)}</p>
            {/* The amount above is already discounted, so this only explains *why* it is lower
                than the ticket price. Without it a buyer comparing the two has to infer it. */}
            {appliedPromo ? (
              <p className="text-xs text-[var(--ink-muted)]">
                includes <span className="font-mono">{appliedPromo.code}</span> —{" "}
                {formatPaise(appliedPromo.discountPaise)} off
              </p>
            ) : null}
          </div>
          <div>
            <p className="text-xs text-[var(--ink-muted)]">Reference</p>
            <p className="numeric font-bold">{upi.reference}</p>
          </div>
        </div>
        <p className="text-xs text-[var(--ink-faint)]">
          If the QR or the app button do not work, open your UPI app yourself, pay this exact
          amount to the id above, and put the reference in the note if you can.
        </p>
      </div>

      {/* The UTR claim. */}
      <form onSubmit={submit} className="space-y-3 border-t border-[var(--line)] pt-5">
        <Labelled
          id={`${formId}-utr`}
          label="UPI transaction ID / UTR"
          required
          help="The 12-digit reference number in your UPI app's transaction history or the bank SMS you received — not your phone number or the payee's id."
        >
          <Input
            id={`${formId}-utr`}
            data-testid="upi-utr-input"
            inputMode="numeric"
            autoComplete="off"
            maxLength={24}
            required
            aria-invalid={error ? true : undefined}
            aria-describedby={`${formId}-utr-hint`}
            value={utrInput}
            onChange={(e) => {
              setUtrInput(e.target.value);
              if (error) setError(null);
            }}
            placeholder="123456789012"
            disabled={submitting}
          />
          {/* Always rendered, so the live region exists before its first change — a region
              inserted already holding text is not announced by every screen reader. Muted, not
              red: someone halfway through typing twelve digits has not made a mistake yet. */}
          <p
            id={`${formId}-utr-hint`}
            data-testid="upi-utr-hint"
            aria-live="polite"
            className="text-xs text-[var(--ink-muted)]"
          >
            {utrHint ?? "Looks right: 12 digits."}
          </p>
        </Labelled>

        {error ? (
          <p
            ref={errorRef}
            role="alert"
            tabIndex={-1}
            className="flex gap-2 rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm focus-visible:outline-none"
          >
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--critical)]" />
            <span>{error}</span>
          </p>
        ) : null}

        <div className="flex flex-wrap gap-3">
          <Button
            type="submit"
            data-testid="upi-claim-submit"
            variant="default"
            size="lg"
            className="flex-1"
            disabled={submitting || !utrValid}
            aria-busy={submitting}
          >
            {submitting ? (
              <>
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                Submitting…
              </>
            ) : (
              "I've paid — submit reference"
            )}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setReleaseError(null);
              setLeaving(true);
            }}
            disabled={submitting || leaving}
            aria-expanded={leaving}
            aria-controls={`${formId}-leave`}
          >
            Back
          </Button>
        </div>

        {leaving ? (
          <div
            id={`${formId}-leave`}
            data-testid="upi-leave-choice"
            role="group"
            aria-labelledby={`${formId}-leave-title`}
            className="space-y-3 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] p-4 text-sm"
          >
            <p id={`${formId}-leave-title`} className="font-semibold text-[var(--ink)]">
              {quantity === 1 ? "Your seat is" : `Your ${quantity} seats are`} held until{" "}
              {formatTime12(expiresAt, timezone)}
            </p>
            <p className="text-[var(--ink-muted)]">
              <strong className="text-[var(--ink)]">Already paid?</strong> Don&rsquo;t release —
              enter the reference from your UPI app above instead. Releasing cancels this order,
              and a payment made after that has to be refunded by the organizer.
            </p>
            {releaseError ? (
              <p
                ref={releaseErrorRef}
                role="alert"
                tabIndex={-1}
                className="rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-3 py-2 focus-visible:outline-none"
              >
                {releaseError.message}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-3">
              <Button
                type="button"
                variant="default"
                onClick={() => {
                  setLeaving(false);
                  setReleaseError(null);
                }}
                disabled={releasing}
              >
                Continue paying
              </Button>
              {releaseError?.closed ? (
                <Button type="button" variant="outline" onClick={onBack}>
                  Back to the form
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  data-testid="upi-release-seats"
                  onClick={release}
                  disabled={releasing}
                  aria-busy={releasing}
                >
                  {releasing ? (
                    <>
                      <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                      Releasing…
                    </>
                  ) : (
                    "Release seats and start over"
                  )}
                </Button>
              )}
            </div>
          </div>
        ) : null}
        <p className="text-xs text-[var(--ink-faint)]">
          Submitting this does not confirm your order — the organizer verifies it against their
          bank account before any ticket is issued.
        </p>
      </form>
    </div>
  );
}
