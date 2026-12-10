import { defineConfig } from "@playwright/test";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";

const E2E_PORT = process.env.E2E_PORT || "3100";
const baseURL = process.env.E2E_BASE_URL || `http://localhost:${E2E_PORT}`;

/**
 * Read .env.local explicitly — the app's env lives there, not in .env, and Playwright's
 * webServer does not inherit dotenv loading. Same helper as
 * intelliforge-bootcamp/playwright.config.ts.
 */
function loadEnvLocal(): Record<string, string> {
  const path = resolve(process.cwd(), ".env.local");
  const env: Record<string, string> = {};
  if (!existsSync(path)) return env;

  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
  return env;
}

const localEnv = loadEnvLocal();

/**
 * Strip live Razorpay credentials before they reach the dev server.
 *
 * `tests/setup-env.ts` does exactly this for Vitest and explains why; this is the same control
 * for the e2e suite, which needed it the moment `/api/checkout/hold` existed. That route calls
 * `attachRazorpayOrder()` for any non-zero cart, which calls the real Orders API. With
 * `rzp_live_…` in the environment, a single e2e run against a paid event would create real
 * orders on a real merchant account, and the evidence would surface in a settlement report
 * rather than in CI.
 *
 * What the suite gets instead is `isRazorpayConfigured() === false`, which is a *better* test
 * surface, not a worse one: the paid path's refusals (503 NOT_CONFIGURED, and confirm failing
 * closed when it cannot verify) are exactly the branches that must never fall open, and the
 * free path — which skips the gateway entirely by design — is unaffected.
 *
 * The webhook secret is forced to a fixed value rather than dropped: signature verification is
 * pure HMAC with no network call, so the tests sign their own payloads and prove the receiver
 * rejects a forgery. A test-mode key pair (`rzp_test_…`) is left alone.
 */
const LIVE_KEY_PREFIX = "rzp_live_";
const hasLiveKeys = (localEnv.RAZORPAY_KEY_ID ?? localEnv.NEXT_PUBLIC_RAZORPAY_KEY_ID ?? "").startsWith(
  LIVE_KEY_PREFIX
);

if (hasLiveKeys) {
  // **Set to empty, do not delete.** Deleting these keys from the object below achieves
  // nothing: `next dev` loads `.env.local` from disk on its own (it prints
  // "Environments: .env.local" on boot), so a key merely absent here is read straight off the
  // filesystem anyway. The first version of this guard did delete them, and the paid-cart
  // spec caught it — the route returned 502 GATEWAY_ERROR, meaning `isRazorpayConfigured()`
  // was true and a live Orders API call had actually been attempted.
  //
  // An explicit empty string wins because Next gives precedence to variables already present
  // in `process.env` over anything in a `.env` file, and `getRazorpayConfig()` treats "" as
  // absent (`if (!keyId || !keySecret) return null`).
  localEnv.RAZORPAY_KEY_ID = "";
  localEnv.NEXT_PUBLIC_RAZORPAY_KEY_ID = "";
  localEnv.RAZORPAY_KEY_SECRET = "";
  console.warn(
    "[e2e] Live Razorpay credentials detected and withheld from the dev server. " +
      "The gateway is unconfigured for this run; supply rzp_test_ keys to exercise it."
  );
}

/** Shared with the specs through the same name, so both sides sign with one value. */
export const E2E_WEBHOOK_SECRET = "e2e_webhook_secret";

/**
 * The one Clerk id the e2e dev server treats as a platform operator (`OPERATOR_CLERK_USER_IDS`),
 * shared with `admin-console.spec.ts`. Never an id any fixture org's admin carries, so every other
 * spec's identities stay non-operators — which `admin-console.spec.ts` also asserts.
 */
export const E2E_OPERATOR_CLERK_ID = "e2e-platform-operator";

