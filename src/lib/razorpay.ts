import crypto from "node:crypto";

/**
 * Razorpay — thin client and signature verification.
 *
 * BLUEPRINT.md §4.2, CLAUDE.md "Payment — dual-path idempotency".
 *
 * ── Two halves, deliberately separated ────────────────────────────────────────
 *
 * The **verification** half is pure: `verifyPaymentSignature()` and
 * `verifyWebhookSignature()` take the secret as an explicit argument and read nothing from
 * `process.env`. That is not stylistic. A verifier that reaches for `process.env` internally
 * can only be tested with the production secret in scope, so in practice it is never tested
 * with a *wrong* signature against a *known* secret — which is the only test that proves it
 * rejects. The `…FromEnv` wrappers below do the env lookup, in one place, and return `false`
 * when the secret is unset rather than throwing.
 *
 * The **client** half talks to Razorpay over HTTP and is loaded lazily. Nothing at module
 * scope constructs a client or reads a required variable, so importing this module is free and
 * the app boots with Razorpay entirely unconfigured — the house convention in CLAUDE.md
 * ("External clients expose `isXConfigured()` and return null config rather than throwing at
 * import time"). With no credentials configured, `isRazorpayConfigured()` is `false`, every
 * client call returns `NOT_CONFIGURED`, and `src/lib/checkout.ts` degrades to a refusal
 * instead of a 500.
 *
 * ── LIVE credentials are configured in this project ───────────────────────────
 *
 * `.env.local` holds an `rzp_live_…` pair against a real merchant account with real payment
 * history — a deliberate decision by the project owner, taken over the recommendation to use
 * `rzp_test_…` keys. Two controls exist because of it, and **neither should be removed
 * without replacing it**:
 *
 *   - `tests/setup-env.ts` strips live credentials before any test file loads, so the suite
 *     cannot reach the gateway. This is also what keeps checkout's "a ₹0 order never touches
 *     Razorpay" a proof rather than an observation.
 *   - `createRazorpayOrder()` refuses to run with a live key outside production unless
 *     `ALLOW_LIVE_RAZORPAY_IN_DEV=1`. Orders do not move money by themselves, but they land
 *     in the merchant's real order list, and a dev server should not be able to write there
 *     by accident.
 *
 * Verification is intentionally *not* gated: rejecting a forged signature is safe everywhere,
 * and disabling it off-production would leave the riskiest code path the least exercised.
 *
 * ── Constant-time comparison ──────────────────────────────────────────────────
 *
 * `crypto.timingSafeEqual` throws on a length mismatch, so length is checked first — that
 * comparison leaks only the *length* of the expected digest, which is a constant of the
 * algorithm and not a secret. `===` on the hex strings would leak the position of the first
 * differing byte, which over enough attempts is a forgery oracle.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

export type RazorpayConfig = {
  keyId: string;
  keySecret: string;
  /**
   * Separate from `keySecret`. Razorpay signs webhook bodies with the secret configured on
   * the webhook, not with the API key secret, and the two are different strings.
   */
  webhookSecret: string | null;
};

/**
 * The configured credentials, or `null` when the API key pair is absent.
 *
 * Never logged, never returned to a client, never included in an error message. The only
 * thing that may cross a module boundary is `keyId`, which is public by design — it is
 * embedded in the Razorpay checkout script the browser loads.
 */
export function getRazorpayConfig(): RazorpayConfig | null {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  return {
    keyId,
    keySecret,
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || null,
  };
}

export function isRazorpayConfigured(): boolean {
  return getRazorpayConfig() !== null;
}

/** True only when a webhook can actually be verified. Checked separately from the API keys. */
export function isRazorpayWebhookConfigured(): boolean {
  return Boolean(process.env.RAZORPAY_WEBHOOK_SECRET);
}

/**
 * The publishable key id, for the checkout script. Safe to send to a browser — it is half of a
 * pair and useless without the secret.
 */
