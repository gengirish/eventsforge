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
  /**
   * ISO currency from the payment entity. Optional so existing literals stay valid; `toPayment()`
   * always sets it. Read by the connected-rail confirm, which must see `INR` from Razorpay's own
   * record rather than assume it.
   */
  currency?: string | null;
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
    fetchPayments(orderId: string): Promise<Record<string, unknown>>;
  };
  payments: {
    fetch(paymentId: string): Promise<Record<string, unknown>>;
  };
};

/**
 * A Razorpay collection response: `{ entity: "collection", count, items: [...] }`.
 *
 * Declared here rather than inlined because `fetchRazorpayOrderPayments()` must treat a missing
 * or non-array `items` as *no payments*, never as a crash — it runs inside a cron sweep whose
 * whole job is to keep going when one order's data is strange.
 */
type RazorpayCollection = { items?: unknown };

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
 * Every payment Razorpay holds against one of *our* order ids.
 *
 * `fetchRazorpayPayment()` answers "what is the state of this payment", which presumes we know a
 * payment id. `cron/reconcile-orders` never does: the case it exists for is a buyer who paid and
 * then closed the tab while the webhook was lost, so the only identifier this side of the
 * transaction is `Order.razorpayOrderId`, written at `/hold` before the buyer ever reached the
 * gateway. This is the lookup that turns that into an answer.
 *
 * **An empty list is a successful answer, not a failure.** "Razorpay has no payment for this
 * order" is the *expected* result for the overwhelming majority of stale PENDING orders — carts
 * that were abandoned. Reporting that as an error would bury the handful that did pay under
 * thousands that did not, so the empty collection returns `ok: true` with `[]`.
 *
 * A single order can carry several payments: a failed attempt followed by a successful retry is
 * ordinary on UPI and on 3DS cards. Every entity is returned and the *caller* decides which one
 * counts — `reconcile.ts` takes only `captured`, and never sums them.
 */
export async function fetchRazorpayOrderPayments(
  orderId: string
): Promise<RazorpayResult<RazorpayPayment[]>> {
  if (!orderId) {
    return { ok: false, reason: "REQUEST_FAILED", message: "A Razorpay order id is required" };
  }

  const client = await getClient();
  if (!client) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "Razorpay is not configured" };
  }

  try {
    const collection = (await client.orders.fetchPayments(orderId)) as RazorpayCollection;
    const items = Array.isArray(collection?.items) ? collection.items : [];
    return {
      ok: true,
      value: items
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .map(toPayment),
    };
  } catch (err) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: err instanceof Error ? err.message : "Razorpay order payment lookup failed",
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Refunds
// ─────────────────────────────────────────────────────────────────────────────

const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";

function basicAuthHeader(config: RazorpayConfig): string {
  return "Basic " + Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64");
}

export type RazorpayRefund = {
  id: string;
  paymentId: string;
  amountPaise: number;
  currency: string;
  /**
   * Razorpay's own status **for this call's response only**: normally `"pending"`, and
   * occasionally `"processed"` when Razorpay settles instantly (rare, mostly UPI/card
   * instant-refund flows). See the doc comment on `createRazorpayRefund()` — this field must
   * not be read as confirmation that money has moved.
   */
  status: string;
  /** `"normal"` or `"optimum"` once Razorpay has decided; `null` immediately after creation. */
  speed: string | null;
};

