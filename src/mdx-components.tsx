import type { MDXComponents } from "mdx/types";

import { HELP_MDX_COMPONENTS } from "@/components/help/mdx";

/**
 * The `@next/mdx` App Router convention: Next looks for this file at the root of `src/` and
 * uses whatever it returns as the component map for every compiled `.mdx` module.
 *
 * `src/app/help/[section]/[slug]/page.tsx` *also* passes `HELP_MDX_COMPONENTS` explicitly when
 * it renders the body. That is not redundancy for its own sake — it means an article renders
 * correctly whether or not Next consults this file, which has changed between major versions
 * before. Both cost one line.
 */
export function useMDXComponents(components: MDXComponents): MDXComponents {
  return { ...HELP_MDX_COMPONENTS, ...components };
}
