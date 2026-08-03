import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentMailConfig, isAgentMailConfigured, sendEmail } from "@/lib/agentmail";
import { notify } from "@/lib/notifications";

/**
 * The notification layer.
 *
 * `tests/setup-env.ts` strips `AGENTMAIL_API_KEY` before any test file loads, so the provider
 * is unconfigured here by construction and **nothing in this suite can send a real email**.
 * That is not a limitation to work around — the unconfigured path is the one worth pinning,
 * because it is what production looks like during an outage or a botched deploy, and the rule
 * it has to obey is that a failed send never becomes an exception on the payment path.
 *
 * The DB-backed assertions gate on `DATABASE_URL` and skip without one (CLAUDE.md).
 */

const hasDatabase = Boolean(process.env.DATABASE_URL);

describe("AgentMail configuration", () => {
  let original: string | undefined;

  beforeEach(() => {
    original = process.env.AGENTMAIL_API_KEY;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.AGENTMAIL_API_KEY;
    else process.env.AGENTMAIL_API_KEY = original;
  });

  it("is unconfigured when either half is missing", () => {
    delete process.env.AGENTMAIL_API_KEY;
    expect(getAgentMailConfig()).toBeNull();
    expect(isAgentMailConfigured()).toBe(false);
  });

  it("needs both the key and the inbox", () => {
    process.env.AGENTMAIL_API_KEY = "am_test_key";
    const inbox = process.env.AGENTMAIL_INBOX;
    // With an inbox present the pair resolves; without one it must not.
    if (inbox) {
      expect(getAgentMailConfig()).toEqual({ apiKey: "am_test_key", inboxId: inbox });
    }
    const saved = process.env.AGENTMAIL_INBOX;
    delete process.env.AGENTMAIL_INBOX;
    expect(getAgentMailConfig()).toBeNull();
    if (saved !== undefined) process.env.AGENTMAIL_INBOX = saved;
  });

  it("returns a reason instead of throwing when unconfigured", async () => {
    delete process.env.AGENTMAIL_API_KEY;
    // No network call is made, so this is safe and fast. The contract is that delivery gets a
    // value it can write to Order.deliveryError, never an exception to catch.
    await expect(
      sendEmail({ to: "someone@example.com", subject: "s", text: "t" })
    ).resolves.toEqual({
      ok: false,
      reason: "NOT_CONFIGURED",
      error: "AgentMail is not configured",
    });
  });
});

describe.skipIf(!hasDatabase)("notify()", () => {
  // A real org row is needed because NotificationLog.orgId is a FK with ON DELETE CASCADE.
  let orgId: string;
  let prisma: typeof import("@/lib/prisma").prisma;
  const TAG = `notif-${Date.now()}`;

  beforeEach(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    const org = await prisma.organization.create({
      data: { name: `Notify Org ${TAG}`, slug: `${TAG}-${Math.random().toString(36).slice(2, 8)}` },
      select: { id: true },
    });
    orgId = org.id;
  });

  afterEach(async () => {
    await prisma.organization.deleteMany({ where: { slug: { startsWith: TAG } } });
  });

  it("records a FAILED row rather than throwing when the provider is down", async () => {
    const result = await notify(
      { orgId, email: "buyer@example.com", name: "Buyer" },
      "TICKET_ISSUED",
      { subject: "Your ticket", text: "Here it is" }
    );

    expect(result.delivered).toBe(false);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({ channel: "EMAIL", ok: false });

    // The audit row is the point: support has to be able to answer "did we send it".
    const rows = await prisma.notificationLog.findMany({ where: { orgId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      channel: "EMAIL",
      type: "TICKET_ISSUED",
      status: "FAILED",
      toEmail: "buyer@example.com",
      subject: "Your ticket",
    });
    expect(rows[0].sentAt).toBeNull();
    expect(rows[0].error).toBeTruthy();
  });

  it("does not attempt WhatsApp without explicit opt-in", async () => {
    const result = await notify(
      { orgId, email: "buyer@example.com", phone: "+919876543210", whatsappOptIn: false },
      "TICKET_ISSUED",
      { subject: "s", text: "t" }
    );

    // Having a number is not consent. No row, no call — not a FAILED row that would look like
    // a delivery problem in the logs.
    expect(result.outcomes.map((o) => o.channel)).toEqual(["EMAIL"]);
    const whatsapp = await prisma.notificationLog.count({
      where: { orgId, channel: "WHATSAPP" },
    });
    expect(whatsapp).toBe(0);
  });

  it("logs the WhatsApp channel once opted in, and reports it as unwired", async () => {
    const result = await notify(
      { orgId, email: "buyer@example.com", phone: "+919876543210", whatsappOptIn: true },
      "TICKET_ISSUED",
      { subject: "s", text: "t", short: "short form" }
    );

    expect(result.outcomes.map((o) => o.channel).sort()).toEqual(["EMAIL", "WHATSAPP"]);
    const row = await prisma.notificationLog.findFirstOrThrow({
      where: { orgId, channel: "WHATSAPP" },
    });
    // The short form is what a WhatsApp message would carry, so that is what is logged.
    expect(row.body).toBe("short form");
    expect(row.status).toBe("FAILED");
    expect(row.error).toContain("whatsapp-hub");
  });

  it("sends nothing at all to a recipient with no address", async () => {
    const result = await notify({ orgId }, "TICKET_ISSUED", { subject: "s", text: "t" });
    expect(result.outcomes).toHaveLength(0);
    expect(result.delivered).toBe(false);
    expect(await prisma.notificationLog.count({ where: { orgId } })).toBe(0);
  });

  it("ties the log row to the order it belongs to", async () => {
    await notify(
      { orgId, email: "buyer@example.com" },
      "TICKET_ISSUED",
      { subject: "s", text: "t" },
      { orderId: "ord_fixture_123" }
    );
    const row = await prisma.notificationLog.findFirstOrThrow({ where: { orgId } });
    expect(row.orderId).toBe("ord_fixture_123");
  });
});
