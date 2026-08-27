import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";

/**
 * The one renderer for organizer-authored long-form text.
 *
 * `Event.description` has always been documented as markdown in `prisma/schema.prisma` and was
 * rendered as pre-wrapped plain text, because no sanitising renderer existed and interpolating
 * organizer HTML into the most-visited page in the product is an XSS hole. This is that
 * renderer. It is deliberately the *only* one — a second definition is how one surface ends up
 * permitting a node type another refuses.
 *
 * ── Why this is safe, and what would make it unsafe ────────────────────────────────────────
 *
 * `react-markdown` builds a React element tree. It never touches `innerHTML`, so there is no
 * `dangerouslySetInnerHTML` anywhere in this path and React escapes every text node on the way
 * out. Raw HTML embedded in the markdown source is **not parsed** — it is dropped — because
 * `rehype-raw` is not in the plugin list.
 *
 * That last sentence is the whole security posture, so: **never add `rehype-raw`.** It exists
 * precisely to re-enable raw HTML passthrough, and adding it would turn every organizer's
 * description field into a script tag on a public page. If an organizer needs something
 * markdown cannot express, the answer is a new field with its own validation, not raw HTML.
 * For the same reason nothing here accepts a `components` override from a caller — a caller
 * that could map `a` or `img` to its own element could reintroduce by hand what the plugin
 * list refuses.
 *
 * `remark-gfm` adds tables, strikethrough, task lists and autolinks. It parses more *markdown*;
 * it does not enable HTML.
 *
 * URLs are filtered by react-markdown's default `urlTransform`, which drops anything outside a
 * safe protocol allowlist — `javascript:` on a link is inert without any work here.
 *
 * ── Why the link handling is not the default ───────────────────────────────────────────────
 *
 * Every link in this text was typed by an organizer and points off-site. `rel="ugc nofollow"`
 * says exactly that to a crawler, and `noopener noreferrer` is the ordinary `target="_blank"`
 * hygiene. Mapping `a` is the only component override here, and it adds attributes rather than
 * changing what element is rendered.
 */

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    /*
     * `prose prose-forge` — the same pair `/help` uses, and DESIGN.md §10's note that help is
     * the only prose surface no longer holds. Reusing the class rather than writing a second
     * one is the point: an organizer's `##` and a help article's `##` are the same typographic
     * object, and two definitions would drift. `prose-forge` carries the 68ch measure, so the
     * cap applies here too.
     */
    <div className={cn("prose prose-forge", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          /*
           * **An allowlist, not a spread.** react-markdown hands every override its own mdast
           * `node` alongside the HTML props, so `{...rest}` puts a literal
           * `node="[object Object]"` on every link an organizer wrote — which is how this was
           * first written, and what `tests/unit/markdown.test.ts` caught on its first run.
           *
           * Naming the two attributes that may through is the fix that keeps being right. A
           * spread forwards whatever a future version of the library decides to pass, on an
           * element built from untrusted input; `href` and `title` are the only things a
           * markdown link can legitimately carry, and `href` has already been through
           * `urlTransform`.
           */
          a: ({ href, title, children: linkChildren }) => (
            <a href={href} title={title} target="_blank" rel="ugc nofollow noopener noreferrer">
              {linkChildren}
            </a>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
