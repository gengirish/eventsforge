"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { PaymentMode } from "@prisma/client";
import type { FormFieldDef } from "@/lib/registration-forms";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { FieldInput, Labelled } from "@/components/public/registration-fields";
import { useErrorFocus } from "@/components/use-error-focus";
import { hasPendingFiles, resolvePendingFiles } from "@/components/public/registration-file-upload";
import { openRazorpayCheckout, prewarmRazorpay } from "@/components/public/razorpay-checkout";
import { formatPaise, formatTime12, zoneLabel } from "@/components/format";
import { OrderSummary, QuantityStepper, type HoldMoney } from "@/components/public/order-summary";
import { WhatsappShareLink } from "@/components/whatsapp-share-link";
import type { ConfirmTicketDto } from "@/app/api/checkout/confirm/route";
import type { QuoteDto } from "@/app/api/checkout/quote/route";
import { readCheckoutAttribution } from "@/components/public/attribution-capture";
import { gstPercentText } from "@/lib/gst-rules";
import { firstIssueMessage, optionalPhoneSchema } from "@/lib/validations";
import { UpiCheckoutPanel, type UpiHold } from "@/components/public/upi-checkout-panel";

/**
 * The checkout form — the last mile between a chosen tier and a ticket.
 *
 * ── What this component is *not* allowed to do ────────────────────────────────
 *
 * It never computes a price. Not the subtotal, not the fee, not the total. It sends what the
 * buyer wants and renders back the numbers the server returns — `/api/checkout/quote` for the
 * summary before submit, `/api/checkout/hold` for what is actually charged — because a total
 * assembled in a browser is a total that can disagree with the one the buyer is charged. The
 * quote is priced by the same functions as the hold and writes nothing; the hold is the
 * authority, and its amount is the one the review step and the payment step show.
 *
 * It also never decides whether payment is required. `requiresPayment` comes back from the
 * server (`totalPaise === 0`), so a ₹0 order skipping the gateway is a server fact, not a
 * client branch that a devtools console could flip.
 *
 * ── The flow ─────────────────────────────────────────────────────────────────
 *
 *   details → POST /hold → (free)     → POST /confirm                              → done
 *                        → (gateway)  → review → consent → Razorpay → POST /confirm → done
 *                        → (UPI)      → UpiCheckoutPanel (own claim flow)  → "recorded, not confirmed"
 *
 * **The review step is where the buyer sees what they are paying for, and agrees to it.** It
 * renders the hold's own `money` — tickets, discount, booking fee, total — so the summary is the
 * server's arithmetic, not ours, and Razorpay opens only after an unticked consent box has been
 * ticked against *that* total. A re-priced order (quantity changed, hold expired, a failed payment)
 * clears the consent whenever the total moves.
 *
 * **Changing the quantity after a hold is a new hold.** The review step releases the old order
 * through `POST /api/checkout/release` first — giving back its seats and promo redemption — and
 * then holds again, so the new total is again a server number. Adding a ticket on an event with
 * per-attendee questions goes back to the details step instead, because the new attendee's
 * answers are required before `/hold` will accept the cart.
 *
 * The hold is taken *before* payment, which is what makes the seats actually reserved while
 * the buyer is paying. On the gateway rail it expires in `HOLD_TTL_MINUTES`; on the direct-UPI
 * rail (`hold.upi !== null`) it runs `VPA_HOLD_TTL_MINUTES` instead — CLAUDE.md "Direct UPI
 * collection" explains why a rail with two humans in it needs hours, not minutes. Either way the
 * reap puts the seats back if the buyer abandons.
 *
 * **The UPI branch never reaches `/api/checkout/confirm`.** There is no webhook and no signature
 * to verify on this rail — `UpiCheckoutPanel` posts the buyer's UTR to `/api/checkout/claim`
 * instead, which mints nothing. A human organizer is the only thing that turns a claim into a
 * ticket, so this component's job ends at "payment recorded" and it must never imply more than
 * that.
 */

type HoldResponse = {
  orderId: string;
  reference: string;
  expiresAt: string;
  money: HoldMoney;
  ticketCount: number;
  requiresPayment: boolean;
  promo: { code: string; discountPaise: number } | null;
  /** Which rail the server actually used — informational; the Checkout `key` below is what opens it. */
  paymentMode?: PaymentMode;
  /** `keyId` is the platform key on `GATEWAY` and the host's public OAuth token on `RAZORPAY_CONNECT`. */
  razorpay: { orderId: string; amountPaise: number; keyId: string | null } | null;
  /** Non-null on the direct-UPI rail. For a paid order exactly one of `razorpay` / `upi` is
   * non-null; for a ₹0 order both are null and `requiresPayment` is false. */
  upi: UpiHold | null;
};

type Step = "details" | "review" | "done" | "upi";

/** A Razorpay-rail hold awaiting the buyer's consent. `razorpay` is non-null by construction. */
type Review = {
  data: HoldResponse;
  /** `data.razorpay`, narrowed: a review only exists for an order Checkout can open. */
  razorpay: { orderId: string; amountPaise: number; keyId: string };
  /** True once the order can no longer be paid as-is — a failed payment cancels it server-side. */
  stale: boolean;
};

type Payment = { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature?: string };

/** A hold this close to expiry is re-taken before Razorpay opens, not gambled on. */
const HOLD_EXPIRY_MARGIN_MS = 30_000;

/** Keep the answers already given; pad or trim to the new ticket count. */
function resizeAnswers(prev: Record<string, unknown>[], n: number): Record<string, unknown>[] {
  if (n <= prev.length) return prev.slice(0, n);
  return [...prev, ...Array.from({ length: n - prev.length }, () => ({}))];
}

type QuoteFetch =
  | { ok: true; data: QuoteDto }
  | { ok: false; error: string; reason: string | null };

/** `POST /api/checkout/quote`. Never throws; an aborted request reports `reason: "ABORTED"`. */
async function requestQuote(
  body: { eventId: string; ticketTypeId: string; quantity: number; promoCode: string | null },
  signal?: AbortSignal
): Promise<QuoteFetch> {
  try {
    const res = await fetch("/api/checkout/quote", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId: body.eventId,
        items: [{ ticketTypeId: body.ticketTypeId, quantity: body.quantity }],
        ...(body.promoCode ? { promoCode: body.promoCode } : {}),
      }),
      signal,
    });
    const json = (await res.json().catch(() => null)) as
      | { success: true; data: QuoteDto }
      | { success: false; error?: string; reason?: string }
      | null;
    if (res.ok && json?.success) return { ok: true, data: json.data };
    if (res.status === 429) {
      return { ok: false, error: "Too many attempts. Wait a minute and try again.", reason: null };
    }
    const failure = json && json.success === false ? json : null;
    return {
      ok: false,
      error: failure?.error ?? "Could not check that just now. Please try again.",
      reason: failure?.reason ?? null,
    };
  } catch {
    if (signal?.aborted) return { ok: false, error: "", reason: "ABORTED" };
    return { ok: false, error: "Could not reach the server. Check your connection.", reason: null };
  }
}


