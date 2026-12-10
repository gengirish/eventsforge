import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  HELP_ARTICLES,
  HELP_SECTIONS,
  articlesInSection,
  getHelpArticle,
  helpHref,
  helpNeighbours,
  helpSectionHref,
  helpSitemapEntries,
  type HelpArticleId,
  type HelpSectionId,
} from "@/lib/help/registry";
import { HELP_ARTICLE_TITLES } from "@/lib/help/links";

/**
 * Guards over the help centre that a type checker cannot express.
 *
 * The trick that keeps this a plain unit test: it never *imports* an `.mdx` file. It imports the
 * registry (ordinary TypeScript) and reads the article bodies as **text**. So there is no MDX
 * transform in the Vitest config, no compiler in the test path, and no reason for this file to
 * break when the MDX pipeline changes.
 */

const CONTENT_DIR = path.join(process.cwd(), "src", "content", "help");

function bodyPath(section: string, slug: string) {
  return path.join(CONTENT_DIR, section, `${slug}.mdx`);
}

function readBody(article: { section: string; slug: string }) {
  return readFileSync(bodyPath(article.section, article.slug), "utf8");
}

describe("registry shape", () => {
  it("has a unique id per article, matching section/slug", () => {
    const ids = HELP_ARTICLES.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of HELP_ARTICLES) {
      expect(a.id).toBe(`${a.section}/${a.slug}`);
    }
  });

  it("uses kebab-case slugs", () => {
    for (const a of HELP_ARTICLES) {
      expect(a.slug, a.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }
  });

  it("names a real section on every article", () => {
    const known = new Set(HELP_SECTIONS.map((s) => s.id));
    for (const a of HELP_ARTICLES) {
      expect(known.has(a.section), a.id).toBe(true);
    }
  });

  it("orders each section contiguously from 1", () => {
    for (const section of HELP_SECTIONS) {
      const orders = articlesInSection(section.id).map((a) => a.order);
      expect(orders.length, `${section.id} has no articles`).toBeGreaterThan(0);
      expect(orders).toEqual(Array.from({ length: orders.length }, (_, i) => i + 1));
    }
  });

  it("gives every section a distinct nav label", () => {
    // Duplicated `aria-label`s would make the screen-reader landmark list useless.
    const labels = HELP_SECTIONS.map((s) => s.navLabel);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("the client-safe titles map", () => {
  /**
   * `src/lib/help/links.ts` duplicates the titles so `HelpLink` can render inside client
   * components — the door scanner above all — without pulling 23 descriptions into those
   * bundles. Duplication is only safe because these two assertions exist: a renamed article
   * that forgets `links.ts` fails here rather than shipping a wrong accessible name.
   */
  it("carries exactly one entry per article, with matching text", () => {
    for (const a of HELP_ARTICLES) {
      expect(HELP_ARTICLE_TITLES[a.id], `links.ts is missing ${a.id}`).toBe(a.title);
    }
  });

  it("carries no entry the registry does not have", () => {
    const known = new Set<string>(HELP_ARTICLES.map((a) => a.id));
    for (const id of Object.keys(HELP_ARTICLE_TITLES)) {
      expect(known.has(id), `links.ts has a stale entry: ${id}`).toBe(true);
    }
  });
});

describe("metadata hygiene", () => {
  // These become <title> and <meta name="description">. A 200-character title is a truncated
  // search result nobody notices for six months.
  it("keeps titles short enough to survive a SERP", () => {
    for (const a of HELP_ARTICLES) {
      expect(a.title.length, `${a.id}: "${a.title}"`).toBeLessThanOrEqual(60);
      expect(a.title.length).toBeGreaterThan(0);
    }
  });

  it("keeps descriptions within meta-description range", () => {
    for (const a of HELP_ARTICLES) {
      expect(a.description.length, `${a.id} too short`).toBeGreaterThanOrEqual(40);
      expect(a.description.length, `${a.id} too long`).toBeLessThanOrEqual(160);
    }
  });

  it("dates every article, and never in the future", () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const a of HELP_ARTICLES) {
      expect(a.updatedAt, a.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(a.updatedAt <= today, `${a.id} is dated in the future`).toBe(true);
    }
  });
});

describe("bodies", () => {
  it("has a file for every registry entry", () => {
    for (const a of HELP_ARTICLES) {
      expect(existsSync(bodyPath(a.section, a.slug)), `missing ${a.id}.mdx`).toBe(true);
    }
  });

  it("has a registry entry for every file", () => {
    // The other direction. Catches a renamed slug that left the old file behind — which would
    // otherwise be a dead article nobody notices and a 404 on the link that used to reach it.
    const known = new Set<string>(HELP_ARTICLES.map((a) => a.id));
    for (const section of HELP_SECTIONS) {
      const dir = path.join(CONTENT_DIR, section.id);
      for (const file of readdirSync(dir).filter((f) => f.endsWith(".mdx"))) {
        const id = `${section.id}/${file.replace(/\.mdx$/, "")}`;
        expect(known.has(id), `${file} has no registry entry`).toBe(true);
      }
    }
  });

  it("names its sources at the top", () => {
    // The staleness index: `grep -rl "src/lib/upi.ts" src/content/help/` answers "what did this
    // change invalidate". Worthless if an article forgets to declare them.
    for (const a of HELP_ARTICLES) {
      expect(readBody(a).slice(0, 400), `${a.id} has no sources comment`).toMatch(/Sources:/);
    }
  });

  it("starts headings at h2", () => {
    // The <h1> comes from the registry, so an h1 in a body would produce two.
    for (const a of HELP_ARTICLES) {
      const h1 = readBody(a)
        .split("\n")
        .filter((line) => /^# /.test(line));
      expect(h1, `${a.id} declares its own h1`).toEqual([]);
    }
  });
});

describe("cross-links", () => {
  it("resolves every /help link written in an article", () => {
    const articleIds = new Set<string>(HELP_ARTICLES.map((a) => a.id));
    const sectionIds = new Set<string>(HELP_SECTIONS.map((s) => s.id));

    for (const a of HELP_ARTICLES) {
      const body = readBody(a);
      const targets = [
        ...body.matchAll(/\]\(\/help\/([^)#\s]+)\)/g),
        ...body.matchAll(/href="\/help\/([^"#]+)"/g),
      ].map((m) => m[1].replace(/\/$/, ""));

      for (const target of targets) {
        const ok = articleIds.has(target) || sectionIds.has(target) || target === "";
        expect(ok, `${a.id} links to /help/${target}, which does not exist`).toBe(true);
      }
    }
  });

  it("resolves every HelpLink `to` written in an article", () => {
    const articleIds = new Set<string>(HELP_ARTICLES.map((a) => a.id));
    for (const a of HELP_ARTICLES) {
      for (const m of readBody(a).matchAll(/<HelpLink\s+to="([^"]+)"/g)) {
        expect(articleIds.has(m[1]), `${a.id} references ${m[1]}`).toBe(true);
      }
    }
  });
});

/**
 * The anti-rot test.
 *
 * TypeScript already guarantees that a `HelpLink`'s `to` *resolves* — a renamed article is a
 * compile error at every call site. What it cannot guarantee is that the link is still **there**:
 * someone rewriting `upi-verify-panel.tsx` drops it, nothing fails, and the help centre quietly
 * becomes unreachable from the product. This is the table from the plan, encoded.
 */
const REQUIRED_DEEP_LINKS: Partial<Record<HelpArticleId, readonly string[]>> = {
  "organizers/create-and-publish-an-event": [
    "src/app/dashboard/page.tsx",
    "src/components/dashboard/publish-toggle.tsx",
  ],
  "organizers/ticket-types-and-capacity": ["src/components/dashboard/tier-editor.tsx"],
  "organizers/setting-the-door-pin": ["src/components/dashboard/scanner-pin-card.tsx"],
  "organizers/choosing-how-buyers-pay": [
    "src/components/dashboard/event-form.tsx",
    "src/components/dashboard/org-form.tsx",
  ],
  "organizers/getting-paid-through-razorpay": ["src/components/dashboard/org-form.tsx"],
  "organizers/getting-paid-to-your-upi-id": [
    "src/components/dashboard/org-form.tsx",
    "src/components/dashboard/publish-toggle.tsx",
  ],
  "organizers/verifying-a-upi-payment": ["src/components/dashboard/upi-verify-panel.tsx"],
  "organizers/reading-the-orders-list": ["src/app/dashboard/orders/page.tsx"],
  "organizers/sending-and-resending-tickets": ["src/components/dashboard/delivery-panel.tsx"],
  "organizers/transferring-a-ticket": ["src/components/dashboard/ticket-transfer.tsx"],
  "organizers/refunds": ["src/components/dashboard/refund-panel.tsx"],
  "organizers/branding-and-organization-settings": ["src/components/dashboard/org-form.tsx"],

  "attendees/buying-a-ticket": ["src/app/e/[slug]/page.tsx"],
  "attendees/paying-by-upi-and-what-the-utr-is": [
    "src/components/public/upi-checkout-panel.tsx",
  ],
  "attendees/where-your-ticket-is": ["src/app/t/[token]/page.tsx"],
  "attendees/passing-your-ticket-on": ["src/components/public/transfer-panel.tsx"],
  "attendees/getting-a-refund": ["src/components/public/refund-vpa-form.tsx"],

  "door/install-the-scanner-and-sign-in": ["src/components/scan/scanner-login.tsx"],
  // Both moved into the sync sheet in the 2026-12 scanner redesign: the brief removed the mode
  // bar's "About these two modes" link to keep the door screen to one explanatory line.
  "door/entry-vs-food-mode": ["src/components/scan/scanner-top-bar.tsx"],
  "door/what-each-verdict-means": ["src/components/scan/scanner-top-bar.tsx"],
};

describe("in-product deep links", () => {
  it("keeps every required Learn-more link in place", () => {
    for (const [id, files] of Object.entries(REQUIRED_DEEP_LINKS)) {
      for (const file of files ?? []) {
        const source = readFileSync(path.join(process.cwd(), file), "utf8");
        expect(source, `${file} no longer links to ${id}`).toContain(`"${id}"`);
      }
    }
  });

  it("does not link help from the offline page", () => {
    // public/sw.js precaches exactly ["/scan", "/offline"] — /help is not in it, so a link here
    // is guaranteed dead for the one visitor who is definitely offline. Deliberate omission;
    // restoring it has to argue with this test. Precaching the door articles into the scanner
    // PWA is a separate decision about cache size and invalidation.
    const offline = readFileSync(path.join(process.cwd(), "src/app/offline/page.tsx"), "utf8");
    expect(offline).not.toContain("HelpLink");
    expect(offline).not.toContain("/help");
  });
});

describe("claims we must not make", () => {
  // Each pattern is one entry on CLAUDE.md's "Not built at all" list. A regex is crude, and
  // cheaper than a reviewer remembering all five every time an article is edited.
  const FORBIDDEN: readonly (readonly [RegExp, string])[] = [
    /**
     * **Reason updated 2026-08-28.** This used to read "no `/api/admin/*` route exists", which
     * was true until the settlement ledger shipped `POST /api/admin/settlements` and
     * `.../settle`. The guard stays, because the claim it actually protects against was never
     * "these routes do not exist" — it is that an admin route is a **platform operator's**
     * surface, gated on `ADMIN_SECRET`, which no organizer holds. Naming one in a help article
     * tells a reader to go somewhere they cannot go.
     *
     * The `Sources:` comment is excluded from this scan (see `proseOf` below), so an article may
     * still declare an admin route as a source it documents.
     */
    [/\/api\/admin/, "/api/admin/* is operator-only; organizers cannot call it"],
    /**
     * **Narrowed 2026-08-20, and the narrowing is the point.** This used to ban the word
     * "PDF" anywhere in any article. That was right while the only reason to write it was a
     * ticket, but registration FILE answers now accept a PDF upload — a true, shipped, and
     * rather important thing to tell an organizer, since it is the format a medical form or
     * a consent slip actually arrives in.
     *
     * So these match PDF *near a ticket*, in either order, which is the claim that is still
     * false: there is no PDF ticket, no download-as-PDF, nothing to print. Bounded so the
     * pattern cannot leap a sentence boundary and pair an upload paragraph with a ticket
     * paragraph three lines later.
     *
     * If an article ever needs to say "your ticket is not a PDF", rephrase it — this guard
     * cannot tell an assertion from a denial, and a guard that argues with correct prose is
     * one somebody eventually deletes outright.
     */
    [/\bPDF\b[^.]{0,60}\bticket/i, "PDF ticket rendering is not built"],
    [/\bticket[^.]{0,60}\bPDF\b/i, "PDF ticket rendering is not built"],
    [/\b(?:download|print|save)[^.]{0,30}\bas a PDF\b/i, "there is no PDF export"],
    [/reconcile-orders/, "internal cron names are not organizer-facing vocabulary"],
    /*
     * The fee rate is per-organization and OWNER-editable through `PUT /api/org`, bounded at
     * 2500 bps. It was 0 under the launch promo and is 300 bps since 2026-08-27, and any
     * organizer reading these articles may have set a third value. So a quoted rate is wrong
     * for someone whatever the default currently is — this guard outlives the promo that
     * prompted it, and its reason no longer depends on a date. `/dashboard/billing` renders
     * the org's real numbers; that is where a rate belongs.
     */
    [/platform fee of \d/i, "the fee is per-org and editable — never quote a rate"],
    [/\bfee is (?:currently )?\d+(?:\.\d+)?\s*%/i, "never quote a specific fee rate"],
    [
      /we(?:'|&rsquo;)?ll (?:send|message|whatsapp) you on whatsapp/i,
      "hub WhatsApp sends are unconfigured and answer NOT_CONFIGURED",
    ],
  ];

  /**
   * The `{/* Sources: ... *␘/}` header names the files an article documents, so
   * `grep -rl "src/lib/upi.ts" src/content/help/` answers "what did I just invalidate". It is a
   * comment: MDX never renders it, and no organizer ever sees it.
   *
   * It is stripped before the FORBIDDEN scan because these patterns are about **claims made to a
   * reader**, and a file path in a comment is not a claim. Without this, an article whose sources
   * legitimately include an admin route — `when-you-get-paid` documents the settlement ledger —
   * fails on its own provenance, and the only ways to "fix" it are to lie about the sources or to
   * weaken the guard for real prose. Both are worse than one narrow, stated exclusion.
   */
  function proseOf(article: { section: string; slug: string }): string {
    return readBody(article).replace(/^\s*\{\/\*[\s\S]*?\*\/\}/, "");
  }

  it("never describes something that is not built", () => {
    for (const a of HELP_ARTICLES) {
      const body = proseOf(a);
      for (const [pattern, why] of FORBIDDEN) {
        expect(pattern.test(body), `${a.id}: ${why}`).toBe(false);
      }
    }
  });

  it("strips only the sources comment, not the prose after it", () => {
    // A guard on the guard: if the strip regex ever became greedy it would silently disable
    // every check above, and all of them would still report green.
    const sample = HELP_ARTICLES.find((a) => a.slug === "when-you-get-paid");
    expect(sample).toBeDefined();
    const prose = proseOf(sample!);
    expect(prose).not.toMatch(/Sources:/);
    expect(prose).toMatch(/settlement/i);
  });
});

describe("navigation helpers", () => {
  it("looks an article up by id, and misses cleanly", () => {
    expect(getHelpArticle(HELP_ARTICLES[0].id)?.title).toBe(HELP_ARTICLES[0].title);
    expect(getHelpArticle("organizers/does-not-exist")).toBeUndefined();
  });

  it("never walks prev/next across a section boundary", () => {
    for (const section of HELP_SECTIONS) {
      const items = articlesInSection(section.id);
      const first = items[0];
      const last = items[items.length - 1];
      expect(helpNeighbours(first.id).prev).toBeUndefined();
      expect(helpNeighbours(last.id).next).toBeUndefined();
      for (const a of items) {
        const { prev, next } = helpNeighbours(a.id);
        expect(prev?.section ?? section.id).toBe(section.id);
        expect(next?.section ?? section.id).toBe(section.id);
      }
    }
  });

  it("composes hrefs one way only", () => {
    for (const a of HELP_ARTICLES) {
      expect(helpHref(a.id)).toBe(`/help/${a.section}/${a.slug}`);
    }
    for (const s of HELP_SECTIONS) {
      expect(helpSectionHref(s.id as HelpSectionId)).toBe(`/help/${s.id}`);
    }
  });
});

describe("sitemap", () => {
  it("lists the hub, every section and every article, exactly once", () => {
    const entries = helpSitemapEntries();
    expect(entries).toHaveLength(1 + HELP_SECTIONS.length + HELP_ARTICLES.length);

    const urls = entries.map((e) => e.url);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) {
      expect(url, `${url} is not absolute`).toMatch(/^https?:\/\//);
    }
  });

  it("dates every entry", () => {
    for (const entry of helpSitemapEntries()) {
      expect(entry.lastModified, entry.url).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });
});
