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