export function getRazorpayKeyId(): string | null {
  return getRazorpayConfig()?.keyId ?? null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Signature verification — pure, secret passed in
// ─────────────────────────────────────────────────────────────────────────────

/** Hex-only. A non-hex candidate cannot be a valid digest, and `Buffer.from` would pad it. */
const HEX = /^[0-9a-f]+$/i;

/**
 * Constant-time compare of a candidate hex digest against the expected one.
 *
 * Returns `false` — never throws — for every malformed input, because a caller handing this a
 * header from an untrusted request must get a boolean, not an exception that becomes a 500 and
 * tells the sender their payload reached the parser.
 */
function digestsMatch(expectedHex: string, candidate: string): boolean {
  if (typeof candidate !== "string") return false;
  const given = candidate.trim();
  if (given.length !== expectedHex.length) return false;
  if (!HEX.test(given)) return false;

  const a = Buffer.from(expectedHex, "hex");
  const b = Buffer.from(given, "hex");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function hmacHex(secret: string, payload: string): string {
  return crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

/**
 * The client-fallback signature: `HMAC_SHA256(razorpay_order_id + "|" + razorpay_payment_id)`
 * keyed by the **API key secret**.
 *
 * Pure. `secret` is explicit so a test can sign a payload with a local secret and prove that a
 * tampered order id, a tampered payment id, or a re-keyed signature is rejected.
 */
export function verifyPaymentSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  secret: string
): boolean {
  if (!orderId || !paymentId || !signature || !secret) return false;
  return digestsMatch(hmacHex(secret, `${orderId}|${paymentId}`), signature);
}

/**
 * The webhook signature: `HMAC_SHA256(raw request body)` keyed by the **webhook secret**.
 *
 * `body` must be the raw bytes as received. Re-serializing the parsed JSON changes key order
 * and whitespace and the signature will not match — the route reads `await req.text()` and
 * parses afterwards.
 */
export function verifyWebhookSignature(
  body: string,
  signature: string,
  secret: string
): boolean {
  if (typeof body !== "string" || !signature || !secret) return false;
  return digestsMatch(hmacHex(secret, body), signature);
}

/** `verifyPaymentSignature` against the configured key secret. `false` when unconfigured. */
export function verifyPaymentSignatureFromEnv(
  orderId: string,
  paymentId: string,
  signature: string
): boolean {
  const config = getRazorpayConfig();
  if (!config) return false;
  return verifyPaymentSignature(orderId, paymentId, signature, config.keySecret);
}

/** `verifyWebhookSignature` against the configured webhook secret. `false` when unconfigured. */
export function verifyWebhookSignatureFromEnv(body: string, signature: string): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return false;
  return verifyWebhookSignature(body, signature, secret);
}

// ─────────────────────────────────────────────────────────────────────────────
// Client
// ─────────────────────────────────────────────────────────────────────────────

export type RazorpayFailure =
  /** No key pair in the environment. Not an error condition — the app boots without one. */
  | "NOT_CONFIGURED"
  | "REQUEST_FAILED"
  | "NOT_FOUND";

export type RazorpayResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: RazorpayFailure; message: string };

export type RazorpayOrder = {
  id: string;
  amountPaise: number;
  currency: string;
  receipt: string | null;
  status: string;
};

export type RazorpayPayment = {
  id: string;
  orderId: string | null;
  amountPaise: number;
  status: string;
  method: string | null;
  /** Razorpay's cut, paise, `fee` inclusive of `tax`. Null until the payment is captured. */
  feePaise: number | null;
  email: string | null;
  contact: string | null;
};

/**
 * Minimal structural type for the bits of the SDK used here.
 *
 * Declared locally rather than imported so this module has no *type* dependency on the
 * `razorpay` package either — the import below is dynamic precisely so the SDK never lands in
 * a bundle that only wanted `verifyWebhookSignature`.
 */