export function CheckoutForm({
  eventId,
  eventTitle,
  ticketTypeId,
  tierName,
  quantity: initialQuantity,
  minQuantity,
  maxQuantity,
  onQuantityChange,
  fields,
  fileFieldsUnavailable,
  timezone,
  eventWhen,
  eventWhere,
  paymentMode,
  unitPricePaise,
  onCancel,
}: {
  eventId: string;
  eventTitle: string;
  ticketTypeId: string;
  tierName: string;
  /** The count picked on the event page. The buyer may change it here; see `onQuantityChange`. */
  quantity: number;
  /** The tier's own per-order bounds (`quantityRange()`), so the stepper here obeys the same rule
   *  as the one on the event page. The server enforces them again at `/hold`. */
  minQuantity: number;
  maxQuantity: number;
  /** Told about every change, so "Back" returns to the event page with the count the buyer chose. */
  onQuantityChange?: (n: number) => void;
  fields: FormFieldDef[];
  /** True when the form asks for a FILE answer and this deployment has no `BLOB_READ_WRITE_TOKEN`
   *  — a configuration fact resolved server-side (`hasUnavailableFileField()`), not something
   *  this component can detect itself without shipping the write token to the browser. */
  fileFieldsUnavailable: boolean;
  /** The event's own IANA zone — passed through to the UPI panel so the hold deadline reads in
   * the venue's clock, not the viewer's. */
  timezone: string;
  /** Already formatted on the server, in the event's own timezone — a date assembled in a
   *  browser reads in the viewer's clock, and this string goes into a message the buyer keeps. */
  eventWhen: string;
  /** Venue and city, or "Online". Null when there is genuinely nothing to say. */
  eventWhere: string | null;
  /** The event's rail, and the price of what is in the cart. Used for exactly one thing: deciding
   *  whether it is worth fetching the Razorpay script before the buyer commits. */
  paymentMode: PaymentMode;
  unitPricePaise: number;
  onCancel: () => void;
}) {
  const formId = useId();

  /**
   * Start fetching the gateway script now, while the buyer is still typing.
   *
   * This form only mounts once somebody has clicked into checkout, so it is already a strong
   * signal of intent — the "don't ship a payment script to every `/e/[slug]` visitor" rule that
   * `razorpay-checkout.ts` is built around is untouched.
   *
   * Without this the download begins only after `/api/checkout/hold` has round-tripped, so a
   * ~200KB third-party fetch over a cold DNS + TLS path lands *after* the buyer has committed to
   * pay. Warming here overlaps it with the form-filling and with the hold request itself.
   *
   * Gated deliberately: a free tier never opens the gateway, and an event on the direct-UPI rail
   * has no gateway to open. Neither should pay for a script they will not use. `paymentMode` is a
   * hint for this decision only — `Order.paymentModeSnapshot` remains the one legitimate
   * discriminator for anything that touches money.
   */
  useEffect(() => {
    // Both Razorpay rails open the same Checkout script; only the `key` differs, and that
    // arrives in the hold response (`data.razorpay.keyId`), never from here.
    if ((paymentMode === "GATEWAY" || paymentMode === "RAZORPAY_CONNECT") && unitPricePaise > 0) {
      prewarmRazorpay();
    }
  }, [paymentMode, unitPricePaise]);
  const [step, setStep] = useState<Step>("details");
  /** A request is in flight — the hold, the release, the gateway or the confirm. */
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Something the buyer should know that is not a failure, e.g. "the total changed". */
  const [notice, setNotice] = useState<string | null>(null);

  const [quantity, setQuantityState] = useState(initialQuantity);
  const [review, setReview] = useState<Review | null>(null);
  /** The count on the review step's stepper. Differs from the held count until "Update" is pressed. */
  const [draftQuantity, setDraftQuantity] = useState(initialQuantity);
  /**
   * "I have checked the summary and agree to pay ₹X." Ships unticked and is cleared whenever the
   * held total changes, so the consent given is always to the amount on screen.
   */
  const [consent, setConsent] = useState(false);
  /** Payment went through Razorpay but `/confirm` could not settle it. Paying again would risk a
   *  double charge, so the review step stops offering the button. */
  const [unconfirmed, setUnconfirmed] = useState(false);

  /**
   * Announced *and* focused. This is the longest form on the public surface — per-ticket
   * questions for every seat — so a hold failure or a sold-out 409 can render well below the
   * fold of what the buyer is looking at, above a button that has just stopped spinning.
   */
  const errorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(errorRef, error);
  const [reference, setReference] = useState<string | null>(null);
  /** The tickets the confirm response just handed back, so this screen can give the buyer their
   *  ticket rather than only promising an email. */
  const [issued, setIssued] = useState<ConfirmTicketDto[]>([]);
  const [buyerEmail, setBuyerEmail] = useState("");
  const [upiHold, setUpiHold] = useState<{ orderId: string; expiresAt: string; upi: UpiHold } | null>(
    null
  );

  const [buyer, setBuyer] = useState({ name: "", email: "", phone: "" });
  /**
   * The phone box's own error, shown under the field rather than in the form-wide banner, since
   * that is where the buyer is looking. Produced by `optionalPhoneSchema` — the *same* schema
   * `/api/checkout/hold` parses — so this can never refuse something the server would take, or
   * take something the server would refuse.
   */
  const [phoneError, setPhoneError] = useState<string | null>(null);
  // Ships unticked, always. A pre-ticked box is not consent under the DPDP Act, and this is
  // the only signal that ever sets it — never inferred from filling in a phone number or from
  // completing checkout itself.
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  // "Send my tickets and event updates on WhatsApp" — for THIS booking. Ships unticked, like the
  // box above, and is never inferred from a phone number being filled in. Only sent while there
  // is a number for it to go to (`whatsappPhone` below).
  const [whatsappOptIn, setWhatsappOptIn] = useState(false);
  const [promoCode, setPromoCode] = useState("");
  /**
   * The discount the server actually applied, echoed back on the hold.
   *
   * Read from `HoldResponse.promo` and never computed here. A discount worked out in the browser
   * is a discount that can disagree with the one the buyer is charged — the same rule this file's
   * header states about the total, and the reason nothing else on this form does arithmetic.
   */
  const [appliedPromo, setAppliedPromo] = useState<{ code: string; discountPaise: number } | null>(
    null
  );

  /**
   * The code the buyer pressed **Apply** on and the quote accepted. Applying redeems nothing — a
   * redemption is claimed only inside `/hold`'s order transaction, so a capped code can still run
   * out between Apply and submit, and the hold's refusal then lands under this same field.
   */
  const [appliedCode, setAppliedCode] = useState<string | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  /** Focused when it appears, like the form-wide error — it may land below a disabled button. */
  const promoErrorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(promoErrorRef, promoError);
  const [applying, setApplying] = useState(false);

  /**
   * The details step's summary numbers, from `/api/checkout/quote` — keyed on the cart they
   * priced, so a stale answer is never shown against a changed quantity or code (it reads as
   * "loading" instead). Re-fetched whenever the tier, quantity or applied code changes. The
   * setState calls all happen after the `await`, never synchronously in the effect body.
   */
  const quoteKey = `${ticketTypeId}|${quantity}|${appliedCode ?? ""}`;
  const [quoteResult, setQuoteResult] = useState<{
    key: string;
    quote: QuoteDto | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const key = `${ticketTypeId}|${quantity}|${appliedCode ?? ""}`;
    void (async () => {
      const res = await requestQuote(
        { eventId, ticketTypeId, quantity, promoCode: appliedCode },
        controller.signal
      );
      if (controller.signal.aborted || (!res.ok && res.reason === "ABORTED")) return;
      if (res.ok) {
        setQuoteResult({ key, quote: res.data, error: null });
      } else if (res.reason === "PROMO_INVALID" && appliedCode) {
        // The applied code no longer fits this cart (a `minQuantity`, or it ran out). Say so
        // under the code and drop it, which re-quotes without it.
        setPromoError(res.error);
        setAppliedCode(null);
      } else {
        setQuoteResult({ key, quote: null, error: res.error });
      }
    })();
    return () => controller.abort();
  }, [eventId, ticketTypeId, quantity, appliedCode]);
  const quote = quoteResult?.key === quoteKey ? quoteResult.quote : null;
  const quoteError = quoteResult?.key === quoteKey ? quoteResult.error : null;
  const quoteLoading = quoteResult?.key !== quoteKey;
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [ticketAnswers, setTicketAnswers] = useState<Record<string, unknown>[]>(
    Array.from({ length: quantity }, () => ({}))
  );

  // Only the fields that apply to the tier in the cart. `ticketTypeIds: []` means every tier.
  const applicable = useMemo(
    () =>
      fields.filter(
        (f) => f.ticketTypeIds.length === 0 || f.ticketTypeIds.includes(ticketTypeId)
      ),
    [fields, ticketTypeId]
  );
  const orderFields = applicable.filter((f) => f.scope === "PER_ORDER");
  const ticketFields = applicable.filter((f) => f.scope === "PER_TICKET");

  if (fileFieldsUnavailable) {
    return (
      <div className="space-y-3 rounded-[var(--radius-base)] border border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] p-4 text-sm">
        <p className="font-bold text-[var(--warning)]">Online checkout is unavailable</p>
        <p className="text-[var(--ink-muted)]">
          This event asks for a file upload during registration, and file uploads are not
          enabled on this deployment right now. Contact the organizer to book a place.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Back
        </Button>
      </div>
    );
  }

  if (step === "upi" && upiHold) {
    return (
      <UpiCheckoutPanel
        orderId={upiHold.orderId}
        expiresAt={upiHold.expiresAt}
        upi={upiHold.upi}
        timezone={timezone}
        quantity={quantity}
        buyerEmail={buyerEmail}
        appliedPromo={appliedPromo}
        onBack={() => {
          // Reached only once the server has said the order is no longer open (the panel's
          // release choice offers it then), so there is nothing left to release.
          setUpiHold(null);
          setReference(null);
          setAppliedPromo(null);
          setStep("details");
        }}
        onReleased={() => {
          // `POST /api/checkout/cancel` succeeded: the order is CANCELLED, the seats and any promo
          // redemption are back. Return to the form with everything the buyer typed still in it.
          setUpiHold(null);
          setReference(null);
          setAppliedPromo(null);
          setNotice(
            `Your ${quantity === 1 ? "seat has" : `${quantity} seats have`} been released and ` +
              "that order cancelled. Your details are still here if you want to try again."
          );
          setStep("details");
        }}
      />
    );
  }

  if (step === "done") {
    return (
      <div
        role="status"
        className="space-y-3 rounded-[var(--radius-base)] border border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_92%)] p-5"
      >
        <p className="font-[family-name:var(--font-display)] text-[19px] font-bold text-[var(--positive)]">
          You&rsquo;re going.
        </p>
        <p className="text-sm text-[var(--ink-muted)]">
          {quantity === 1 ? "Your ticket is" : `Your ${quantity} tickets are`} confirmed for{" "}
          {eventTitle}. We have emailed {buyerEmail ? <strong>{buyerEmail}</strong> : "you"} a
          link to {quantity === 1 ? "it" : "each of them"} — open it on your phone and show the
          QR code at the door.
        </p>
        {reference ? (
          <p className="text-sm text-[var(--ink-muted)]">
            Order reference <span className="numeric font-bold text-[var(--ink)]">{reference}</span>
          </p>
        ) : null}

        {/*
          Confirms the code did something.

          This matters most on the path with no payment step at all: a 100% code brings the total
          to zero, so `requiresPayment` is false and the buyer never sees an amount anywhere.
          Without this line they would have no evidence the code was applied rather than ignored.

          The number is the server's (`HoldResponse.promo.discountPaise`), never recomputed here.
        */}
        {appliedPromo ? (
          <p className="text-sm text-[var(--ink-muted)]">
            Promo code <span className="font-mono font-bold text-[var(--ink)]">{appliedPromo.code}</span>{" "}
            applied — <span className="numeric font-bold text-[var(--ink)]">{formatPaise(appliedPromo.discountPaise)}</span> off.
          </p>
        ) : null}

        {/*
          The ticket itself, here, now — not only a promise that an email is coming.

          `delivered` on the confirm response is best-effort by design: mail bounces, lands in
          spam, or is simply slow, and a buyer who paid and got nothing has had no recourse but
          the "check spam" line below. Handing over the link at the moment of purchase is the
          fix, and forwarding it to their own WhatsApp is what makes it survive — a chat is
          where people look for a thing they need at a gate, and a tab is not.

          Rendered only when the confirm response carried tickets. An older response, or a rail
          that mints nothing yet, degrades to exactly the panel that was here before.
        */}
        {issued.length > 0 ? (
          <div className="space-y-3 border-t border-[color-mix(in_oklch,var(--positive),transparent_70%)] pt-3">
            <ul className="space-y-1">
              {issued.map((t) => (
                <li key={t.code} className="text-sm">
                  <a
                    href={t.path}
                    className="font-semibold text-[var(--ink)] underline underline-offset-4"
                  >
                    {issued.length === 1 ? "Open your ticket" : `Open ${t.attendeeName}'s ticket`}
                  </a>{" "}
                  <span className="numeric text-[var(--ink-muted)]">{t.code}</span>
                </li>
              ))}
            </ul>

            {/*
              One message carrying every ticket on the order, built by `whatsappShareText()` —
              the same single definition the wallet page and the organizer's forward button use,
              so the three surfaces cannot describe one ticket three ways.
            */}
            <WhatsappShareLink
              eventTitle={eventTitle}
              when={eventWhen}
              place={eventWhere}
              tickets={issued.map((t) => ({
                attendeeName: t.attendeeName,
                tierName: t.tierName,
                code: t.code,
                path: t.path,
              }))}
              label={
                issued.length === 1
                  ? "Send my ticket to WhatsApp"
                  : `Send all ${issued.length} tickets to WhatsApp`
              }
              ariaLabel={`Forward your ticket for ${eventTitle} to WhatsApp`}
              size="sm"
            />
            <p className="text-xs text-[var(--ink-faint)]">
              Opens WhatsApp with the message written. Pick yourself to keep it in your chats —
              it is the easiest place to find at the gate.
            </p>
          </div>
        ) : null}

        <p className="text-xs text-[var(--ink-faint)]">
          No email after a few minutes? Check spam
          {issued.length > 0 ? " — your ticket link above works either way" : ""}, then contact
          the organizer with the reference above.
        </p>
      </div>
    );
  }


  /**
   * The phone box, read once. `optionalPhoneSchema` is the shared definition, imported rather
   * than reimplemented — a hand-rolled regex here is how a client comes to reject a number the
   * server would have accepted, with nothing on screen explaining why.
   *
   * `null` means "not given": blank is a valid answer for an optional field and must never be
   * normalised into `"+91"`.
   */
  function readPhone(raw: string):
    | { ok: true; phone: string | null }
    | { ok: false; message: string } {
    const parsed = optionalPhoneSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, message: firstIssueMessage(parsed.error) };
    return { ok: true, phone: parsed.data ? parsed.data : null };
  }

  /**
   * The number the WhatsApp box would use, exactly as it will be stored — or `null` while the
   * box has nothing to go to (blank, or not yet a valid number). The box names this number, so
   * the buyer sees where their tickets will land before they agree to it.
   */
  const whatsappPhone = (() => {
    const read = readPhone(buyer.phone);
    return read.ok ? read.phone : null;
  })();

  /** The ticket count changed on the details step. Answers already typed are kept. */
  function changeQuantity(n: number) {
    setQuantityState(n);
    setDraftQuantity(n);
    setTicketAnswers((prev) => resizeAnswers(prev, n));
    onQuantityChange?.(n);
  }

  /**
   * Upload any chosen files and return the answers exactly as `/hold` will receive them.
   *
   * `createPendingOrder()` runs `validateSubmission()` BEFORE `takeHold()` — the answers are
   * checked, and therefore must already be real `FileAnswer` objects, before a single seat is
   * reserved. A `{ pending: File }` reaching `/hold` is not a real answer to Zod's `FILE` shape
   * (`z.url()` on a value that is not even a string), so uploading here — ahead of the hold — is
   * what turns "the buyer attached something" into something the server can accept at all.
   * Uploading lazily inside `FieldInput` would mean firing on every pick rather than once per
   * submit, which is exactly the load the upload route's 5/min budget is sized against.
   *
   * Local copies are returned, not read back from state — `setAnswers` is async and the hold body
   * is built in the same tick, so the setters only keep already-uploaded files out of a retry.
   */
  async function resolveAnswers(perTicket: Record<string, unknown>[]): Promise<
    | { ok: true; order: Record<string, unknown>; tickets: Record<string, unknown>[] }
    | { ok: false; message: string }
  > {
    let orderAnswers: Record<string, unknown> = answers;
    let perTicketAnswers: Record<string, unknown>[] = perTicket;

    if (!hasPendingFiles(answers) && !perTicket.some(hasPendingFiles)) {
      return { ok: true, order: orderAnswers, tickets: perTicketAnswers };
    }

    const uploadedOrder = await resolvePendingFiles(answers, eventId);
    if (!uploadedOrder.ok) return { ok: false, message: uploadedOrder.message };
    orderAnswers = uploadedOrder.map;
    setAnswers(orderAnswers);

    // One ticket at a time, committing each success back into state as it lands — a failure on
    // attendee 3 of 4 must not force attendees 1 and 2's already-uploaded files to be re-sent (and
    // re-billed against the rate limit) on the buyer's next attempt.
    for (let i = 0; i < perTicketAnswers.length; i++) {
      const uploaded = await resolvePendingFiles(perTicketAnswers[i], eventId);
      if (!uploaded.ok) return { ok: false, message: uploaded.message };
      perTicketAnswers = perTicketAnswers.map((ta, idx) => (idx === i ? uploaded.map : ta));
      setTicketAnswers(perTicketAnswers);
    }
    return { ok: true, order: orderAnswers, tickets: perTicketAnswers };
  }

  /** Reserve the seats and open the order. Every number the buyer is later shown comes from here. */
  async function placeHold(
    qty: number,
    form: { order: Record<string, unknown>; tickets: Record<string, unknown>[] },
    phone: string | null,
    code: string | null
  ): Promise<
    { ok: true; data: HoldResponse } | { ok: false; message: string; reason: string | null }
  > {
    // Read here, in the submit path — there is no `window` during SSR. Advisory data: the server
    // drops anything malformed rather than refusing the hold.
    const attribution = readCheckoutAttribution();
    const holdRes = await fetch("/api/checkout/hold", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventId,
        buyer: {
          name: buyer.name.trim(),
          email: buyer.email.trim().toLowerCase(),
          // Already E.164 — normalised by the same schema the route parses.
          ...(phone ? { phone } : {}),
        },
        // Permission to be told about *future* events — never the delivery of this one, which
        // happens regardless of this box.
        //
        // TOP-LEVEL, not inside `buyer`, because that is where `checkoutHoldSchema` declares it
        // and where the route reads `input.marketingOptIn`. Nested, it was stripped by `buyer`'s
        // own schema and the top-level default of `false` won — so every consent recorded as a
        // refusal, with typecheck and lint both green. A silently dropped field is the failure
        // mode this whole shape is meant to make impossible; keep the three in step.
        marketingOptIn,
        // Top-level for the same reason as `marketingOptIn`. Without a number there is nothing to
        // consent to, so nothing is sent.
        whatsappOptIn: whatsappOptIn && Boolean(phone),
        items: [{ ticketTypeId, quantity: qty }],
        // TOP-LEVEL, never inside `buyer`: see the `marketingOptIn` note above for why a nested
        // field is silently stripped. Omitted when the visitor came from no known link.
        ...(attribution ? { attribution } : {}),
        // Omitted entirely when blank, rather than sent as "". The schema takes an optional
        // nullable string and `createPendingOrder` only looks it up when it is non-empty, so an
        // empty box must not turn into a lookup that fails. Only an applied code is sent — the
        // one the summary priced — never whatever is sitting in the box.
        ...(code ? { promoCode: code } : {}),
        ...(orderFields.length || ticketFields.length
          ? { form: { order: form.order, tickets: form.tickets } }
          : {}),
      }),
    });

    const hold = await holdRes.json().catch(() => null);
    if (!holdRes.ok || !hold?.success) {
      return {
        ok: false,
        message: messageFor(hold, holdRes.status),
        reason: typeof hold?.reason === "string" ? hold.reason : null,
      };
    }
    return { ok: true, data: hold.data as HoldResponse };
  }

  /**
   * Route a fresh hold to its rail: the UPI panel, straight to `/confirm` for a ₹0 order, or the
   * review step for a Razorpay order.
   *
   * `previousTotal` is the total of the order this hold replaced (null on a first hold). Consent is
   * kept only when the new total is the same amount the buyer already agreed to; `payNow` then
   * carries straight on into the gateway, which is what makes "Pay" after an expired hold one
   * click rather than two.
   */
  async function afterHold(
    data: HoldResponse,
    phone: string | null,
    opts: { previousTotal: number | null; payNow?: boolean }
  ) {
    setAppliedPromo(data.promo);
    setReference(data.reference);
    setBuyerEmail(buyer.email.trim().toLowerCase());
    setUnconfirmed(false);

    // ── Direct UPI: hand off to the QR/UTR panel, never to Razorpay or /confirm ──────────────
    // There is no gateway on this rail, so nothing here can "confirm" a payment — only a human
    // organizer can, later, from the dashboard. `data.razorpay` is null whenever `data.upi` is
    // set (exactly one of the two is non-null for a paid order — see `HoldResponse.upi`).
    if (data.upi) {
      setReview(null);
      setUpiHold({ orderId: data.orderId, expiresAt: data.expiresAt, upi: data.upi });
      setStep("upi");
      return;
    }

    // ── ₹0: nothing to pay, nothing to consent to. ──────────────────────────────────────────
    if (!data.requiresPayment) {
      setReview(null);
      await confirm(data, null);
      return;
    }

    const rz = data.razorpay;
    if (!rz || !rz.keyId) {
      setReview(null);
      setStep("details");
      setError("Payments are not available for this event right now.");
      return;
    }

    const next: Review = {
      data,
      razorpay: { orderId: rz.orderId, amountPaise: rz.amountPaise, keyId: rz.keyId },
      stale: false,
    };
    const sameTotal = opts.previousTotal === data.money.totalPaise;
    const keepConsent = sameTotal && consent;

    setReview(next);
    setDraftQuantity(data.money.ticketCount);
    setStep("review");
    if (!keepConsent) setConsent(false);
    if (opts.previousTotal !== null && !sameTotal) {
      setNotice("The total has changed. Check the summary and confirm again.");
    }
    if (opts.payNow && keepConsent) await openAndConfirm(next, phone);
  }

  /** Open Razorpay for a reviewed order and confirm whatever it returns. */
  async function openAndConfirm(r: Review, phone: string | null) {
    const paid = await openRazorpayCheckout({
      keyId: r.razorpay.keyId,
      orderId: r.razorpay.orderId,
      amountPaise: r.razorpay.amountPaise,
      name: eventTitle,
      description: `${r.data.money.ticketCount} × ${tierName}`,
      // `phone`, not `buyer.phone`: the gateway is handed the normalised number.
      prefill: { name: buyer.name, email: buyer.email, contact: phone ?? "" },
    });

    if (!paid.ok) {
      if (paid.reason === "DISMISSED") {
        // Dismissing the gateway is not an error to shout about — the hold is untouched and the
        // same Razorpay order can be opened again.
        setError(
          `Payment was cancelled. Your seats are held until ${formatTime12(r.data.expiresAt, timezone)} if you want to try again.`
        );
      } else if (paid.reason === "FAILED") {
        // `payment.failed` cancels the order server-side and returns its seats, so this order can
        // no longer be paid as it stands. "Pay" re-holds first (see `pay()`).
        setReview({ ...r, stale: true });
        setError(`The payment did not go through: ${paid.message} Press Pay to try again.`);
      } else {
        setError(paid.message);
      }
      return;
    }
    await confirm(r.data, paid.payload);
  }

  /** Confirm an order. The webhook may well have beaten us here; that is fine. */
  async function confirm(data: HoldResponse, payment: Payment | null) {
    const confirmRes = await fetch("/api/checkout/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: data.orderId, ...(payment ?? {}) }),
    });

    const confirmed = await confirmRes.json().catch(() => null);
    if (!confirmRes.ok || !confirmed?.success) {
      if (data.requiresPayment) {
        // The money may have left the buyer's account even though this call failed. Never say
        // "payment failed" here — the webhook is authoritative and will settle it. And never offer
        // "Pay" again on this screen: that is how a buyer pays twice.
        setUnconfirmed(true);
        setError(
          `We could not confirm your order automatically. If you were charged, your tickets will arrive by email shortly — quote ${data.reference}.`
        );
      } else {
        setError(messageFor(confirmed, confirmRes.status));
        setStep("details");
      }
      return;
    }

    // Present on every success path, including the one where the webhook settled the order
    // first. Defaulted rather than assumed: an older server, or a delivery-only response, must
    // degrade to the email-only panel instead of throwing on the buyer's success screen.
    setIssued(Array.isArray(confirmed.data?.tickets) ? confirmed.data.tickets : []);
    setStep("done");
  }

  /**
   * Give the reviewed order's seats and promo redemption back before replacing it.
   *
   * "paid" means the webhook settled it while the buyer was looking at the summary — the caller
   * collects the tickets rather than holding again. An order that is already closed (a failed
   * payment cancelled it) has nothing left to release, which is the same as success here.
   */
  async function release(r: Review): Promise<"released" | "paid" | { error: string }> {
    const res = await fetch("/api/checkout/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: r.data.orderId, razorpayOrderId: r.razorpay.orderId }),
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.success) return "released";
    if (body?.reason === "ALREADY_PAID") return "paid";
    if (body?.reason === "NOT_PENDING" || body?.reason === "NOT_FOUND") return "released";
    return { error: messageFor(body, res.status) };
  }

  /** Release the reviewed order and price a new one. Lands back on details if the new hold fails. */
  async function requote(
    r: Review,
    qty: number,
    perTicket: Record<string, unknown>[],
    phone: string | null,
    opts: { payNow: boolean }
  ) {
    const released = await release(r);
    if (released === "paid") {
      await confirm(r.data, null);
      return;
    }
    if (released !== "released") {
      setError(released.error);
      return;
    }

    // From here the old order is gone, so any failure leaves nothing on the review step to pay
    // for: back to details, with the reason.
    const resolved = await resolveAnswers(perTicket);
    if (!resolved.ok) {
      setReview(null);
      setStep("details");
      setError(resolved.message);
      return;
    }
    const held = await placeHold(qty, resolved, phone, appliedCode);
    if (!held.ok) {
      setReview(null);
      setStep("details");
      if (!promoRefused(held)) setError(held.message);
      return;
    }
    await afterHold(held.data, phone, { previousTotal: r.data.money.totalPaise, payNow: opts.payNow });
  }

  /** Run one buyer action with the shared busy flag and the shared "connection" failure. */
  async function run(action: () => Promise<void>) {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await action();
    } catch {
      setError("Something went wrong. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  /**
   * Apply: price the cart with this code through `/api/checkout/quote`. Nothing is redeemed or
   * held. A refusal is the server's own sentence (the promo engine's), shown under the field.
   * Returns the code that is now applied, or `null` when it was refused.
   */
  async function applyPromo(): Promise<string | null> {
    const code = promoCode.trim();
    if (!code) {
      setPromoError("Enter a code to apply.");
      return null;
    }
    setApplying(true);
    setPromoError(null);
    const res = await requestQuote({ eventId, ticketTypeId, quantity, promoCode: code });
    setApplying(false);
    if (!res.ok) {
      setPromoError(res.error);
      return null;
    }
    setAppliedCode(code);
    setQuoteResult({ key: `${ticketTypeId}|${quantity}|${code}`, quote: res.data, error: null });
    return code;
  }

  function removePromo() {
    setAppliedCode(null);
    setPromoCode("");
    setPromoError(null);
  }

  /**
   * The code passed Apply and was refused at the hold — most likely its last redemption went to
   * another buyer in between. Same place as an Apply refusal; nothing was held. True when handled.
   */
  function promoRefused(held: { message: string; reason: string | null }): boolean {
    if (held.reason !== "PROMO_INVALID") return false;
    setAppliedCode(null);
    setPromoError(held.message || "That promo code can no longer be used.");
    return true;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || applying) return;

    // A code typed but never applied is applied now, so the buyer never submits past a code that
    // would be refused or a total they have not seen. A refusal stops here, before any seat is
    // held, with the reason under the field.
    let codeToSend = appliedCode;
    const typedCode = promoCode.trim();
    if (typedCode && typedCode !== appliedCode) {
      setError(null);
      setNotice(null);
      codeToSend = await applyPromo();
      if (!codeToSend) return;
    }

    // Checked before anything is sent — a rejected phone number never leaves the details step, so
    // the buyer is not shown a spinner for a round trip that was never made.
    const read = readPhone(buyer.phone);
    if (!read.ok) {
      setPhoneError(read.message);
      return;
    }
    setPhoneError(null);
    const phone = read.phone;
    // What was typed becomes what will be stored, in the field the buyer is still looking at.
    if (phone && phone !== buyer.phone) setBuyer((b) => ({ ...b, phone }));

    await run(async () => {
      const resolved = await resolveAnswers(ticketAnswers);
      if (!resolved.ok) {
        setError(resolved.message);
        return;
      }
      const held = await placeHold(quantity, resolved, phone, codeToSend);
      if (!held.ok) {
        if (!promoRefused(held)) setError(held.message);
        return;
      }
      await afterHold(held.data, phone, { previousTotal: null });
    });
  }

  /** "Pay ₹X" on the review step. Re-holds first when the order can no longer be paid as-is. */
  async function pay() {
    const r = review;
    if (!r || !consent || busy) return;
    await run(async () => {
      const expiring = Date.parse(r.data.expiresAt) - Date.now() < HOLD_EXPIRY_MARGIN_MS;
      if (r.stale || expiring) {
        await requote(r, r.data.money.ticketCount, ticketAnswers, whatsappPhone, { payNow: true });
        return;
      }
      await openAndConfirm(r, whatsappPhone);
    });
  }

  /** "Update total" on the review step, after the buyer changed the ticket count. */
  async function applyDraftQuantity() {
    const r = review;
    const held = r?.data.money.ticketCount;
    if (!r || held === undefined || busy || draftQuantity === held) return;
    const next = draftQuantity;
    await run(async () => {
      // A new attendee on an event with per-ticket questions has answers to give before `/hold`
      // will take the cart, and those questions live on the details step.
      if (next > held && ticketFields.length > 0) {
        const released = await release(r);
        if (released === "paid") {
          await confirm(r.data, null);
          return;
        }
        if (released !== "released") {
          setError(released.error);
          return;
        }
        changeQuantity(next);
        setReview(null);
        setConsent(false);
        setStep("details");
        setNotice(
          next - held === 1
            ? "Fill in the details for the new attendee, then review your order again."
            : `Fill in the details for the ${next - held} new attendees, then review your order again.`
        );
        return;
      }
      const resized = resizeAnswers(ticketAnswers, next);
      changeQuantity(next);
      await requote(r, next, resized, whatsappPhone, { payNow: false });
    });
  }

  /** "Edit details" on the review step: release the order, so a resubmit is a clean new hold. */
  async function editDetails() {
    const r = review;
    if (!r || busy) return;
    await run(async () => {
      const released = await release(r);
      if (released === "paid") {
        await confirm(r.data, null);
        return;
      }
      if (released !== "released") {
        setError(released.error);
        return;
      }
      setReview(null);
      setConsent(false);
      setDraftQuantity(quantity);
      setStep("details");
    });
  }

  if (step === "review" && review) {
    const held = review.data.money.ticketCount;
    const total = formatPaise(review.data.money.totalPaise);
    const draftPending = draftQuantity !== held;

    return (
      <section aria-labelledby={`${formId}-review-title`} className="space-y-5">
        <div className="space-y-1">
          <h3
            id={`${formId}-review-title`}
            className="font-[family-name:var(--font-display)] text-[19px] font-bold tracking-[-0.01em]"
          >
            Review your order
          </h3>
          <p className="text-sm text-[var(--ink-muted)] [overflow-wrap:anywhere]">
            {eventTitle} · {eventWhen}
            {eventWhere ? ` · ${eventWhere}` : ""}
          </p>
        </div>

        {/*
          Every amount below is the hold's own `money` — see `OrderSummary`. While the stepper
          disagrees with the held count, the summary is of the *held* order, so "Pay" is disabled
          until "Update total" has priced the new count.
        */}
        <div className="rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface-sunk)] p-4">
          <OrderSummary
            tierName={tierName}
            unitPricePaise={unitPricePaise}
            money={review.data.money}
            promo={appliedPromo}
          />
        </div>

        {!unconfirmed ? (
          <div className="space-y-2">
            <label htmlFor={`${formId}-review-qty`} className="label-caps block text-[var(--ink-muted)]">
              Tickets
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <QuantityStepper
                id={`${formId}-review-qty`}
                label="Number of tickets"
                value={draftQuantity}
                min={minQuantity}
                max={maxQuantity}
                disabled={busy}
                onChange={setDraftQuantity}
              />
              {draftPending ? (
                <Button type="button" variant="outline" onClick={applyDraftQuantity} disabled={busy}>
                  Update total
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-[var(--ink-muted)]">
              {draftPending
                ? `Press “Update total” to price ${draftQuantity} ${draftQuantity === 1 ? "ticket" : "tickets"}.`
                : `Add or remove tickets — up to ${maxQuantity} per order. The total is recalculated.`}
            </p>
          </div>
        ) : null}

        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-t border-[var(--line)] pt-4 text-sm">
          <dt className="text-[var(--ink-muted)]">Name</dt>
          <dd className="[overflow-wrap:anywhere]">{buyer.name.trim()}</dd>
          <dt className="text-[var(--ink-muted)]">Tickets to</dt>
          <dd className="font-semibold [overflow-wrap:anywhere]">{buyerEmail}</dd>
          <dt className="text-[var(--ink-muted)]">Reference</dt>
          <dd className="numeric">{review.data.reference}</dd>
        </dl>
        <p className="text-xs text-[var(--ink-muted)]">
          Your seats are held until {formatTime12(review.data.expiresAt, timezone)}{" "}
          {zoneLabel(review.data.expiresAt, timezone)}.
        </p>

        {!unconfirmed ? (
          // Ships unticked and is cleared whenever the total changes (`afterHold`), so what the
          // buyer agrees to is always the amount printed in the sentence beside the box.
          <div className="flex items-start gap-3 border-t border-[var(--line)] pt-4">
            <Checkbox
              id={`${formId}-consent`}
              checked={consent}
              disabled={busy || draftPending}
              onCheckedChange={(checked) => setConsent(checked === true)}
              className="mt-0.5"
            />
            <label htmlFor={`${formId}-consent`} className="text-sm leading-relaxed text-[var(--ink)]">
              I have checked the order summary and agree to pay{" "}
              <span className="numeric font-bold">{total}</span> for{" "}
              {held === 1 ? "this ticket" : `these ${held} tickets`}.
            </label>
          </div>
        ) : null}

        {notice ? (
          <p role="status" className="rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface-sunk)] px-4 py-3 text-sm text-[var(--ink)]">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p
            ref={errorRef}
            role="alert"
            tabIndex={-1}
            className="rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm text-[var(--ink)] focus-visible:outline-none"
          >
            {error}
          </p>
        ) : null}

        {!unconfirmed ? (
          <div className="flex flex-wrap gap-3">
            <Button
              type="button"
              variant="default"
              size="lg"
              className="flex-1"
              disabled={busy || !consent || draftPending}
              onClick={pay}
            >
              {busy ? (
                <>
                  <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  Working…
                </>
              ) : (
                <>
                  Pay <span className="numeric">{total}</span>
                </>
              )}
            </Button>
            <Button type="button" variant="ghost" onClick={editDetails} disabled={busy}>
              Edit details
            </Button>
          </div>
        ) : null}
      </section>
    );
  }

  /** The submit label says what happens next — on a paid Razorpay cart that is the review, not
   *  payment. A hint only: the server's hold decides the rail, and a 100% promo still skips it. */
  const razorpayRail = paymentMode === "GATEWAY" || paymentMode === "RAZORPAY_CONNECT";
  const submitLabel = razorpayRail && unitPricePaise > 0 ? "Review order" : "Confirm and pay";

  return (
    <form onSubmit={submit} aria-label="Checkout" className="space-y-5">
      <fieldset disabled={busy} className="space-y-5">
        {/*
          Add or remove tickets without leaving checkout. Per-attendee sections below grow and
          shrink with it, keeping whatever was already typed for the attendees that remain.
        */}
        <div className="space-y-2">
          <label htmlFor={`${formId}-qty`} className="label-caps block text-[var(--ink-muted)]">
            Tickets
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <QuantityStepper
              id={`${formId}-qty`}
              label={`Number of ${tierName} tickets`}
              value={quantity}
              min={minQuantity}
              max={maxQuantity}
              disabled={busy}
              onChange={changeQuantity}
            />
            <span className="min-w-0 text-sm">
              <span className="font-semibold text-[var(--ink)] [overflow-wrap:anywhere]">{tierName}</span>
              <span className="block text-xs text-[var(--ink-muted)]">
                {unitPricePaise === 0 ? "Free" : `${formatPaise(unitPricePaise)} each`} · up to{" "}
                {maxQuantity} per order
              </span>
            </span>
          </div>
        </div>

        <div className="space-y-3 border-t border-[var(--line)] pt-5">
          <Labelled id={`${formId}-name`} label="Full name" required>
            <Input
              id={`${formId}-name`}
              name="name"
              autoComplete="name"
              required
              maxLength={120}
              value={buyer.name}
              onChange={(e) => setBuyer((b) => ({ ...b, name: e.target.value }))}
            />
          </Labelled>

          <Labelled
            id={`${formId}-email`}
            label="Email"
            required
            help="Your tickets are sent here."
          >
            <Input
              id={`${formId}-email`}
              name="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              required
              maxLength={200}
              value={buyer.email}
              onChange={(e) => setBuyer((b) => ({ ...b, email: e.target.value }))}
            />
          </Labelled>

          {/*
            Ten digits is the number an Indian buyer knows their own phone as, so that is what
            this field asks for and what the placeholder shows. `optionalPhoneSchema` adds the
            country code, and the blur handler writes the result back into the box — the person
            is right there, and a number silently rewritten out of sight is one they cannot check.

            `inputMode="numeric"` rather than `"tel"`, with `type="tel"` kept for the semantics and
            the autofill hint. The trade-off is real and is decided for the common case: a numeric
            pad is the right keyboard for ten digits, but on iOS it has no `+`, so a buyer typing a
            genuine international number has to reach for the letter keyboard. They are a small
            minority of an optional field, and the schema accepts `00` dialling as well as `+`.
            Flip this back to `"tel"` if that ever stops being true — the *schema* does not care.

            `maxLength` is the schema's own bound (24) — room for `+91 98765 43210` with spaces,
            and short of a pasted essay.
          */}
          <Labelled
            id={`${formId}-phone`}
            label="Phone"
            help="Optional. A 10-digit Indian number is fine — or include the country code."
          >
            <Input
              id={`${formId}-phone`}
              name="phone"
              type="tel"
              inputMode="numeric"
              autoComplete="tel"
              maxLength={24}
              placeholder="9876543210"
              aria-invalid={phoneError ? true : undefined}
              aria-describedby={phoneError ? `${formId}-phone-error` : undefined}
              value={buyer.phone}
              onChange={(e) => {
                setBuyer((b) => ({ ...b, phone: e.target.value }));
                // Clear as they retype; re-judged on blur, not on every keystroke, so a
                // half-typed number is never called wrong.
                if (phoneError) setPhoneError(null);
              }}
              onBlur={() => {
                const read = readPhone(buyer.phone);
                if (!read.ok) {
                  setPhoneError(read.message);
                  return;
                }
                setPhoneError(null);
                const normalized = read.phone;
                if (normalized) setBuyer((b) => ({ ...b, phone: normalized }));
              }}
            />
          </Labelled>
          {phoneError ? (
            <p id={`${formId}-phone-error`} className="text-sm text-[var(--critical)]">
              {phoneError}
            </p>
          ) : null}

          {/*
            WhatsApp delivery for this booking. Beside the phone box rather than with the marketing
            box below: it is about *this* ticket, and the number it names is the one just above.
            Disabled — not hidden — while there is no number, so the option is discoverable and
            the reason it cannot be ticked yet is on screen.
          */}
          <div className="flex items-start gap-3 pt-1">
            <Checkbox
              id={`${formId}-whatsapp`}
              checked={whatsappOptIn && whatsappPhone !== null}
              disabled={whatsappPhone === null}
              onCheckedChange={(checked) => setWhatsappOptIn(checked === true)}
              aria-describedby={`${formId}-whatsapp-help`}
              className="mt-0.5"
            />
            <div className="text-sm leading-relaxed">
              <label
                htmlFor={`${formId}-whatsapp`}
                className={
                  whatsappPhone === null
                    ? "font-medium text-[var(--ink-muted)]"
                    : "font-medium text-[var(--ink)]"
                }
              >
                Send my tickets and event updates on WhatsApp
              </label>
              <p id={`${formId}-whatsapp-help`} className="text-[var(--ink-muted)]">
                {whatsappPhone === null ? (
                  "Add a phone number above to choose this."
                ) : (
                  <>
                    To <span className="numeric text-[var(--ink)]">{whatsappPhone}</span>. Optional — your
                    tickets are emailed either way. Reply STOP on WhatsApp to stop.
                  </>
                )}
              </p>
            </div>
          </div>
        </div>

        {/*
          Promo code.
          
          **Apply checks; it does not redeem.** The button prices the cart with the code through
          `/api/checkout/quote` and says at once, under this field, if it is wrong (live test
          2026-12-09, U4: a bad code used to surface only after "Confirm and pay"). The redemption
          itself is still claimed only inside `/hold`'s order transaction — `redeemPromoCode()`'s
          conditional UPDATE is what makes `maxRedemptions` hold under concurrency — so a capped
          code can run out between Apply and submit. That refusal lands here too, with no seat
          held, because `createPendingOrder()` validates the code before `takeHold()`.

          No placeholder: a sample code ("TEAM25") read as a real one (U5). The label is the
          accessible name.
        */}
        <div className="space-y-2 border-t border-[var(--line)] pt-5">
          <Labelled
            id={`${formId}-promo`}
            label="Promo code"
            help="Optional. Leave blank if you do not have one."
          >
            <div className="flex gap-2">
              <Input
                id={`${formId}-promo`}
                name="promoCode"
                value={promoCode}
                // Uppercased as they type, because that is how codes are stored and printed. The
                // server normalises independently — this is the display half, not the control.
                onChange={(e) => {
                  const next = e.target.value.toUpperCase();
                  setPromoCode(next);
                  if (promoError) setPromoError(null);
                  // Editing an applied code un-applies it; the summary re-prices without it.
                  if (appliedCode && next.trim() !== appliedCode) setAppliedCode(null);
                }}
                onKeyDown={(e) => {
                  // Enter here means "apply this code", not "submit the whole checkout".
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void applyPromo();
                  }
                }}
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                className="font-mono uppercase"
                aria-invalid={promoError ? true : undefined}
                aria-describedby={
                  promoError
                    ? `${formId}-promo-error`
                    : appliedCode
                      ? `${formId}-promo-applied`
                      : undefined
                }
              />
              {appliedCode && promoCode.trim() === appliedCode ? (
                <Button type="button" variant="outline" onClick={removePromo}>
                  Remove
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void applyPromo()}
                  disabled={applying || !promoCode.trim()}
                  aria-busy={applying}
                >
                  {applying ? (
                    <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                  ) : null}
                  Apply
                </Button>
              )}
            </div>
          </Labelled>
          {promoError ? (
            <p
              id={`${formId}-promo-error`}
              ref={promoErrorRef}
              role="alert"
              tabIndex={-1}
              className="text-sm text-[var(--critical)] focus-visible:outline-none"
            >
              {promoError}
            </p>
          ) : appliedCode && quote?.promo ? (
            <p
              id={`${formId}-promo-applied`}
              role="status"
              className="text-sm text-[var(--positive)]"
            >
              <span className="font-mono font-bold">{quote.promo.code}</span> applied —{" "}
              <span className="numeric font-bold">{formatPaise(quote.promo.discountPaise)}</span>{" "}
              off.
            </p>
          ) : null}
        </div>

        {/*
          Marketing consent — deliberately its own section, separate from the delivery fields
          above and worded so agreeing to hear about future events is obviously not a condition
          of getting *this* ticket. Ships unticked; nothing else on this form sets it.
        */}
        <div className="flex items-start gap-3 border-t border-[var(--line)] pt-5">
          <Checkbox
            id={`${formId}-marketing`}
            checked={marketingOptIn}
            onCheckedChange={(checked) => setMarketingOptIn(checked === true)}
            className="mt-0.5"
          />
          <label htmlFor={`${formId}-marketing`} className="text-sm leading-relaxed text-[var(--ink-muted)]">
            <span className="font-medium text-[var(--ink)]">
              Tell me about future events from this organizer.
            </span>{" "}
            Optional — your ticket is sent either way. You can opt out at any time.
          </label>
        </div>

        {orderFields.length > 0 ? (
          <section className="space-y-3 border-t border-[var(--line)] pt-5">
            {orderFields.map((f) => (
              <FieldInput
                key={f.id}
                field={f}
                idPrefix={`${formId}-o`}
                value={answers[f.id]}
                onChange={(v) => setAnswers((a) => ({ ...a, [f.id]: v }))}
              />
            ))}
          </section>
        ) : null}

        {ticketFields.length > 0
          ? ticketAnswers.map((ta, i) => (
              <section key={i} className="space-y-3 border-t border-[var(--line)] pt-5">
                <p className="label-caps text-[var(--ink-muted)]">
                  {quantity === 1 ? "Attendee details" : `Attendee ${i + 1} of ${quantity}`}
                </p>
                {ticketFields.map((f) => (
                  <FieldInput
                    key={f.id}
                    field={f}
                    idPrefix={`${formId}-t${i}`}
                    value={ta[f.id]}
                    onChange={(v) =>
                      setTicketAnswers((prev) => {
                        const next = [...prev];
                        next[i] = { ...next[i], [f.id]: v };
                        return next;
                      })
                    }
                  />
                ))}
              </section>
            ))
          : null}
      </fieldset>

      {/*
        The quote, before any seat is held. On the Razorpay rails the review step then shows the
        hold's own numbers (`OrderSummary`) and asks for consent; on UPI and free carts this is the
        summary the buyer sees before the payment step.
      */}
      <QuoteSummary
        idPrefix={formId}
        quote={quote}
        loading={quoteLoading}
        error={quoteError}
        quantity={quantity}
        tierName={tierName}
      />

      {notice ? (
        <p role="status" data-testid="checkout-notice" className="rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface-sunk)] px-4 py-3 text-sm text-[var(--ink)]">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p
          ref={errorRef}
          role="alert"
          tabIndex={-1}
          className="rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm text-[var(--ink)] focus-visible:outline-none"
        >
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-3">
        <Button
          type="submit"
          variant="default"
          size="lg"
          className="flex-1"
          disabled={busy || applying}
        >
          {busy ? (
            <>
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Working…
            </>
          ) : (
            submitLabel
          )}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Back
        </Button>
      </div>

      <p className="text-xs text-[var(--ink-faint)]">
        {quote && !quote.requiresPayment
          ? "Nothing to pay — your booking is confirmed as soon as you continue."
          : razorpayRail && unitPricePaise > 0
            ? "Next you will see the full price breakdown, including any fees, and confirm it before paying. Your seats are held meanwhile."
            : "We hold your seats while you pay. The exact amount is shown again on the next screen, before any money moves."}
      </p>
    </form>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Quote summary — the details step, before any hold
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the buyer is about to pay for, line by line, before submitting (live test 2026-12-09, U2).
 * Every number is the quote's — this renders, it never adds. The fee line appears only when the
 * fee is part of what the buyer pays (`feeBearerSnapshot === "BUYER"`); under ORGANIZER bearing it
 * comes out of the organizer's payout and is not on the buyer's bill at all. GST on the fee follows
 * the fee; GST on the tickets is always on the bill. Each line appears only when non-zero.
 *
 * Not `OrderSummary` (`order-summary.tsx`), which renders a *hold's* money on the review step. The
 * two read different server answers at different moments, and the hold's is the one charged.
 */
function QuoteSummary({
  idPrefix,
  quote,
  loading,
  error,
  quantity,
  tierName,
}: {
  idPrefix: string;
  quote: QuoteDto | null;
  loading: boolean;
  error: string | null;
  quantity: number;
  tierName: string;
}) {
  return (
    <section
      aria-labelledby={`${idPrefix}-summary`}
      aria-busy={loading}
      data-testid="checkout-summary"
      className="space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] bg-[var(--surface)] p-4 text-sm"
    >
      <h3 id={`${idPrefix}-summary`} className="label-caps text-[var(--ink-muted)]">
        Order summary
      </h3>
      {quote ? (
        <dl className="space-y-1.5">
          {quote.items.map((line) => (
            <div key={line.ticketTypeId} className="flex justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">
                <span className="numeric">{line.quantity}</span> × {line.tierName}
                {line.quantity > 1 ? (
                  <span className="text-[var(--ink-faint)]">
                    {" "}
                    (<span className="numeric">{formatPaise(line.unitPricePaise)}</span> each)
                  </span>
                ) : null}
              </dt>
              <dd className="numeric">{formatPaise(line.lineTotalPaise)}</dd>
            </div>
          ))}
          {quote.money.discountPaise > 0 ? (
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">
                Discount
                {quote.promo ? (
                  <>
                    {" "}
                    (<span className="font-mono">{quote.promo.code}</span>)
                  </>
                ) : null}
              </dt>
              <dd className="numeric text-[var(--positive)]">
                −{formatPaise(quote.money.discountPaise)}
              </dd>
            </div>
          ) : null}
          {quote.money.feeBearerSnapshot === "BUYER" && quote.money.platformFeePaise > 0 ? (
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">Booking fee</dt>
              <dd className="numeric">{formatPaise(quote.money.platformFeePaise)}</dd>
            </div>
          ) : null}
          {/* GST: the fee's follows the fee onto the buyer's bill; the tickets' is always on it. */}
          {quote.money.feeBearerSnapshot === "BUYER" && quote.money.feeGstPaise > 0 ? (
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">
                GST on booking fee ({gstPercentText(quote.money.feeGstBpsSnapshot)})
              </dt>
              <dd className="numeric">{formatPaise(quote.money.feeGstPaise)}</dd>
            </div>
          ) : null}
          {quote.money.ticketGstPaise > 0 ? (
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--ink-muted)]">
                GST on tickets ({gstPercentText(quote.money.ticketGstBpsSnapshot)})
              </dt>
              <dd className="numeric">{formatPaise(quote.money.ticketGstPaise)}</dd>
            </div>
          ) : null}
          <div className="flex justify-between gap-3 border-t border-[var(--line)] pt-2 font-bold">
            <dt>Total</dt>
            <dd className="numeric" data-testid="checkout-summary-total">
              {quote.money.totalPaise === 0 ? "Free" : formatPaise(quote.money.totalPaise)}
            </dd>
          </div>
        </dl>
      ) : error ? (
        <p className="text-[var(--ink-muted)]">
          {quantity} × {tierName}. We couldn&rsquo;t load the total just now — you&rsquo;ll see the
          exact amount before you pay.
        </p>
      ) : (
        <p className="text-[var(--ink-muted)]">
          <Loader2 aria-hidden="true" className="mr-1.5 inline size-3.5 animate-spin" />
          Working out your total…
        </p>
      )}
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Field rendering
// ─────────────────────────────────────────────────────────────────────────────


/**
 * Turn an API refusal into something a buyer can act on.
 *
 * The routes already return a human message; this exists for the cases where the *reason* code
 * carries more than the sentence does — most importantly a sold-out cart, where the response
 * carries live availability and "two left" is far more useful than "sold out".
 */
function messageFor(body: unknown, status: number): string {
  const b = body as { error?: string; reason?: string; availability?: { quantityAvailable: number }[] } | null;

  if (b?.reason === "SOLD_OUT") {
    const left = b.availability?.[0]?.quantityAvailable ?? 0;
    return left > 0
      ? `Only ${left} left — reduce the quantity and try again.`
      : "These tickets just sold out.";
  }
  // The event sells on the direct-UPI rail but its organizer has not set a collection UPI id —
  // a configuration gap on the organizer's side, not something the buyer did wrong.
  if (b?.reason === "UPI_NOT_CONFIGURED") {
    return "This event cannot take payment right now. Please contact the organizer.";
  }
  // The connected rail: the organizer's Razorpay link is gone or was refused. Organizer-side
  // configuration, so the buyer is told to contact them, and nothing was held.
  if (b?.reason === "GATEWAY_NOT_CONNECTED") {
    return "This event cannot take online payment right now. Please contact the organizer.";
  }
  if (b?.reason === "GATEWAY_ACCOUNT_REFUSED") {
    return "The organizer's payment account could not accept this payment. Please contact the organizer.";
  }
  if (b?.reason === "NOT_CONFIGURED") {
    return "Online payment is not available right now. Please try again later.";
  }
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  return b?.error ?? "Something went wrong. Please try again.";
}
