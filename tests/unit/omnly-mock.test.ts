import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sendBulk, sendTemplate } from "@/lib/omnly/client";
import { startOmnlyMock, type OmnlyMock } from "../mocks/omnly-mock";

/**
 * The Omnly mock (`tests/mocks/omnly-mock.ts`) against the REAL client (`src/lib/omnly/client.ts`).
 *
 * This is a contract between two pieces this repo owns: if the client's wire format drifts from
 * what the docs describe (and the mock enforces), or the mock drifts from what the client parses,
 * the end-to-end run stops proving anything — so both directions are pinned here. Nothing leaves
 * the machine: the mock listens on 127.0.0.1 and the client's config points at it.
 */

const KEY = "mock-contract-key-7Hq2";
let mock: OmnlyMock;

const deps = (authMode: "raw" | "base64" = "raw", timeoutMs?: number) => ({
  config: { baseUrl: mock.baseUrl, authKey: KEY, authMode },
  sleep: async () => {},
  random: () => 0,
  ...(timeoutMs ? { timeoutMs } : {}),
});

const message = {
  to: "+919876543210",
  wid: "101",
  type: "text" as const,
  bodyValues: { "1": "Asha", "2": "Necklace Road 10K" },
  buttonParamValue: "tok_abc",
};

beforeAll(async () => {
  mock = await startOmnlyMock({ authKey: KEY });
});
afterEach(() => mock.setReply(undefined));
afterAll(async () => mock.close());