/**
 * Withhold AgentMail for the same reason, and it matters more here than for Razorpay.
 *
 * The checkout spec confirms a free order, which runs `fulfillOrder()` → `notify()` → a real
 * send. The recipients are fixture addresses on domains that do not exist
 * (`buyer@checkout-1785…test`), so every run would emit a handful of guaranteed hard bounces
 * against the sending domain — and bounce rate is the metric that quietly destroys
 * deliverability for the real ticket emails.
 *
 * Empty rather than deleted, for the reason spelled out above: `next dev` reads `.env.local`
 * off disk itself.
 */
if (localEnv.AGENTMAIL_API_KEY) {
  localEnv.AGENTMAIL_API_KEY = "";
  console.warn("[e2e] AgentMail credentials withheld from the dev server. No real email is sent.");
}

/**
 * The same control, for Vercel Blob — and **set to empty, not deleted**, for the reason spelled
 * out above the Razorpay block: `next dev` loads `.env.local` off disk itself, so a merely-absent
 * key is read straight back.
 *
 * There is no test-mode token for Blob. A live one writes real, billed objects, and nothing in
 * this codebase ever deletes a blob — so an accidental upload from an e2e run persists for ever.
 * Withheld, the upload routes answer 503 and the specs assert the degradation instead, which is
 * the behaviour that actually needs pinning.
 */
if (localEnv.BLOB_READ_WRITE_TOKEN) {
  localEnv.BLOB_READ_WRITE_TOKEN = "";
  console.warn("[e2e] Vercel Blob credentials withheld from the dev server. No real blob is written.");
}

/**
 * The same control, for Razorpay Connect (PLAN-RAZORPAY-CONNECT.md): the OAuth client secret,
 * the partner webhook secret and the key that decrypts organizers' stored tokens. **Set to empty,
 * not deleted**, for the reason spelled out above the Razorpay block. With them blank the Connect
 * button stays hidden and every connected-rail path degrades to its unconfigured refusal, which
 * is the branch the e2e specs assert.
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
  if (localEnv[name]) localEnv[name] = "";
}

/**
 * WhatsApp via Omnly. No test mode exists — a live authkey sends a real, billed message to a real
 * phone — so the key, the webhook token and the master switch are all blanked, matching
 * `tests/setup-env.ts`. A spec that exercises sending points `OMNLY_BASE_URL` at the mock server.
 */
for (const name of [
  "OMNLY_AUTHKEY",
  "OMNLY_WEBHOOK_TOKEN",
  "WHATSAPP_NOTIFICATIONS_ENABLED",
  "WHATSAPP_INBOUND_ENABLED",
]) {
  if (localEnv[name]) localEnv[name] = "";
}

/**
 * The database, which is the one credential this file used to hand straight through.
 *
 * Razorpay, AgentMail and Blob are all withheld above. `DATABASE_URL` was not — and CLAUDE.md
 * has carried the warning in prose ever since: *"`npm run test:e2e` runs against whatever
 * `DATABASE_URL` is in `.env.local`, and that is production."* That is not a hypothetical. 33 of
 * 34 organizations in the production database were once `checkout-test-…` throwaways, a dozen of
 * them PUBLISHED and publicly listed.
 *
 * Two changes turn that documented footgun into an enforced one.
 *
 * **1. An already-set `DATABASE_URL` wins over `.env.local`.** Everywhere else in this file
 * `localEnv` deliberately overrides `process.env`, because the point is to *withhold* what is on
 * disk. Here the precedence has to invert, and `tests/e2e/helpers.ts` already inverts it
 * (`if (!(key in process.env))`) — so before this, exporting a safe URL protected the spec
 * process while the dev server quietly kept using production. The two halves pointing at
 * different databases is worse than either alone: fixtures are written to one and read from the
 * other, and the failures read as flakiness rather than as the misconfiguration they are.
 *
 * **2. A remote host aborts the run.** Anything that is not loopback is refused unless
 * `E2E_ALLOW_REMOTE_DB=1` says otherwise. The specs seed organizations, take holds and mint
 * tickets; `scripts/purge-e2e-records.mjs` exists precisely because cleaning that up afterwards
 * is not automatic. CI is unaffected — its Postgres service container is `localhost`.
 */
