/**
 * Send ONE real WhatsApp template message through Omnly, with sample values, to check that a
 * template is approved, its wid is right and its variables line up.
 *
 *   WHATSAPP_NOTIFICATIONS_ENABLED=true npx tsx --conditions=react-server --env-file=.env.local \
 *     scripts/omnly-send-test.ts --to +91XXXXXXXXXX --type booking_confirmed [--button <suffix>] --i-confirm
 *
 * **This sends a real, billed message to a real phone.** It refuses unless all of these hold:
 *   - `--i-confirm` is passed;
 *   - `WHATSAPP_NOTIFICATIONS_ENABLED` is on *for this process*. Setting it on the command line, as
 *     above, switches it on for this one run without touching the hosting environment;
 *   - `--to` is an Indian mobile in E.164;
 *   - the type's `OMNLY_WID_*` variable is set.
 *
 * Every refusal happens before any network call. Types: booking_confirmed, event_reminder,
 * event_updated, event_cancelled, organiser_new_booking. `--button` supplies the URL-button suffix
 * (`button_param_value`) for a template that has a dynamic URL button.
 */
import { parseArgs } from "node:util";
import {
  getOmnlyTemplateWid,
  readOmnlyConfig,
  readWhatsAppFlag,
  type OmnlyNotificationType,
} from "../src/lib/omnly/config";
import { sendTemplate } from "../src/lib/omnly/client";
import { splitE164 } from "../src/lib/omnly/phone";

/** Sample values in the variable order of the templates in the Phase 0 appendix. */
const SAMPLES: Record<string, { type: OmnlyNotificationType; bodyValues: Record<string, string> }> = {
  booking_confirmed: {
    type: "TICKET_ISSUED",
    bodyValues: {
      "1": "Test Attendee",
      "2": "EventsForge Test Event",
      "3": "31/12/2026",
      "4": "07:00 PM IST",
      "5": "Test Venue, Hyderabad",
      "6": "1",
      "7": "EF-TEST00",
      "8": "₹0",
    },
  },
  event_reminder: {
    type: "EVENT_REMINDER_24H",
    bodyValues: {
      "1": "Test Attendee",
      "2": "EventsForge Test Event",
      "3": "31/12/2026",
      "4": "07:00 PM IST",
      "5": "Test Venue, Hyderabad",
      "6": "EF-TEST00",
    },
  },
  event_updated: {
    type: "EVENT_UPDATED",
    bodyValues: {
      "1": "Test Attendee",
      "2": "EventsForge Test Event",
      "3": "EF-TEST00",
      "4": "This is a test of the event update message.",
      "5": "31/12/2026, 07:00 PM IST",
      "6": "Test Venue, Hyderabad",
    },
  },
  event_cancelled: {
    type: "EVENT_CANCELLED",
    bodyValues: {
      "1": "Test Attendee",
      "2": "EventsForge Test Event",
      "3": "31/12/2026",
      "4": "EF-TEST00",
      "5": "This is a test message. No event has been cancelled.",
    },
  },
  organiser_new_booking: {
    type: "ORGANIZER_NEW_ORDER",
    bodyValues: {
      "1": "EventsForge Test Event",
      "2": "1",
      "3": "₹0",
      "4": "EF-TEST00",
      "5": "1",
    },
  },
};

function refuse(message: string): never {
  console.error(`Refusing: ${message}`);
  process.exit(2);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      to: { type: "string" },
      type: { type: "string" },
      button: { type: "string" },
      "i-confirm": { type: "boolean", default: false },
    },
    strict: true,
  });

  if (!values["i-confirm"]) {
    refuse("this sends a real, billed WhatsApp message. Re-run with --i-confirm if that is what you want.");
  }
  if (!readWhatsAppFlag().enabled) {
    refuse("WHATSAPP_NOTIFICATIONS_ENABLED is off. Prefix the command with WHATSAPP_NOTIFICATIONS_ENABLED=true for this run.");
  }
  const sample = values.type ? SAMPLES[values.type] : undefined;
  if (!sample) refuse(`--type must be one of: ${Object.keys(SAMPLES).join(", ")}`);
  if (!values.to) refuse("--to +91XXXXXXXXXX is required");
  const phone = splitE164(values.to);
  if (!phone.ok) refuse(`--to: ${phone.error}`);

  const config = readOmnlyConfig();
  if (!config.ok) refuse(`Omnly is not usable: ${config.issues.join("; ")}`);
  const wid = getOmnlyTemplateWid(sample.type);
  if (!wid) refuse(`no template id for ${values.type} — set its OMNLY_WID_* variable`);

  console.log(`Sending ${values.type} (wid ${wid}) to +${phone.countryCode} ******${phone.mobile.slice(-4)} …`);
  const result = await sendTemplate(
    {
      to: values.to,
      wid,
      type: "text",
      bodyValues: sample.bodyValues,
      ...(values.button ? { buttonParamValue: values.button } : {}),
    },
    { config: config.config }
  );
  // The client has already redacted `raw` and `error`.
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("Unexpected failure:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
);
