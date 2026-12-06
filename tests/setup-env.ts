/**
 * Vitest global setup — runs before any test file.
 *
 * `.env.local` currently holds **live** Razorpay credentials (`rzp_live_…`), and the test
 * scripts load that file wholesale via `dotenv -e .env.local`. Nothing in the suite is
 * supposed to reach the gateway, but "supposed to" is not a control: one accidental
 * `createRazorpayOrder()` in a future test would create a real order on a real merchant
 * account, and the failure would be discovered in a settlement report rather than in CI.
 *
 * So the live pair is stripped here, before any test file is imported. Two things follow,
 * both deliberate:
 *
 *   - `isRazorpayConfigured()` reads false during tests. That is what makes checkout's
 *     "a ₹0 order never touches Razorpay" a *proof* rather than an observation — the assertion
 *     is that the free path does not call a gateway that is not even configured.
 *   - Signature verification is unaffected. `verifyPaymentSignature` / `verifyWebhookSignature`
 *     take the secret as an explicit argument rather than reading `process.env`, precisely so
 *     they can be exercised with a local secret. Those tests keep working.
 *
 * A *test-mode* key (`rzp_test_…`) is left in place: it is safe to exercise, and when one is
 * eventually configured the integration tests that need it should run.
 */

const LIVE_KEY_PREFIX = "rzp_live_";

const keyId = process.env.RAZORPAY_KEY_ID ?? process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;

if (keyId?.startsWith(LIVE_KEY_PREFIX)) {
  delete process.env.RAZORPAY_KEY_ID;
  delete process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
  delete process.env.RAZORPAY_KEY_SECRET;
  delete process.env.RAZORPAY_WEBHOOK_SECRET;

  console.warn(
    "[tests] Live Razorpay credentials detected in the environment and stripped for this run. " +
      "Tests never call the gateway; supply rzp_test_ keys to exercise it."
  );
}

/**
 * The same control, for AgentMail.
 *
 * `notify()` is reachable from the checkout tests via `fulfillOrder()`, and `.env.local` now
 * holds a live AgentMail key. Without this, confirming a free order in a test would send a
 * real email to a fixture address on a domain that does not exist — every one of which bounces
 * and charges that bounce against the sending domain's reputation. Deliverability is not
 * something to spend on test fixtures.
 *
 * With the key removed, `isAgentMailConfigured()` reads false, the EMAIL channel records a
 * FAILED `NotificationLog` row, and the assertion that a delivery failure never un-pays an
 * order becomes testable rather than theoretical.
 */
if (process.env.AGENTMAIL_API_KEY) {
  delete process.env.AGENTMAIL_API_KEY;
  console.warn(
    "[tests] AgentMail credentials stripped for this run. Tests never send real email."
  );
}

/**
 * The same control, for Vercel Blob.
 *
 * `uploadBrandImage()` reaches `put()` from `@vercel/blob`, and unlike the gateway there is no
 * "test mode" token — a live token writes a real object to real, billed storage. Worse, nothing
 * in this codebase ever deletes a blob (PRODUCTION-HARDENING §5 records orphans as accepted), so
 * every accidental upload from a test run would persist for ever with no cleanup path. That is
 * the orphan problem industrialized.
 *
 * With the token removed, `isBlobConfigured()` reads false and the assertion that a missing
 * integration degrades to a typed `NOT_CONFIGURED` — rather than throwing, or reaching the
 * network — becomes testable rather than theoretical. It is also exactly the state CI's *bare*
 * job runs the whole suite in.
 */
if (process.env.BLOB_READ_WRITE_TOKEN) {
  delete process.env.BLOB_READ_WRITE_TOKEN;
  console.warn(
    "[tests] Vercel Blob credentials stripped for this run. Tests never write a real blob."
  );
}

/**
 * The same control, for Razorpay Connect (PLAN-RAZORPAY-CONNECT.md).
 *
 * These hold a live OAuth client secret, the partner webhook secret and the key that decrypts
 * every organizer's stored Razorpay token. A test must never be able to reach the OAuth
 * endpoints or decrypt a real token, and with them blank `isRazorpayOauthConfigured()` and
 * `isSecretBoxConfigured()` read false, which is also the state CI's bare job runs in. Set to
 * empty rather than deleted, the convention in this file; tests that need a value stub their own.
 */
for (const name of [
  "RAZORPAY_OAUTH_CLIENT_ID",
  "RAZORPAY_OAUTH_CLIENT_SECRET",
  "RAZORPAY_OAUTH_MODE",
  "RAZORPAY_PARTNER_WEBHOOK_SECRET",
  "RAZORPAY_OAUTH_STATE_SECRET",
  "PAYMENT_KEYS_ENCRYPTION_KEY",
  // An override that lets a production build sell through a TEST-mode connection. Never
  // inherited by a test run: a test that needs it stubs it.
  "ALLOW_TEST_RAZORPAY_IN_PROD",
]) {
  if (process.env[name]) process.env[name] = "";
}

/**
 * The same control, for WhatsApp via Omnly (`src/lib/omnly/config.ts`).
 *
 * Omnly has no test mode: a live authkey sends a real, billed WhatsApp message to a real phone,
 * and fixture numbers like +919876543210 belong to somebody. The flag is blanked as well as the
 * key, so a test can never reach the send path by inheriting `WHATSAPP_NOTIFICATIONS_ENABLED=true`
 * from `.env.local` — every test that needs either one stubs it, against a mocked `fetch`.
 */
for (const name of [
  "OMNLY_AUTHKEY",
  "OMNLY_WEBHOOK_TOKEN",
  "WHATSAPP_NOTIFICATIONS_ENABLED",
  "WHATSAPP_INBOUND_ENABLED",
]) {
  if (process.env[name]) process.env[name] = "";
}
