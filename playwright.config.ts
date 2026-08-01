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

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? "list" : "html",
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
      RAZORPAY_WEBHOOK_SECRET:
        localEnv.RAZORPAY_WEBHOOK_SECRET || "e2e_webhook_secret",
      TICKET_SIGNING_SECRET:
        localEnv.TICKET_SIGNING_SECRET || "e2e_ticket_signing_secret",
    },
  },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
});