/**
 * Issue a refund against a captured payment.
 *
 * PLAN-REFUNDS-SCANNER.md §R3. Called by `voidAndQueueRefund()` / `processRefund()` in
 * `src/lib/refunds.ts` and by `cron/drain-refunds` (both wave 2) — never by a route directly.
 *
 * ── Asynchronous by design — read this before wiring a caller ────────────────────────
 *
 * A Razorpay refund does not complete synchronously. This call's success response carries
 * `status: "pending"`; the money actually moves minutes to days later. **`Refund.status` in
 * this app must only be flipped `PENDING → PROCESSED` by the `refund.processed` webhook**
 * (matched on `razorpayRefundId`, `@unique` in the schema), never by this function returning
 * `ok: true`. This function's job ends at "Razorpay accepted the request"; it is not a
 * receipt that the attendee has their money back. Getting this wrong marks refunds complete
 * that have not happened.
 *
 * ── Why this talks to the REST API directly instead of the cached SDK client ─────────
 *
 * `createRazorpayOrder()` and `fetchRazorpayPayment()` go through `getClient()` /
 * `cachedClient` — the `razorpay` npm package (2.9.8 as installed here). That SDK's
 * `api.post()` (`node_modules/razorpay/dist/api.js`) never forwards a caller-supplied header:
 * `getValidHeaders()` allowlists only `X-Razorpay-Account` and `Content-Type`, and only at
 * client-construction time, not per call. There is no way to attach a per-request
 * `Idempotency-Key` to `payments.refund()` through that SDK as installed.
 *
 * `Idempotency-Key` is not optional here: it is the only thing that makes a network-timeout
 * retry of a refund safe, and a double-submitted refund is real money leaving the merchant
 * account twice. Rather than silently drop that safety property to keep using the SDK object,
 * this function authenticates the same way (`getRazorpayConfig()`, Basic auth) and calls the
 * REST endpoint itself so the header can actually be set. It still honours every other guard
 * the SDK path honours: `NOT_CONFIGURED` when unconfigured, never throwing for an ordinary
 * failure, and the same discriminated `RazorpayResult` shape. If a future SDK version adds
 * per-call header support, this can move back onto `getClient()` — until then this is a
 * deliberate deviation from the sibling functions' shape, not an oversight.
 */
export async function createRazorpayRefund(input: {
  paymentId: string;
  amountPaise: number;
  /**
   * Sent as the `Idempotency-Key` header. Caller-supplied so a retried request is provably
   * the same logical refund — `src/lib/refunds.ts` passes `Refund.requestKey`.
   */
  requestKey: string;
  notes?: Record<string, string>;
}): Promise<RazorpayResult<RazorpayRefund>> {
  if (!input.paymentId) {
    return { ok: false, reason: "REQUEST_FAILED", message: "A payment id is required" };
  }
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: "Razorpay refunds need a positive whole number of paise",
    };
  }
  if (!input.requestKey) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: "A requestKey is required so a retried refund cannot double-submit",
    };
  }

  const config = getRazorpayConfig();
  if (!config) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "Razorpay is not configured" };
  }

  // Same guard as createRazorpayOrder(), and more consequential here — a refund moves real
  // money immediately, where an order merely reserves one. See that function's comment for
  // the full rationale; unchanged here.
  if (
    config.keyId.startsWith("rzp_live_") &&
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_LIVE_RAZORPAY_IN_DEV !== "1"
  ) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message:
        "Refusing to issue a LIVE Razorpay refund outside production. Use rzp_test_ keys, " +
        "or set ALLOW_LIVE_RAZORPAY_IN_DEV=1 if you really mean to hit the live account.",
    };
  }

  let response: Response;
  try {
    response = await fetch(
      `${RAZORPAY_API_BASE}/payments/${encodeURIComponent(input.paymentId)}/refund`,
      {
        method: "POST",
        headers: {
          Authorization: basicAuthHeader(config),
          "Content-Type": "application/json",
          "Idempotency-Key": input.requestKey,
        },
        body: JSON.stringify({
          amount: input.amountPaise,
          notes: input.notes ?? {},
        }),
      }
    );
  } catch (err) {
    // Network failure — the caller cannot tell whether Razorpay received the request before
    // the connection dropped. This is exactly the case `Idempotency-Key` exists for: a retry
    // with the same `requestKey` is safe even though this attempt's outcome is unknown.
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      message: err instanceof Error ? err.message : "Razorpay refund request failed",
    };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  if (!response.ok) {
    if (response.status === 404) {
      return { ok: false, reason: "NOT_FOUND", message: "Payment not found" };
    }
    const errorEntity = body.error as Record<string, unknown> | undefined;
    const message =
      (errorEntity && str(errorEntity.description)) ??
      `Razorpay refund request failed (${response.status})`;
    // The message may echo request context; the credentials are never in it, and nothing here
    // stringifies `config`.
    return { ok: false, reason: "REQUEST_FAILED", message };
  }

  const id = str(body.id);
  if (!id) {
    return { ok: false, reason: "REQUEST_FAILED", message: "Razorpay returned no refund id" };
  }

  return { ok: true, value: toRefund(body, input.paymentId) };
}

