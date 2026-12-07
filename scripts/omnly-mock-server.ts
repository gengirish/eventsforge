/**
 * Run the Omnly mock (`tests/mocks/omnly-mock.ts`) on its own, for trying the WhatsApp flow by hand
 * against a local dev server. Nothing reaches the real provider: it listens on 127.0.0.1 only.
 *
 *   npx tsx scripts/omnly-mock-server.ts --port 3199 --authkey local-mock-key \
 *     [--webhook "http://localhost:3000/api/webhooks/omnly/status?token=<OMNLY_WEBHOOK_TOKEN>"] \
 *     [--receipts Delivered,Read] [--fail-mobile 9000000001] [--balance 500]
 *
 * Then start the app with the matching env (never your real key):
 *
 *   WHATSAPP_NOTIFICATIONS_ENABLED=true OMNLY_BASE_URL=http://127.0.0.1:3199 \
 *   OMNLY_AUTHKEY=local-mock-key OMNLY_WEBHOOK_TOKEN=<32+ chars> \
 *   OMNLY_WID_BOOKING_CONFIRMED=101 OMNLY_WID_EVENT_REMINDER=102 OMNLY_WID_EVENT_UPDATED=103 \
 *   OMNLY_WID_EVENT_CANCELLED=104 OMNLY_WID_ORGANISER_NEW_BOOKING=105 \
 *   NEXT_PUBLIC_APP_URL=https://local.eventsforge.invalid npm run dev
 *
 * `NEXT_PUBLIC_APP_URL` must not be localhost: delivery and Resend both refuse to send a ticket
 * link pointing at localhost (`unusableBaseUrl()`), so with the default nothing is queued at all.
 *
 * `--fail-mobile` answers HTTP 400 for that national number, to see a FAILED row and its reason.
 * The balance script works against it too: `OMNLY_BASE_URL=http://127.0.0.1:3199
 * OMNLY_AUTHKEY=local-mock-key npx tsx scripts/omnly-balance.ts`.
 *
 * Ctrl-C prints a summary of what was received.
 */
import { parseArgs } from "node:util";
import { startOmnlyMock, type ReceiptStatus } from "../tests/mocks/omnly-mock";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "3199" },
    authkey: { type: "string" },
    webhook: { type: "string" },
    receipts: { type: "string", default: "Delivered,Read" },
    "fail-mobile": { type: "string" },
    balance: { type: "string", default: "1000" },
  },
});

if (!values.authkey || values.authkey.length < 8) {
  console.error("--authkey is required (8+ characters) and must match the app's OMNLY_AUTHKEY. Never use the real key.");
  process.exit(2);
}
if (values.webhook && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(values.webhook)) {
  console.error("--webhook must be a local URL (http://localhost:<port>/api/webhooks/omnly/status?token=…).");
  process.exit(2);
}

const sequence = values.receipts
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean) as ReceiptStatus[];
for (const s of sequence) {
  if (!["Sent", "Delivered", "Read", "Failed"].includes(s)) {
    console.error(`--receipts: unknown status ${s} (use Sent, Delivered, Read, Failed)`);
    process.exit(2);
  }
}

const failMobile = values["fail-mobile"];
const mock = await startOmnlyMock({
  port: Number(values.port),
  authKey: values.authkey,
  balance: Number(values.balance),
  reply: (send) =>
    failMobile && send.mobile === failMobile
      ? { kind: "http", status: 400, message: "Recipient is not a valid WhatsApp user (mock)" }
      : { kind: "success" },
  ...(values.webhook ? { receipts: { webhookUrl: values.webhook, sequence } } : {}),
  log: (line) => console.log(`[omnly-mock] ${line}`),
});

console.log(`[omnly-mock] listening on ${mock.baseUrl} — set OMNLY_BASE_URL to this.`);
console.log(
  values.webhook
    ? `[omnly-mock] receipts (${sequence.join(" → ")}) go to ${values.webhook.replace(/token=[^&]+/, "token=…")}`
    : "[omnly-mock] no --webhook: no delivery receipts will be posted."
);

process.on("SIGINT", async () => {
  console.log(`\n[omnly-mock] ${mock.requests.length} requests, ${mock.sends.length} messages accepted, ${mock.receipts.length} receipts posted.`);
  for (const s of mock.sends) {
    console.log(`  wid ${s.wid} → ${s.countryCode}${s.mobile.slice(0, 2)}******${s.mobile.slice(-2)}  ${s.logId}`);
  }
  await mock.close();
  process.exit(0);
});