const E2E_LOOPBACK_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "postgres", "db"]);

function dbHostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

// Precedence inverted for these two keys only — see (1) above.
if (process.env.DATABASE_URL) localEnv.DATABASE_URL = process.env.DATABASE_URL;
if (process.env.DIRECT_URL) localEnv.DIRECT_URL = process.env.DIRECT_URL;

const e2eDbHost = dbHostOf(localEnv.DATABASE_URL ?? process.env.DATABASE_URL);
if (e2eDbHost && !E2E_LOOPBACK_DB_HOSTS.has(e2eDbHost) && process.env.E2E_ALLOW_REMOTE_DB !== "1") {
  throw new Error(
    `[e2e] Refusing to run against a non-local database (${e2eDbHost}).\n` +
      "These specs create organizations, orders and tickets, and nothing removes them for you.\n\n" +
      "Point them at a throwaway instead:\n" +
      "  docker run -d --name ef-e2e -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=eventsforge \\\n" +
      "    -p 55432:5432 postgres:17 -c max_connections=500\n" +
      '  export DATABASE_URL="postgresql://postgres:postgres@localhost:55432/eventsforge?schema=public"\n' +
      '  export DIRECT_URL="$DATABASE_URL"\n' +
      "  npx prisma migrate deploy && npm run test:e2e\n\n" +
      "If you really mean to use a remote database, set E2E_ALLOW_REMOTE_DB=1 — and read\n" +
      "scripts/purge-e2e-records.mjs first, including why it deletes the ORGANIZATION rather\n" +
      "than the orders."
  );
}

/*
 * One ticket signing secret for both sides. The dev server verifies QR payloads with it, and
 * the specs sign their own with `signQr()` (tests/e2e/helpers.ts), which reads process.env.
 * The server used to get `.env.local`'s value or the default while the specs read the shell's,
 * so any shell that set TICKET_SIGNING_SECRET (CI does) signed with one key and verified with
 * another: BAD_SIGNATURE at the door and a manifest digest that prefixed nothing. Publishing the
 * resolved value to process.env here reaches the workers, which inherit this process's env.
 */
const E2E_TICKET_SIGNING_SECRET =
  localEnv.TICKET_SIGNING_SECRET ||
  process.env.TICKET_SIGNING_SECRET ||
  "e2e_ticket_signing_secret";
process.env.TICKET_SIGNING_SECRET = E2E_TICKET_SIGNING_SECRET;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  // CI writes the HTML report too: ci.yml uploads playwright-report/ on every run, and with
  // "list" alone that step found nothing and uploaded nothing.
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "html",
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  timeout: 30_000,
  expect: { timeout: 10_000 },
  webServer: {
    command: `npx next dev --turbopack -p ${E2E_PORT}`,
    url: baseURL,
    reuseExistingServer: false,
    // Turbopack cold start plus the first on-demand route compile runs ~60s on a cold
    // cache; 120s leaves no headroom on a loaded CI runner.
    timeout: 240_000,
    env: {
      ...process.env,
      ...localEnv,
      // Playwright cannot drive Clerk's UI — swap the middleware for a pass-through and
      // pick the *Stub variant of the X / XClerk / XStub component triple.
      E2E_BYPASS_CLERK: "1",
      NEXT_PUBLIC_E2E_BYPASS: "1",
      // Fixed, never the real one: the specs sign payloads with this exact value.
      RAZORPAY_WEBHOOK_SECRET: E2E_WEBHOOK_SECRET,
      TICKET_SIGNING_SECRET: E2E_TICKET_SIGNING_SECRET,
      OPERATOR_CLERK_USER_IDS: E2E_OPERATOR_CLERK_ID,
    },
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
