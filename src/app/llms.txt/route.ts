import { buildLlmsTxt } from "@/lib/llms-txt";
import { siteUrl } from "@/lib/site-url";

/**
 * `/llms.txt` — a markdown index for LLM-based answer engines (llmstxt.org).
 *
 * Built once: it reads no database and no request, only the help registry and the public origin.
 * Public by default — `src/middleware.ts` protects only an explicit list, and this path is not on it.
 */
export const dynamic = "force-static";

export function GET(): Response {
  return new Response(buildLlmsTxt(siteUrl()), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400",
    },
  });
}