describe("Omnly mock ↔ client contract", () => {
  it("accepts the client's single send and hands back a Log ID the client extracts", async () => {
    const result = await sendTemplate(message, deps());
    expect(result.ok).toBe(true);
    const last = mock.sends.at(-1)!;
    expect(result.ok && result.providerLogId).toBe(last.logId);
    expect(last).toMatchObject({
      wid: "101",
      type: "text",
      countryCode: "91",
      mobile: "9876543210",
      bodyValues: { "1": "Asha", "2": "Necklace Road 10K" },
      buttonParamValue: "tok_abc",
    });
  });

  it("accepts the base64 auth mode as well as raw", async () => {
    expect((await sendTemplate(message, deps("base64"))).ok).toBe(true);
    expect(mock.requests.at(-1)!.authorization).toBe(`Basic ${Buffer.from(KEY).toString("base64")}`);
  });

  it("never puts the authkey in a URL — only in the Authorization header", async () => {
    await sendTemplate(message, deps());
    for (const r of mock.requests.filter((q) => q.url.startsWith("/restapi/requestjson"))) {
      expect(r.method).toBe("POST");
      expect(r.url).not.toContain(KEY);
    }
  });

  it("a wrong key is refused and the client reports it as not retryable", async () => {
    const result = await sendTemplate(message, {
      ...deps(),
      config: { baseUrl: mock.baseUrl, authKey: "some-other-key-000", authMode: "raw" },
    });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.retryable).toBe(false);
    // The client redacts its own key from what it keeps.
    expect(JSON.stringify(result)).not.toContain("some-other-key-000");
  });

  it("HTTP 200 with an error body is a failure, not a send", async () => {
    mock.setReply(() => ({ kind: "error-body", message: "Template not approved" }));
    const result = await sendTemplate(message, deps());
    expect(result).toMatchObject({ ok: false, reason: "PROVIDER_ERROR", retryable: false });
  });

  it("a 500 is retried by the client (three attempts) and then reported retryable", async () => {
    const before = mock.requests.length;
    mock.setReply(() => ({ kind: "http", status: 500 }));
    const result = await sendTemplate(message, deps());
    expect(result).toMatchObject({ ok: false, reason: "SERVER_ERROR", retryable: true });
    expect(mock.requests.length - before).toBe(3);
  });

  it("a 400 is not retried", async () => {
    const before = mock.requests.length;
    mock.setReply(() => ({ kind: "http", status: 400, message: "Recipient is not a valid WhatsApp user" }));
    const result = await sendTemplate(message, deps());
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(mock.requests.length - before).toBe(1);
  });

  it("a provider that never answers times out — once, and not retryable", async () => {
    // The request may already have been accepted and Omnly takes no idempotency key, so the client
    // reports "outcome unknown" rather than risk sending the same WhatsApp twice (client.ts header).
    const before = mock.requests.length;
    mock.setReply(() => ({ kind: "hang" }));
    const result = await sendTemplate(message, deps("raw", 300));
    expect(result).toMatchObject({ ok: false, reason: "TIMEOUT", retryable: false });
    expect(mock.requests.length - before).toBe(1);
  });

  it("bulk: 450 recipients arrive as three calls the mock accepts, each at most 200", async () => {
    const before = mock.requests.length;
    const recipients = Array.from({ length: 450 }, (_, i) => ({
      to: `+9198${String(i).padStart(8, "0")}`,
      bodyValues: { "1": `Guest ${i}` },
    }));
    const result = await sendBulk({ wid: "103", type: "text", recipients }, deps());
    expect(result.ok).toBe(true);
    const calls = mock.requests.slice(before);
    expect(calls.map((c) => (c.body as { data: unknown[] }).data.length)).toEqual([200, 200, 50]);
    expect(calls.every((c) => c.status === 200)).toBe(true);
  });

  it("refuses the GET variant of the send endpoint outright", async () => {
    const res = await fetch(`${mock.baseUrl}/restapi/requestjson.php`);
    expect(res.status).toBe(405);
  });

  it("enforces Meta's template-variable rules, as the client does before sending", async () => {
    const res = await fetch(`${mock.baseUrl}/restapi/requestjson.php`, {
      method: "POST",
      headers: { authorization: `Basic ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ country_code: "91", mobile: "9876543210", wid: "101", type: "text", bodyValues: { "1": "two\nlines" } }),
    });
    expect(res.status).toBe(400);
    // …and the client refuses the same value without a network call.
    const before = mock.requests.length;
    const result = await sendTemplate({ ...message, bodyValues: { "1": "two\nlines" } }, deps());
    expect(result).toMatchObject({ ok: false, reason: "INVALID_INPUT" });
    expect(mock.requests.length).toBe(before);
  });
});

describe("Omnly mock delivery receipts", () => {
  let hook: Server;
  let hookUrl = "";
  const received: { url: string; body: Record<string, string> }[] = [];

  beforeAll(async () => {
    hook = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        received.push({ url: req.url ?? "", body: JSON.parse(raw) });
        res.writeHead(200).end("{}");
      });
    });
    await new Promise<void>((r) => hook.listen(0, "127.0.0.1", r));
    hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/api/webhooks/omnly/status?token=t`;
  });
  afterAll(async () => new Promise<void>((r) => hook.close(() => r())));

  it("posts Delivered then Read for each accepted message, in Omnly's own field spelling", async () => {
    const withReceipts = await startOmnlyMock({
      authKey: KEY,
      receipts: { webhookUrl: hookUrl, delayMs: 5 },
    });
    try {
      const result = await sendTemplate(message, {
        config: { baseUrl: withReceipts.baseUrl, authKey: KEY, authMode: "raw" },
        sleep: async () => {},
      });
      await withReceipts.settled();
      const logId = result.ok ? result.providerLogId : undefined;
      expect(received.map((r) => r.body.Status)).toEqual(["Delivered", "Read"]);
      for (const r of received) {
        expect(Object.keys(r.body).sort()).toEqual(["Log ID", "Mobile", "Status", "Time"]);
        expect(r.body["Log ID"]).toBe(logId);
        expect(r.body.Mobile).toBe("919876543210");
        expect(r.url).toContain("token=t");
      }
    } finally {
      await withReceipts.close();
    }
  });

  it("serves the balance endpoint for scripts/omnly-balance.ts, and only with the right key", async () => {
    const m = await startOmnlyMock({ authKey: KEY, balance: 42 });
    try {
      expect(await (await fetch(`${m.baseUrl}/restapi/getbalance.php?authkey=${KEY}`)).json()).toEqual({
        status: "success",
        balance: "42",
      });
      expect((await fetch(`${m.baseUrl}/restapi/getbalance.php?authkey=wrong`)).status).toBe(401);
    } finally {
      await m.close();
    }
  });
});
