import type { ReactNode } from "react";

import { PublicChrome } from "@/components/public/site-chrome";

/**
 * The help centre's shell.
 *
 * `PublicChrome` rather than `PublicShell` because the sidebar `<nav>` must be a *sibling* of
 * `<main>`, not a child: a documentation sidebar nested inside the main landmark is the wrong
 * outline, and a screen-reader user navigating by landmark would have to enter the content to
 * reach the navigation. Every other public page keeps `PublicShell`.
 *
 * 1200px, matching the public content width in DESIGN.md §5. The article column caps itself at
 * 68ch through `.prose-forge`, so the extra width here is the sidebar's, not the prose's.
 */
export default function HelpLayout({ children }: { children: ReactNode }) {
  return (
    <PublicChrome>
      <main
        id="main"
        className="mx-auto w-full max-w-[1200px] flex-1 px-5 py-10 sm:px-8 sm:py-16"
      >
        {children}
      </main>
    </PublicChrome>
  );
}
