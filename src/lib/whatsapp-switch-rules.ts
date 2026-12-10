/**
 * Whether an organization may send WhatsApp — the pure, client-safe half. The database half
 * (loading the switches, the operator's writes) is src/lib/whatsapp-switch.ts.
 *
 * Four gates, every one of which must be open:
 *
 *   DEPLOYMENT  `WHATSAPP_NOTIFICATIONS_ENABLED` — the environment's ceiling. Nothing the operator
 *               or an organizer does can send what the deployment has switched off.
 *   PLATFORM    `PlatformSetting.whatsappEnabled` — the operator's switch in /admin, no redeploy.
 *   BLOCKED     `Organization.whatsappBlocked` — the operator's block on one organization.
 *   ORGANIZER   `Organization.whatsappEnabled` — the organizer's own choice. Off by default.
 *
 * `offBy` names the *first* closed gate in that order, so a row or a settings card reports the
 * reason that would still stand if the ones below it were opened: telling an organizer "you have
 * it switched off" while the platform has it off too sends them to a toggle that changes nothing.
 */

export type WhatsAppGate = "DEPLOYMENT" | "PLATFORM" | "BLOCKED" | "ORGANIZER";

export type WhatsAppSwitchInput = {
  deploymentEnabled: boolean;
  platformEnabled: boolean;
  org: { whatsappEnabled: boolean; whatsappBlocked: boolean } | null;
};

export type WhatsAppSwitch = {
  enabled: boolean;
  /** The first closed gate, or `null` when every gate is open. */
  offBy: WhatsAppGate | null;
};

export function resolveWhatsAppSwitch(input: WhatsAppSwitchInput): WhatsAppSwitch {
  if (!input.deploymentEnabled) return { enabled: false, offBy: "DEPLOYMENT" };
  if (!input.platformEnabled) return { enabled: false, offBy: "PLATFORM" };
  // A missing org (deleted mid-flight) sends nothing; "the organizer has it off" is the honest
  // nearest reason, and there is no organizer left to read it.
  if (!input.org) return { enabled: false, offBy: "ORGANIZER" };
  if (input.org.whatsappBlocked) return { enabled: false, offBy: "BLOCKED" };
  if (!input.org.whatsappEnabled) return { enabled: false, offBy: "ORGANIZER" };
  return { enabled: true, offBy: null };
}

/** What a settings card or the operator's org panel shows: each gate, and the verdict. */
export type WhatsAppSwitchView = {
  deploymentEnabled: boolean;
  platformEnabled: boolean;
  /** The organizer's own choice (`Organization.whatsappEnabled`). */
  orgEnabled: boolean;
  /** The operator's block (`Organization.whatsappBlocked`). */
  orgBlocked: boolean;
} & WhatsAppSwitch;

/**
 * Why nothing was sent, in words an organizer can act on. Stored on a skipped `NotificationLog`
 * row (the organizer's notifications list shows it) and returned by a refused resend, so it never
 * names an environment variable.
 */
export const WHATSAPP_OFF_REASON: Record<WhatsAppGate, string> = {
  DEPLOYMENT: "WhatsApp is switched off for the whole site",
  PLATFORM: "WhatsApp is paused for every organization by IntelliForge",
  BLOCKED: "WhatsApp is turned off for this organization by IntelliForge",
  ORGANIZER: "WhatsApp is switched off in this organization's settings",
};
