"use client";

import { useEffect, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { ThemeProvider as NextThemesProvider, useTheme } from "next-themes";

/**
 * The app-wide colour theme — DESIGN.md §2.1.
 *
 * next-themes writes `data-theme="light" | "dark"` on <html> from a blocking inline script, before
 * first paint, so a visitor who chose Light never sees a dark flash. `globals.css` re-points the
 * tokens under `[data-theme="light"]`; nothing in a component branches on the theme.
 *
 * - **Default is dark.** The brand surface is the first impression, and every visitor who has
 *   never touched the switcher sees exactly what they saw before it existed. "Match device" is
 *   an explicit choice, not the default.
 * - **The door scanner is forced dark.** `/scan` and `/scan/*` are used one-handed in a dark
 *   venue, with their own measured `--scan-*` palette and portalled sheets that a scoping
 *   wrapper could not reach. `forcedTheme` changes the document, so the portals follow too.
 *   The visitor's stored choice is untouched and returns when they leave the scanner.
 *   `/dashboard/scan` is an ordinary dashboard page and is not forced.
 */

/** The localStorage key. Namespaced so another app on a shared preview host cannot collide. */
export const THEME_STORAGE_KEY = "ef-theme";

/** `<meta name="theme-color">` per resolved theme: the canvas, so the browser chrome matches. */
const THEME_COLOR = { dark: "#0a0b1e", light: "#f6f6fb" } as const;

function isScannerPath(pathname: string | null): boolean {
  return pathname === "/scan" || (pathname?.startsWith("/scan/") ?? false);
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <NextThemesProvider
      attribute="data-theme"
      defaultTheme="dark"
      themes={["light", "dark"]}
      enableSystem
      disableTransitionOnChange
      storageKey={THEME_STORAGE_KEY}
      forcedTheme={isScannerPath(pathname) ? "dark" : undefined}
    >
      {children}
      <ThemeColorSync />
    </NextThemesProvider>
  );
}

/**
 * Keeps the browser's address-bar colour in step with the theme. The static `viewport.themeColor`
 * in the root layout is the dark canvas, which is right for first paint under the default; this
 * corrects it after hydration for anyone on Light. An effect with no state, so the compiler lint
 * has nothing to object to.
 */
function ThemeColorSync() {
  const { resolvedTheme, forcedTheme } = useTheme();
  const active = forcedTheme ?? resolvedTheme;

  useEffect(() => {
    if (active !== "light" && active !== "dark") return;
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      meta.setAttribute("content", THEME_COLOR[active]);
    }
  }, [active]);

  return null;
}
