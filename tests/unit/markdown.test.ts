import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/public/markdown";

/**
 * `Markdown` renders text an organizer typed into a form onto `/e/[slug]`, which is the
 * most-visited page in the product. Its safety rests on one fact — `rehype-raw` is not in the
 * plugin list, so embedded HTML is dropped rather than parsed — and that fact is one plugin
 * import away from stopping being true, with no visible symptom on any well-formed description.
 *
 * These tests are the thing standing in the way. They assert behaviour, not configuration: a
 * test that read the plugin array would pass against a component that had been rewritten to use
 * `dangerouslySetInnerHTML` directly.
 *
 * Written as `.ts` rather than `.tsx` with `createElement` by hand, because `vitest.config.ts`
 * includes only `tests/unit/(...).test.ts`. Adding `.tsx` to that glob for one file is a wider
 * change than this file is worth.
 */

function render(source: string): string {
  // `children` as the third argument rather than in the props object — `react/no-children-prop`
  // rejects the latter, and this is the form `createElement` documents anyway.
  return renderToStaticMarkup(createElement(Markdown, null, source));
}

describe("Markdown — what it refuses", () => {
  /*
   * The headline case. If this ever fails, do not "fix the test" — find the plugin that was
   * added and take it out.
   */
  it("does not execute or emit a script tag", () => {
    const html = render("Hello <script>alert(1)</script> world");
    expect(html).not.toContain("<script");
    // Belt and braces: the payload must not survive as live markup under any tag name.
    expect(html.toLowerCase()).not.toContain("alert(1)</script>");
  });

  /*
   * Note what "drops" means precisely: the HTML is not *removed*, it is rendered as escaped
   * text. That is react-markdown's behaviour without `rehype-raw` and it is the safe one — the
   * organizer sees the characters they typed and the browser sees no markup.
   *
   * So the assertion is about escaping, not about absence. Asserting the string "onerror" never
   * appears would fail on correct output, and the natural way to "fix" that failure is to
   * loosen the test until it stops testing anything.
   */
  it("escapes raw HTML instead of parsing it into markup", () => {
    const html = render('<div class="evil"><img src=x onerror="alert(1)"></div>');
    expect(html).not.toContain('<div class="evil"');
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;div");
    // The payload survives only as text: escaped, and never as a live attribute.
    expect(html).not.toMatch(/<[a-z]+[^>]*\sonerror=/i);
  });

  /** Same rule for an event handler written inline. Escaped as text; never an attribute. */
  it("never emits an inline event handler", () => {
    const html = render("[click](https://example.com \"x\") <b onclick='alert(1)'>hi</b>");
    expect(html).not.toMatch(/<[a-z]+[^>]*\son[a-z]+=/i);
    expect(html).toContain("&lt;b");
  });

  /*
   * Regression: react-markdown hands every component override its own mdast `node`, which is
   * not an HTML attribute. Spreading the rest props without discarding it first put a literal
   * `node="[object Object]"` on every organizer link. Caught by this suite on first run.
   */
  it("does not leak react-markdown's internal node prop as an attribute", () => {
    const html = render("[our site](https://example.com)");
    expect(html).not.toContain("node=");
    expect(html).not.toContain("[object Object]");
  });

  /*
   * react-markdown's default `urlTransform` drops unsafe protocols. Asserted here because it is
   * a *default* — a caller that passed its own `urlTransform` would silently disable it, and
   * this is the test that would notice.
   */
  it("strips a javascript: URL from a link", () => {
    const html = render("[tap me](javascript:alert(1))");
    expect(html).not.toContain("javascript:alert");
  });
});

describe("Markdown — what it renders", () => {
  /*
   * The reason the feature exists. A real event description opens with headings and bullet
   * lists; as pre-wrapped text those shipped as literal asterisks and hashes.
   */
  it("renders headings, bold and lists as markup, not as literal punctuation", () => {
    const html = render("## Race Categories\n\n**Half Marathon**\n\n- 21.0975 km\n- 10 km\n");
    expect(html).toContain("<h2");
    expect(html).toContain("Race Categories");
    expect(html).toContain("<strong>Half Marathon</strong>");
    expect(html).toContain("<li>");
    expect(html).not.toContain("## Race");
    expect(html).not.toContain("**Half");
  });

  /** `remark-gfm` — tables carry eligibility and pricing grids in practice. */
  it("renders a GFM table", () => {
    const html = render("| Category | Age |\n| --- | --- |\n| 10 km | 12+ |\n");
    expect(html).toContain("<table>");
    expect(html).toContain("<td>10 km</td>");
  });

  /*
   * Every link here was typed by an organizer and points off-site. `ugc nofollow` says so to a
   * crawler; `noopener noreferrer` is the ordinary target=_blank hygiene.
   */
  it("marks organizer links as untrusted, external and opener-safe", () => {
    const html = render("[our site](https://example.com)");
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    for (const token of ["ugc", "nofollow", "noopener", "noreferrer"]) {
      expect(html).toContain(token);
    }
  });

  /*
   * The shared class pair. DESIGN.md §10 makes this the second prose surface, and reusing
   * `prose-forge` is what keeps an organizer's `##` the same typographic object as a help
   * article's — including the 68ch measure the class carries.
   */
  it("renders inside `prose prose-forge`", () => {
    const html = render("hello");
    expect(html).toContain("prose");
    expect(html).toContain("prose-forge");
  });

  /** An empty description must not throw — the field is nullable and often blank. */
  it("survives an empty string", () => {
    expect(() => render("")).not.toThrow();
  });
});
