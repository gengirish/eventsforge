/**
 * Print the Omnly account's WhatsApp balance. Server-side admin tool; read-only, sends nothing.
 *
 *   npx tsx --conditions=react-server --env-file=.env.local scripts/omnly-balance.ts
 *
 * `--conditions=react-server` lets `src/lib/omnly/config.ts` load: it carries `import "server-only"`,
 * whose default export throws outside a server bundle. That condition is how this script declares
 * itself server code.
 *
 * **Why this lives in scripts/ and nowhere in src/.** Omnly's balance endpoint is GET-only and
 * takes the authkey in the query string, where a proxy, an access log or an error report records
 * it. A request handler calling it would put the key in Vercel's request logs on every call, so
 * the only caller is a person at a terminal. The URL is built here and never printed; everything
 * printed goes through `redact.ts`.
 */
import { readOmnlyConfig } from "../src/lib/omnly/config";
import { redactText, redactValue, secretVariants } from "../src/lib/omnly/redact";

const BALANCE_PATH = "/restapi/getbalance.php";
const TIMEOUT_MS = 10_000;

async function main(): Promise<number> {
  const result = readOmnlyConfig();
  if (!result.ok) {
    console.error(`Omnly is ${result.reason === "NOT_CONFIGURED" ? "not configured" : "misconfigured"}:`);
    for (const issue of result.issues) console.error(`  - ${issue}`);
    return 1;
  }
  const { config } = result;
  const secrets = secretVariants(config.authKey);

  const url = new URL(`${config.baseUrl}${BALANCE_PATH}`);
  url.searchParams.set("authkey", config.authKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal, redirect: "manual", cache: "no-store" });
    const text = (await res.text()).slice(0, 4_000);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // plain text is fine; Omnly's response format is undocumented
    }
    const shown = JSON.stringify(redactValue(body, secrets), null, 2);
    console.log(`HTTP ${res.status}`);
    console.log(shown);
    return res.ok ? 0 : 1;
  } catch (err) {
    const message = controller.signal.aborted
      ? `no response within ${TIMEOUT_MS} ms`
      : err instanceof Error
        ? err.message
        : String(err);
    console.error(`Balance request failed: ${redactText(message, secrets)}`);
    return 1;
  } finally {
    clearTimeout(timer);
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("Unexpected failure:", err instanceof Error ? err.name : "error");
    process.exit(1);
  }
);