/**
 * Normalise a refund entity — from `createRazorpayRefund()`'s response, or from
 * `payload.refund.entity` in a `refund.processed` / `refund.failed` webhook.
 *
 * Exported so the webhook route reads the same shape this module returns rather than
 * re-deriving field names, the same convention `toPayment()` follows below.
 * `fallbackPaymentId` covers the (theoretical) case where Razorpay omits `payment_id` on the
 * synchronous create response; every real payload observed includes it.
 */
export function toRefund(
  entity: Record<string, unknown>,
  fallbackPaymentId?: string
): RazorpayRefund {
  return {
    id: str(entity.id) ?? "",
    paymentId: str(entity.payment_id) ?? fallbackPaymentId ?? "",
    amountPaise: num(entity.amount) ?? 0,
    currency: str(entity.currency) ?? "INR",
    status: str(entity.status) ?? "pending",
    speed: str(entity.speed_processed) ?? str(entity.speed_requested),
  };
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
    currency: str(entity.currency),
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

// ─────────────────────────────────────────────────────────────────────────────
// Connected accounts (RAZORPAY_CONNECT rail) — PLAN-RAZORPAY-CONNECT.md
// ─────────────────────────────────────────────────────────────────────────────
//
// Everything above this line authenticates as IntelliForge with the platform key pair and is
// the proven money path of the GATEWAY rail. Everything below authenticates as an ORGANIZER,
// with the OAuth access token from `getConnectCreds()` (`src/lib/razorpay-connect.ts`) sent as
// `Authorization: Bearer`, against the organizer's own Razorpay account. The two halves share
// result shapes and the `toPayment` / `toRefund` normalisers and nothing else: a connected call
// never reads `getRazorpayConfig()`, and a platform call never sees a token.
//
// Plain `fetch`, not the SDK. The SDK is a singleton bound to one key pair, and here every call
// uses a different account. Same reasoning, and same shape, as `createRazorpayRefund()` above.
//
// Callers map the HTTP status the failure carries: 401 means the token was refused (record
// `AUTH` and ask the host to reconnect), 400/403 most likely means the account is not
// activated (record `ACCOUNT`). See `classifyConnectedRefusal()`. 5xx and network failures
// carry `status: null` or a 5xx and are transient.

/** What a connected call needs: the Bearer token, and the public token for the live-key guard. */
export type ConnectedCreds = {
  accessToken: string;
  /** `rzp_(test|live)_oauth_...`. Used here only for the live-outside-production guard. */
  publicToken: string;
};

/** A `RazorpayResult` failure that also carries the HTTP status (null when no response arrived). */
export type ConnectedFailure = {
  ok: false;
  reason: RazorpayFailure;
  message: string;
  status: number | null;
};

export type ConnectedResult<T> = { ok: true; value: T } | ConnectedFailure;

const CONNECTED_TIMEOUT_MS = 10_000;

/**
 * Which refusals mean "the host has something to fix". 401 is the token (reconnect); 400 and 403
 * are most likely an account that is not activated (finish KYC). Anything else, including 404,
 * 429 and 5xx, is not the host's doing and returns null.
 *
 * 400 is also what Razorpay answers for a malformed request of ours, so a caller that has just
 * sent an amount it computed itself should treat `ACCOUNT` as a hint to look, not a verdict.
 *
 * **A 400 means `ACCOUNT` only on order creation** (`op: "createOrder"`), the one call an
 * unactivated account refuses with a 400. On a capture or a refund a 400 is about THAT payment
 * (already captured, authorization lapsed, refund exceeds what is left, not refundable yet), and
 * flagging it would put a false "finish your KYC" on the host's settings card. The default is the
 * conservative reading, so a new caller cannot set the flag by forgetting the argument.
 */
export function classifyConnectedRefusal(
  status: number | null,
  op: "createOrder" | "other" = "other"
): "AUTH" | "ACCOUNT" | null {
  if (status === 401) return "AUTH";
  if (status === 403) return "ACCOUNT";
  if (status === 400 && op === "createOrder") return "ACCOUNT";
  return null;
}

/**
 * The live-key guard, ported from `createRazorpayOrder()`: an `rzp_live_oauth_` token creates
 * orders (and moves refunds) on a real host account, so outside production it needs a deliberate
 * `ALLOW_LIVE_RAZORPAY_IN_DEV=1`. Returns a failure to hand back, or null when allowed.
 */
function connectedLiveGuard(creds: ConnectedCreds, what: string): ConnectedFailure | null {
  if (
    creds.publicToken.startsWith("rzp_live_") &&
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_LIVE_RAZORPAY_IN_DEV !== "1"
  ) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: null,
      message:
        `Refusing to ${what} on a LIVE connected Razorpay account outside production. Use a ` +
        "test-mode connection, or set ALLOW_LIVE_RAZORPAY_IN_DEV=1 if you really mean to.",
    };
  }
  return null;
}

