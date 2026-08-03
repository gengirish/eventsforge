"use client";

import { useId, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import type { FormFieldDef } from "@/lib/registration-forms";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { openRazorpayCheckout } from "@/components/public/razorpay-checkout";

/**
 * The checkout form — the last mile between a chosen tier and a ticket.
 *
 * ── What this component is *not* allowed to do ────────────────────────────────
 *
 * It never computes a price. Not the subtotal, not the fee, not the total. It sends what the
 * buyer wants and renders back the numbers `/api/checkout/hold` returns, because a total
 * assembled in a browser is a total that can disagree with the one the buyer is charged — and
 * the one they are charged is the one Razorpay is handed server-side.
 *
 * It also never decides whether payment is required. `requiresPayment` comes back from the
 * server (`totalPaise === 0`), so a ₹0 order skipping the gateway is a server fact, not a
 * client branch that a devtools console could flip.
 *
 * ── The flow ─────────────────────────────────────────────────────────────────
 *
 *   details → POST /hold → (free)  → POST /confirm → done
 *                        → (paid)  → Razorpay → POST /confirm → done
 *
 * The hold is taken *before* payment, which is what makes the seats actually reserved while
 * the buyer is in the gateway. It expires — `HOLD_TTL_MINUTES` — so the countdown is real
 * information, not decoration, and the reap puts the seats back if they abandon.
 */

type Money = {
  subtotalPaise: number;
  discountPaise: number;
  platformFeePaise: number;
  totalPaise: number;
  ticketCount: number;
};

type HoldResponse = {
  orderId: string;
  reference: string;
  expiresAt: string;
  money: Money;
  ticketCount: number;
  requiresPayment: boolean;
  promo: { code: string; discountPaise: number } | null;
  razorpay: { orderId: string; amountPaise: number; keyId: string | null } | null;
};

type Step = "details" | "working" | "done";

export function CheckoutForm({
  eventId,
  eventTitle,
  ticketTypeId,
  tierName,
  quantity,
  fields,
  unsupported,
  onCancel,
}: {
  eventId: string;
  eventTitle: string;
  ticketTypeId: string;
  tierName: string;
  quantity: number;
  fields: FormFieldDef[];
  /** True when the event asks for a field type checkout cannot collect yet (FILE). */
  unsupported: boolean;
  onCancel: () => void;
}) {
  const formId = useId();
  const [step, setStep] = useState<Step>("details");
  const [error, setError] = useState<string | null>(null);
  const [reference, setReference] = useState<string | null>(null);
  const [buyerEmail, setBuyerEmail] = useState("");

  const [buyer, setBuyer] = useState({ name: "", email: "", phone: "" });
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

  if (unsupported) {
    return (
      <div className="space-y-3 rounded-[var(--radius-base)] border-[1.5px] border-[var(--warning)] bg-[color-mix(in_oklch,var(--warning),transparent_92%)] p-4 text-sm">
        <p className="font-bold text-[var(--warning)]">Online checkout is unavailable</p>
        <p className="text-[var(--ink-muted)]">
          This event asks for a file upload during registration, which is not supported here
          yet. Contact the organizer to book a place.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Back
        </Button>
      </div>
    );
  }

  if (step === "done") {
    return (
      <div
        role="status"
        className="space-y-3 rounded-[var(--radius-base)] border-[1.5px] border-[var(--positive)] bg-[color-mix(in_oklch,var(--positive),transparent_92%)] p-5"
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
        <p className="text-xs text-[var(--ink-faint)]">
          No email after a few minutes? Check spam, then contact the organizer with the
          reference above.
        </p>
      </div>
    );
  }

  const busy = step === "working";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setStep("working");

    try {
      // ── 1. Reserve the seats and open the order ──────────────────────────
      const holdRes = await fetch("/api/checkout/hold", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          eventId,
          buyer: {
            name: buyer.name.trim(),
            email: buyer.email.trim().toLowerCase(),
            ...(buyer.phone.trim() ? { phone: buyer.phone.trim() } : {}),
          },
          items: [{ ticketTypeId, quantity }],
          ...(orderFields.length || ticketFields.length
            ? { form: { order: answers, tickets: ticketAnswers } }
            : {}),
        }),
      });

      const hold = await holdRes.json().catch(() => null);
      if (!holdRes.ok || !hold?.success) {
        setError(messageFor(hold, holdRes.status));
        setStep("details");
        return;
      }

      const data: HoldResponse = hold.data;
      setReference(data.reference);
      setBuyerEmail(buyer.email.trim().toLowerCase());

      // ── 2. Pay, if there is anything to pay ──────────────────────────────
      let payment: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature?: string } | null =
        null;

      if (data.requiresPayment) {
        if (!data.razorpay?.keyId) {
          setError("Payments are not available for this event right now.");
          setStep("details");
          return;
        }

        const paid = await openRazorpayCheckout({
          keyId: data.razorpay.keyId,
          orderId: data.razorpay.orderId,
          amountPaise: data.razorpay.amountPaise,
          name: eventTitle,
          description: `${quantity} × ${tierName}`,
          prefill: { name: buyer.name, email: buyer.email, contact: buyer.phone },
        });

        if (!paid.ok) {
          // Dismissing the gateway is not an error to shout about — the hold simply expires
          // and the seats go back. Say what happened and let them try again.
          setError(
            paid.reason === "DISMISSED"
              ? "Payment was cancelled. Your seats are held for a few more minutes if you want to try again."
              : paid.message
          );
          setStep("details");
          return;
        }
        payment = paid.payload;
      }

      // ── 3. Confirm. The webhook may well have beaten us here; that is fine. ──
      const confirmRes = await fetch("/api/checkout/confirm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: data.orderId, ...(payment ?? {}) }),
      });

      const confirmed = await confirmRes.json().catch(() => null);
      if (!confirmRes.ok || !confirmed?.success) {
        // The money may have left the buyer's account even though this call failed. Never say
        // "payment failed" here — the webhook is authoritative and will settle it.
        setError(
          data.requiresPayment
            ? `We could not confirm your order automatically. If you were charged, your tickets will arrive by email shortly — quote ${data.reference}.`
            : messageFor(confirmed, confirmRes.status)
        );
        setStep("details");
        return;
      }

      setStep("done");
    } catch {
      setError("Something went wrong. Check your connection and try again.");
      setStep("details");
    }
  }

  return (
    <form onSubmit={submit} aria-label="Checkout" className="space-y-5">
      <fieldset disabled={busy} className="space-y-5">
        <div className="space-y-3">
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

          <Labelled id={`${formId}-phone`} label="Phone" help="Optional. Include the country code.">
            <Input
              id={`${formId}-phone`}
              name="phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="+919876543210"
              value={buyer.phone}
              onChange={(e) => setBuyer((b) => ({ ...b, phone: e.target.value }))}
            />
          </Labelled>
        </div>

        {orderFields.length > 0 ? (
          <section className="space-y-3 border-t-[1.5px] border-[var(--line)] pt-5">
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
              <section key={i} className="space-y-3 border-t-[1.5px] border-[var(--line)] pt-5">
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

      {error ? (
        <p
          role="alert"
          className="rounded-[var(--radius-base)] border-[1.5px] border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm text-[var(--ink)]"
        >
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="accent" size="lg" className="flex-1" disabled={busy}>
          {busy ? (
            <>
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Working…
            </>
          ) : (
            "Confirm and pay"
          )}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Back
        </Button>
      </div>

      <p className="text-xs text-[var(--ink-faint)]">
        Your seats are held while you pay. The total is calculated and charged server-side.
      </p>
    </form>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Field rendering
// ─────────────────────────────────────────────────────────────────────────────

function Labelled({
  id,
  label,
  required = false,
  help,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  help?: string | null;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-semibold">
        {label}
        {required ? <span className="text-[var(--critical)]"> *</span> : null}
      </label>
      {children}
      {/* Help sits under the input, not in the placeholder — a placeholder disappears the
          moment someone starts typing, which is exactly when they need the hint. */}
      {help ? <p className="text-xs text-[var(--ink-muted)]">{help}</p> : null}
    </div>
  );
}

function FieldInput({
  field,
  idPrefix,
  value,
  onChange,
}: {
  field: FormFieldDef;
  idPrefix: string;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const id = `${idPrefix}-${field.id}`;
  const common = { id, name: field.id, required: field.required };

  switch (field.type) {
    case "TEXTAREA":
      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <Textarea
            {...common}
            maxLength={field.maxLength ?? 5000}
            value={(value as string) ?? ""}
            onChange={(e) => onChange(e.target.value)}
          />
        </Labelled>
      );

    case "SELECT":
      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <select
            {...common}
            value={(value as string) ?? ""}
            onChange={(e) => onChange(e.target.value)}
            className="h-11 w-full rounded-[var(--radius-base)] border-[1.5px] border-[var(--line)] bg-[var(--surface)] px-3 text-base focus-visible:border-[var(--line-strong)] focus-visible:ring-3 focus-visible:ring-[var(--accent)] focus-visible:outline-none"
          >
            <option value="">Choose…</option>
            {field.options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </Labelled>
      );

    case "MULTISELECT": {
      const selected = Array.isArray(value) ? (value as string[]) : [];
      return (
        <fieldset className="space-y-1.5">
          <legend className="text-sm font-semibold">
            {field.label}
            {field.required ? <span className="text-[var(--critical)]"> *</span> : null}
          </legend>
          <div className="flex flex-wrap gap-2 pt-1">
            {field.options.map((o) => {
              const on = selected.includes(o);
              return (
                <label
                  key={o}
                  className={`inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-base)] border-[1.5px] px-3 text-sm ${
                    on
                      ? "border-[var(--line-strong)] bg-[var(--surface-sunk)] font-semibold"
                      : "border-[var(--line)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--ink)]"
                    checked={on}
                    onChange={(e) =>
                      onChange(
                        e.target.checked ? [...selected, o] : selected.filter((s) => s !== o)
                      )
                    }
                  />
                  {o}
                </label>
              );
            })}
          </div>
          {field.helpText ? (
            <p className="text-xs text-[var(--ink-muted)]">{field.helpText}</p>
          ) : null}
        </fieldset>
      );
    }

    case "CHECKBOX":
      return (
        <div className="space-y-1.5">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm font-semibold">
            <input
              {...common}
              type="checkbox"
              className="size-4 accent-[var(--ink)]"
              checked={Boolean(value)}
              onChange={(e) => onChange(e.target.checked)}
            />
            {field.label}
            {field.required ? <span className="text-[var(--critical)]"> *</span> : null}
          </label>
          {field.helpText ? (
            <p className="text-xs text-[var(--ink-muted)]">{field.helpText}</p>
          ) : null}
        </div>
      );

    default: {
      // TEXT, EMAIL, PHONE, NUMBER, DATE — all a single-line input, differing only in the
      // keyboard a phone should show and how the value is coerced.
      const type =
        field.type === "EMAIL"
          ? "email"
          : field.type === "PHONE"
            ? "tel"
            : field.type === "NUMBER"
              ? "number"
              : field.type === "DATE"
                ? "date"
                : "text";

      return (
        <Labelled id={id} label={field.label} required={field.required} help={field.helpText}>
          <Input
            {...common}
            type={type}
            inputMode={field.type === "NUMBER" ? "numeric" : undefined}
            maxLength={field.type === "NUMBER" ? undefined : (field.maxLength ?? 500)}
            value={(value as string | number) ?? ""}
            onChange={(e) =>
              onChange(
                field.type === "NUMBER"
                  ? e.target.value === ""
                    ? undefined
                    : Number(e.target.value)
                  : e.target.value
              )
            }
          />
        </Labelled>
      );
    }
  }
}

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
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  return b?.error ?? "Something went wrong. Please try again.";
}