type RazorpayClient = {
  orders: {
    create(params: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  payments: {
    fetch(paymentId: string): Promise<Record<string, unknown>>;
  };
};

let cachedClient: { keyId: string; client: RazorpayClient } | null = null;

async function getClient(): Promise<RazorpayClient | null> {
  const config = getRazorpayConfig();
  if (!config) return null;
  // Keyed on the key id so a test that swaps credentials is not served a stale client.
  if (cachedClient && cachedClient.keyId === config.keyId) return cachedClient.client;

  const mod = (await import("razorpay")) as unknown as {
    default: new (opts: { key_id: string; key_secret: string }) => RazorpayClient;
  };
  const Ctor = mod.default;
  const client = new Ctor({ key_id: config.keyId, key_secret: config.keySecret });
  cachedClient = { keyId: config.keyId, client };
  return client;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Create a Razorpay order for an amount already computed in paise.
 *
 * `receipt` is our own order reference and is capped at 40 characters by Razorpay. Amounts are
 * passed through as integers — the SDK accepts a string or a number and a float here would be
 * silently truncated by their API.
 */
export async function createRazorpayOrder(input: {
  amountPaise: number;
  receipt: string;
  notes?: Record<string, string>;
  currency?: string;
}): Promise<RazorpayResult<RazorpayOrder>> {
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: "Razorpay orders need a positive whole number of paise",
    };
  }

  // Live credentials are configured in this project (see .env.local). A live `rzp_live_…`
  // key creates orders on a real merchant account with real settlement, so a dev server, a
  // stray script, or a preview deployment must not be able to reach it by accident. Orders
  // themselves do not move money — the customer still has to complete checkout — but they
  // land in the merchant's real order list and reconciliation.
  //
  // Production is allowed. Anywhere else needs a deliberate opt-in, so that using live keys
  // off-production is always a decision someone made rather than a default they inherited.
  if (
    getRazorpayKeyId()?.startsWith("rzp_live_") &&
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_LIVE_RAZORPAY_IN_DEV !== "1"
  ) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message:
        "Refusing to create a LIVE Razorpay order outside production. Use rzp_test_ keys, " +
        "or set ALLOW_LIVE_RAZORPAY_IN_DEV=1 if you really mean to hit the live account.",
    };
  }

  const client = await getClient();
  if (!client) {
    return {
      ok: false,
      reason: "NOT_CONFIGURED",
      message: "Razorpay is not configured",
    };
  }

  try {
    const created = await client.orders.create({
      amount: input.amountPaise,
      currency: input.currency ?? "INR",
      receipt: input.receipt.slice(0, 40),
      notes: input.notes ?? {},
    });
    const id = str(created.id);
    if (!id) {
      return { ok: false, reason: "REQUEST_FAILED", message: "Razorpay returned no order id" };
    }
    return {
      ok: true,
      value: {
        id,
        amountPaise: num(created.amount) ?? input.amountPaise,
        currency: str(created.currency) ?? "INR",
        receipt: str(created.receipt),
        status: str(created.status) ?? "created",
      },
    };
  } catch (err) {
    // The message may echo request context; the credentials are never in it, and nothing here
    // stringifies the config.
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: err instanceof Error ? err.message : "Razorpay order creation failed",
    };
  }
}

/**
 * Fetch a payment. Used by the client fallback when no signature was supplied and by
 * `cron/reconcile-orders`, both of which need Razorpay's own view rather than the client's
 * claim about it.
 */
export async function fetchRazorpayPayment(
  paymentId: string
): Promise<RazorpayResult<RazorpayPayment>> {
  const client = await getClient();
  if (!client) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "Razorpay is not configured" };
  }

  try {
    const payment = await client.payments.fetch(paymentId);
    const id = str(payment.id);
    if (!id) {
      return { ok: false, reason: "NOT_FOUND", message: "Payment not found" };
    }
    return { ok: true, value: toPayment(payment) };
  } catch (err) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: err instanceof Error ? err.message : "Razorpay payment lookup failed",
    };
  }
}

/**
 * Normalise a payment entity — from a fetch, or from `payload.payment.entity` in a webhook.
 *
 * Exported so the webhook route (phase 5's integrations dispatch) reads the same shape the
 * client does rather than re-deriving field names.
 */
export function toPayment(entity: Record<string, unknown>): RazorpayPayment {
  return {
    id: str(entity.id) ?? "",
    orderId: str(entity.order_id),
    amountPaise: num(entity.amount) ?? 0,
    status: str(entity.status) ?? "unknown",
    method: str(entity.method),
    feePaise: num(entity.fee),
    email: str(entity.email),
    contact: str(entity.contact),
  };
}

/**
 * Razorpay's cut for a payment, in paise.
 *
 * `fee` is already inclusive of `tax` in Razorpay's payload, so adding them double-counts GST —
 * a mistake that inflates the platform's recorded cost and understates
 * `organizerNetPaise` (BLUEPRINT.md §4.6) by the tax component on every order.
 * Null before capture, which is why `Order.gatewayFeePaise` defaults to 0 and is filled in by
 * the webhook rather than at order creation.
 */
export function gatewayFeePaiseFrom(entity: Record<string, unknown>): number {
  const fee = num(entity.fee);
  return fee !== null && fee > 0 ? fee : 0;
}

/** Test seam. Drops the memoised client so a credential change is picked up. */
export function resetRazorpayClientCache(): void {
  cachedClient = null;
}
