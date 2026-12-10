import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { PwaRegister } from "@/components/pwa-register";
import { ThemeProvider } from "@/components/theme-provider";
import { OG_DEFAULT_ALT, OG_DEFAULT_IMAGE } from "@/lib/constants";

// ClerkProvider is still deliberately NOT mounted here. Phase 1 mounts it around the
// /dashboard, /sign-in and /sign-up segments instead, so `npm run build` keeps working on a
// clean clone with no Clerk publishable key — see src/app/dashboard/layout.tsx.

/**
 * The three families intelliforge.tech ships — DESIGN.md §3.
 *
 * Plus Jakarta Sans carries the headings and the wordmark; Source Sans 3 carries everything
 * read rather than scanned, and stays legible at 13–16px in a dense table or a six-field form,
 * which is most of the dashboard.
 *
 * JetBrains Mono is the numeric face for **every** price, seat count, ticket code and order
 * reference. It is genuinely tabular, so figures cannot jitter as they update — and a ticket
 * code set in mono reads as a code rather than as prose.
 *
 * `display: "swap"` on all three: a blocked first paint is a worse failure than a font swap on
 * the mid-range Android most of this traffic arrives on.
 *
 * **Self-hosted, not `next/font/google`** (2026-12-07). The files are Google's own `latin` and
 * `latin-ext` subsets, committed under `./fonts/` (README there). Fetching them at build time
 * made every build and every `next dev` depend on fonts.googleapis.com, and on 2026-12-07 that
 * response changed shape: Turbopack 16.1 failed to resolve the new `fonts.gstatic.com/l/font?kit=`
 * URLs ("next/font/google queries have exactly one entry"), every page 500'd under `next dev`,
 * and both CI e2e jobs went red on a commit that had passed the day before.
 *
 * **Each family is two faces, and the second one is what carries `₹`.** Neither Jakarta's nor
 * Source Sans's `latin` subset has U+20B9; their `latin-ext` subset does. So each family is a
 * `latin` face plus a `latin-ext` face, each restricted by `unicode-range` exactly as Google's
 * stylesheet restricted them — the browser downloads the second only when a page contains one
 * of its characters. globals.css lists them in that order. Two rules hold the order together:
 *
 * - The `latin` face sets `adjustFontFallback: false`. The metric-adjusted Arial fallback is a
 *   `local()` face with no `unicode-range`, and in a plain Chromium page a stack of
 *   latin → fallback → latin-ext draws `₹` in that Arial, not in `latin-ext`. (In this app the
 *   same misordering happened to still render the right glyph on 2026-12-07; nobody worked out
 *   why, so do not rely on it.) The fallback rides on the `latin-ext` face instead, last in the
 *   list, where it still does its job of holding layout steady while the real font loads.
 * - Only `latin` is preloaded — the same as `subsets: ["latin"]` did.
 *
 * Cyrillic, Greek and Vietnamese subsets are not vendored; those scripts render in the system
 * font, as `₹` already does in JetBrains Mono (which has no glyph for it upstream).
 */
// next/font/local options must be written as literals (the compiler reads them before any code
// runs), hence the repeated unicode ranges. They are copied from Google's css2 response.
const jakarta = localFont({
  src: "./fonts/PlusJakartaSans-latin.woff2",
  weight: "700 800",
  variable: "--font-jakarta",
  display: "swap",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" }],
});
const jakartaExt = localFont({
  src: "./fonts/PlusJakartaSans-latin-ext.woff2",
  weight: "700 800",
  variable: "--font-jakarta-ext",
  display: "swap",
  preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF" }],
});

const sourceSans = localFont({
  src: "./fonts/SourceSans3-latin.woff2",
  weight: "400 700",
  variable: "--font-source-sans",
  display: "swap",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" }],
});
const sourceSansExt = localFont({
  src: "./fonts/SourceSans3-latin-ext.woff2",
  weight: "400 700",
  variable: "--font-source-sans-ext",
  display: "swap",
  preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF" }],
});

const jetbrains = localFont({
  src: "./fonts/JetBrainsMono-latin.woff2",
  weight: "500 700",
  variable: "--font-jetbrains",
  display: "swap",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD" }],
});
const jetbrainsExt = localFont({
  src: "./fonts/JetBrainsMono-latin-ext.woff2",
  weight: "500 700",
  variable: "--font-jetbrains-ext",
  display: "swap",
  preload: false,
  declarations: [{ prop: "unicode-range", value: "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF" }],
});

const FONT_VARIABLES = [jakarta, jakartaExt, sourceSans, sourceSansExt, jetbrains, jetbrainsExt]
  .map((font) => font.variable)
  .join(" ");

/**
 * `themeColor` and `viewportFit` belong in the viewport export, not metadata — Next warns and
 * ignores them otherwise. `viewport-fit=cover` plus the safe-area insets in globals.css is what
 * stops the scanner's controls sitting under a notch or a home indicator.
 */
export const viewport: Viewport = {
  // The dark canvas: right for first paint under the default theme. `ThemeColorSync` in
  // theme-provider.tsx corrects it after hydration for a visitor on Light.
  themeColor: "#0a0b1e",
  // Both supported; the active one is the `color-scheme` next-themes sets on <html>.
  colorScheme: "dark light",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export const metadata: Metadata = {
  metadataBase: new URL(
    process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000"
  ),
  title: {
    default: "EventsForge — sell tickets, collect registrations, scan at the door",
    template: "%s · EventsForge",
  },
  description:
    "Publish an event, sell tickets, collect custom registration details, and check attendees in at the door.",
  applicationName: "EventsForge",
  appleWebApp: {
    capable: true,
    title: "EventsForge",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      // 48 first, so a browser tab renders the small artwork rather than downscaling the 192
      // and turning the monogram to mush.
      { url: "/icons/favicon-48.png", sizes: "48x48", type: "image/png" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  /**
   * The site-level card. Routes that build their own `openGraph` must set an image themselves —
   * Next replaces this object wholesale rather than merging into it, so this default covers
   * `/`, `/dashboard/*` and anything else that does not override it, and nothing more.
   */
  openGraph: {
    type: "website",
    siteName: "EventsForge",
    locale: "en_IN",
    images: [{ url: OG_DEFAULT_IMAGE, alt: OG_DEFAULT_ALT }],
  },
  twitter: {
    card: "summary_large_image",
    images: [OG_DEFAULT_IMAGE],
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    // suppressHydrationWarning: next-themes sets `data-theme` and `style="color-scheme"` on this
    // element from an inline script before React hydrates. It applies to <html>'s own attributes
    // only, one level deep — mismatches anywhere below are still reported.
    <html
      lang="en"
      className={FONT_VARIABLES}
      suppressHydrationWarning
    >
      <body>
        <ThemeProvider>
          {children}
          <PwaRegister />
        </ThemeProvider>
      </body>
    </html>
  );
}