type ConnectedRequest = {
  method: "GET" | "POST";
  path: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
};

/**
 * One authenticated call. Never throws: a network failure is `status: null`, a non-2xx carries
 * its status and Razorpay's own description (which never contains the token).
 */
async function connectedFetch(
  creds: ConnectedCreds,
  req: ConnectedRequest,
  notFoundMessage: string
): Promise<{ ok: true; body: Record<string, unknown> } | ConnectedFailure> {
  let response: Response;
  try {
    response = await fetch(`${RAZORPAY_API_BASE}${req.path}`, {
      method: req.method,
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        ...(req.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(req.headers ?? {}),
      },
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      signal: AbortSignal.timeout(CONNECTED_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (err) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: null,
      message: err instanceof Error ? err.message : "Razorpay request failed",
    };
  }

  let body: Record<string, unknown>;
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  if (!response.ok) {
    if (response.status === 404) {
      return { ok: false, reason: "NOT_FOUND", status: 404, message: notFoundMessage };
    }
    const errorEntity = body.error as Record<string, unknown> | undefined;
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: response.status,
      message:
        (errorEntity && str(errorEntity.description)) ?? `Razorpay request failed (${response.status})`,
    };
  }
  return { ok: true, body };
}

/**
 * Create an order in the HOST's account. Asks for `payment_capture: 1` so a payment is captured
 * automatically: EventsForge mints only on `captured`, and an `authorized` payment would
 * otherwise depend on the host's own dashboard setting. If Razorpay does not honour it, the
 * partner webhook captures on `payment.authorized`.
 */
export async function createConnectedOrder(
  creds: ConnectedCreds,
  input: { amountPaise: number; receipt: string; notes?: Record<string, string>; currency?: string }
): Promise<ConnectedResult<RazorpayOrder>> {
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: null,
      message: "Razorpay orders need a positive whole number of paise",
    };
  }
  const refused = connectedLiveGuard(creds, "create an order");
  if (refused) return refused;

  const res = await connectedFetch(
    creds,
    {
      method: "POST",
      path: "/orders",
      body: {
        amount: input.amountPaise,
        currency: input.currency ?? "INR",
        receipt: input.receipt.slice(0, 40),
        notes: input.notes ?? {},
        payment_capture: 1,
      },
    },
    "Order not found"
  );
  if (!res.ok) return res;
  const id = str(res.body.id);
  if (!id) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "Razorpay returned no order id" };
  }
  return {
    ok: true,
    value: {
      id,
      amountPaise: num(res.body.amount) ?? input.amountPaise,
      currency: str(res.body.currency) ?? "INR",
      receipt: str(res.body.receipt),
      status: str(res.body.status) ?? "created",
    },
  };
}

/**
 * Every payment the host's account holds against one Razorpay order id. An empty list is a
 * successful answer, exactly as for `fetchRazorpayOrderPayments()`; the caller decides which
 * payment counts and only `captured` ever does.
 */
