import { describe, expect, it } from "vitest";
import { resolveWhatsAppSwitch, WHATSAPP_OFF_REASON, type WhatsAppGate } from "@/lib/whatsapp-switch-rules";

/**
 * The four WhatsApp gates (src/lib/whatsapp-switch-rules.ts). Pure; the outbox's use of them is
 * covered against real Postgres in whatsapp-outbox.test.ts.
 */
const on = { deploymentEnabled: true, platformEnabled: true, org: { whatsappEnabled: true, whatsappBlocked: false } };

describe("resolveWhatsAppSwitch", () => {
  it("sends only when every gate is open", () => {
    expect(resolveWhatsAppSwitch(on)).toEqual({ enabled: true, offBy: null });
  });

  it.each<[string, Parameters<typeof resolveWhatsAppSwitch>[0], WhatsAppGate]>([
    ["the deployment is off", { ...on, deploymentEnabled: false }, "DEPLOYMENT"],
    ["the platform is paused", { ...on, platformEnabled: false }, "PLATFORM"],
    ["the operator blocked the org", { ...on, org: { whatsappEnabled: true, whatsappBlocked: true } }, "BLOCKED"],
    ["the owner has not switched it on", { ...on, org: { whatsappEnabled: false, whatsappBlocked: false } }, "ORGANIZER"],
    ["the org no longer exists", { ...on, org: null }, "ORGANIZER"],
  ])("is off when %s", (_label, input, gate) => {
    expect(resolveWhatsAppSwitch(input)).toEqual({ enabled: false, offBy: gate });
  });

  // The first closed gate is the one reported: an organizer told "you have it off" while the
  // platform has it off too would flip a switch that changes nothing.
  it("names the outermost closed gate when several are closed", () => {
    const allOff = { deploymentEnabled: false, platformEnabled: false, org: { whatsappEnabled: false, whatsappBlocked: true } };
    expect(resolveWhatsAppSwitch(allOff).offBy).toBe("DEPLOYMENT");
    expect(resolveWhatsAppSwitch({ ...allOff, deploymentEnabled: true }).offBy).toBe("PLATFORM");
    expect(resolveWhatsAppSwitch({ ...allOff, deploymentEnabled: true, platformEnabled: true }).offBy).toBe("BLOCKED");
  });

  it("an operator block is not undone by the owner switching WhatsApp on", () => {
    expect(resolveWhatsAppSwitch({ ...on, org: { whatsappEnabled: true, whatsappBlocked: true } }).enabled).toBe(false);
  });

  // These strings are stored on rows organizers read, and returned by a refused resend.
  it("never names an environment variable in a reason an organizer can read", () => {
    for (const reason of Object.values(WHATSAPP_OFF_REASON)) {
      expect(reason).not.toMatch(/[A-Z]{2,}_[A-Z_]+/);
    }
  });
});
