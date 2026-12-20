import { describe, expect, it } from "vitest";

import { buildLlmsTxt } from "@/lib/llms-txt";
import { HELP_ARTICLES, helpHref } from "@/lib/help/registry";
import { GET } from "@/app/llms.txt/route";

const BASE = "https://www.eventsforge.app";
const out = buildLlmsTxt(BASE);

describe("buildLlmsTxt", () => {
  it("opens with the H1 and a blockquote summary", () => {
    expect(out.startsWith("# EventsForge\n")).toBe(true);
    expect(out.split("\n")[2]).toMatch(/^> .{40,}/);
  });

  it("lists every help article exactly once, absolute, with its description", () => {
    for (const a of HELP_ARTICLES) {
      const line = `- [${a.title}](${BASE}${helpHref(a.id)}): ${a.description}`;
      expect(out.split("\n").filter((l) => l === line), a.id).toHaveLength(1);
    }
  });

  it("every link is absolute and on the given origin", () => {
    const urls = [...out.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(HELP_ARTICLES.length);
    for (const u of urls) expect(u.startsWith(`${BASE}/`), u).toBe(true);
  });

  it("tolerates a trailing slash on the origin", () => {
    expect(buildLlmsTxt(`${BASE}/`)).toBe(out);
  });

  it("never lists a private path", () => {
    for (const p of ["/t/", "/receipt/", "/refund/", "/transfer/", "/scan", "/dashboard", "/admin", "/api/"]) {
      expect(out.includes(`${BASE}${p}`), p).toBe(false);
    }
  });

  it("makes none of the claims the help centre may not make", () => {
    const FORBIDDEN: readonly (readonly [RegExp, string])[] = [
      [/\/api\/admin/, "admin routes"],
      [/\bPDF\b[^.]{0,60}\bticket/i, "PDF tickets"],
      [/\bticket[^.]{0,60}\bPDF\b/i, "PDF tickets"],
      [/\/\[?city\]?/i, "city discovery pages"],
      [/retry-delivery|mark-paid/, "unbuilt endpoints"],
      [/reconcile-orders/, "internal cron names"],
      [/platform fee of \d/i, "fee rate"],
      [/\bfee is (?:currently )?\d+(?:\.\d+)?\s*%/i, "fee rate"],
      [/\b(?:fee|GST)\b[^.\n]{0,40}\d+(?:\.\d+)?\s*%/i, "fee or GST percentage"],
      [/\d+(?:\.\d+)?\s*%[^.\n]{0,40}\b(?:fee|GST)\b/i, "fee or GST percentage"],
      [/we(?:'|&rsquo;)?ll (?:send|message|whatsapp) you on whatsapp/i, "hub WhatsApp"],
    ];
    for (const [re, why] of FORBIDDEN) expect(re.test(out), why).toBe(false);
  });
});

describe("GET /llms.txt", () => {
  it("answers 200 text/plain with the document", async () => {
    const res = GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toMatch(/^# EventsForge\n/);
  });
});