export async function fetchConnectedOrderPayments(
  creds: ConnectedCreds,
  orderId: string
): Promise<ConnectedResult<RazorpayPayment[]>> {
  if (!orderId) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "A Razorpay order id is required" };
  }
  const res = await connectedFetch(
    creds,
    { method: "GET", path: `/orders/${encodeURIComponent(orderId)}/payments` },
    "Order not found"
  );
  if (!res.ok) return res;
  const items = Array.isArray(res.body.items) ? res.body.items : [];
  return {
    ok: true,
    value: items
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map(toPayment),
  };
}

/** Fetch one payment from the host's account: Razorpay's own view, not the client's claim. */
export async function fetchConnectedPayment(
  creds: ConnectedCreds,
  paymentId: string
): Promise<ConnectedResult<RazorpayPayment>> {
  if (!paymentId) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "A payment id is required" };
  }
  const res = await connectedFetch(
    creds,
    { method: "GET", path: `/payments/${encodeURIComponent(paymentId)}` },
    "Payment not found"
  );
  if (!res.ok) return res;
  if (!str(res.body.id)) {
    return { ok: false, reason: "NOT_FOUND", status: null, message: "Payment not found" };
  }
  return { ok: true, value: toPayment(res.body) };
}

/**
 * Capture an `authorized` payment in the host's account, for the full order amount. Razorpay
 * answers 400 for a payment that is already captured; a caller that sees a failure should
 * re-fetch the payment and proceed if it is `captured`.
 */
export async function captureConnectedPayment(
  creds: ConnectedCreds,
  input: { paymentId: string; amountPaise: number; currency?: string }
): Promise<ConnectedResult<RazorpayPayment>> {
  if (!input.paymentId) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "A payment id is required" };
  }
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: null,
      message: "Razorpay captures need a positive whole number of paise",
    };
  }
  const refused = connectedLiveGuard(creds, "capture a payment");
  if (refused) return refused;

  const res = await connectedFetch(
    creds,
    {
      method: "POST",
      path: `/payments/${encodeURIComponent(input.paymentId)}/capture`,
      body: { amount: input.amountPaise, currency: input.currency ?? "INR" },
    },
    "Payment not found"
  );
  if (!res.ok) return res;
  if (!str(res.body.id)) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "Razorpay returned no payment id" };
  }
  return { ok: true, value: toPayment(res.body) };
}

/**
 * Refund a captured payment from the HOST's account. Asynchronous exactly like
 * `createRazorpayRefund()`: `status: "pending"` here is not a receipt, and `Refund.status` is
 * only ever flipped by the `refund.processed` webhook. `requestKey` (`Refund.requestKey`) is the
 * `Idempotency-Key`, which is what makes a timed-out retry safe.
 */
export async function createConnectedRefund(
  creds: ConnectedCreds,
  input: {
    paymentId: string;
    amountPaise: number;
    requestKey: string;
    notes?: Record<string, string>;
  }
): Promise<ConnectedResult<RazorpayRefund>> {
  if (!input.paymentId) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "A payment id is required" };
  }
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: null,
      message: "Razorpay refunds need a positive whole number of paise",
    };
  }
  if (!input.requestKey) {
    return {
      ok: false,
      reason: "REQUEST_FAILED",
      status: null,
      message: "A requestKey is required so a retried refund cannot double-submit",
    };
  }
  const refused = connectedLiveGuard(creds, "issue a refund");
  if (refused) return refused;

  const res = await connectedFetch(
    creds,
    {
      method: "POST",
      path: `/payments/${encodeURIComponent(input.paymentId)}/refund`,
      body: { amount: input.amountPaise, notes: input.notes ?? {} },
      headers: { "Idempotency-Key": input.requestKey },
    },
    "Payment not found"
  );
  if (!res.ok) return res;
  if (!str(res.body.id)) {
    return { ok: false, reason: "REQUEST_FAILED", status: null, message: "Razorpay returned no refund id" };
  }
  return { ok: true, value: toRefund(res.body, input.paymentId) };
}
