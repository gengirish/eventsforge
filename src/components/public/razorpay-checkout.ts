"use client";

/**
 * The browser half of the Razorpay handshake.
 *
 * Isolated in its own module so the checkout form has no idea what a gateway is: it awaits a
 * promise and gets back either a payment payload or a reason. Swapping the provider, or adding
 * a second one, is a change to this file alone.
 *
 * **The script is loaded on demand, not on page load.** `/e/[slug]` is the most-visited page in
 * the product and the overwhelming majority of its visitors never open checkout, so shipping a
 * third-party payment script to all of them would be pure cost — and a third-party script on a
 * page that renders organizer-supplied content is worth avoiding until it is actually needed.
 */

const SCRIPT_SRC = "https://checkout.razorpay.com/v1/checkout.js";

export type RazorpayPayload = {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature?: string;
};

export type CheckoutResult =
  | { ok: true; payload: RazorpayPayload }
  | { ok: false; reason: "DISMISSED" | "SCRIPT_FAILED" | "FAILED"; message: string };

type RazorpayInstance = { open: () => void; on: (event: string, cb: (e: unknown) => void) => void };
type RazorpayCtor = new (options: Record<string, unknown>) => RazorpayInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayCtor;
  }
}

let loading: Promise<boolean> | null = null;

/** Idempotent: concurrent callers share one script tag and one promise. */
function loadScript(): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  if (window.Razorpay) return Promise.resolve(true);
  if (loading) return loading;

  loading = new Promise<boolean>((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve(Boolean(window.Razorpay)));
      existing.addEventListener("error", () => resolve(false));
      return;
    }
    const script = document.createElement("script");
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => resolve(Boolean(window.Razorpay));
    script.onerror = () => resolve(false);
    document.body.appendChild(script);
  }).finally(() => {
    // Let a failed load be retried rather than caching the failure forever.
    if (!window.Razorpay) loading = null;
  });

  return loading;
}

/**
 * Open the gateway and resolve once the buyer is done with it.
 *
 * Resolves rather than rejects on every outcome including dismissal, because "the buyer closed
 * the modal" is an ordinary path through checkout, not an exception. The caller decides what to
 * say about it.
 *
 * Note what is *not* here: no amount is trusted from this layer, no success is assumed from the
 * handler firing. The payload goes to `/api/checkout/confirm`, which verifies the signature
 * against the API key secret server-side (or re-fetches the payment from Razorpay) before a
 * single ticket is minted. This function establishes intent; the server establishes payment.
 */
export async function openRazorpayCheckout(opts: {
  keyId: string;
  orderId: string;
  amountPaise: number;
  name: string;
  description: string;
  prefill?: { name?: string; email?: string; contact?: string };
}): Promise<CheckoutResult> {
  const ready = await loadScript();
  if (!ready || !window.Razorpay) {
    return {
      ok: false,
      reason: "SCRIPT_FAILED",
      message: "Could not load the payment window. Check your connection and try again.",
    };
  }

  return new Promise<CheckoutResult>((resolve) => {
    let settled = false;
    const settle = (r: CheckoutResult) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    const rzp = new window.Razorpay!({
      key: opts.keyId,
      order_id: opts.orderId,
      // Razorpay takes the amount in paise, and it must match the order it was created with.
      // Sent for display only — the gateway charges what the *order* says.
      amount: opts.amountPaise,
      currency: "INR",
      name: opts.name,
      description: opts.description,
      prefill: {
        name: opts.prefill?.name || undefined,
        email: opts.prefill?.email || undefined,
        contact: opts.prefill?.contact || undefined,
      },
      theme: { color: "#0C0B0A" },
      // Fires when the buyer closes the modal without paying. Without this the promise would
      // never settle and the form would sit spinning forever.
      modal: {
        ondismiss: () =>
          settle({ ok: false, reason: "DISMISSED", message: "Payment was cancelled." }),
      },
      handler: (response: RazorpayPayload) => {
        settle({ ok: true, payload: response });
      },
    });

    rzp.on("payment.failed", (event: unknown) => {
      const description =
        (event as { error?: { description?: string } })?.error?.description ??
        "The payment did not go through.";
      settle({ ok: false, reason: "FAILED", message: description });
    });

    rzp.open();
  });
}
