import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Plus_Jakarta_Sans, Source_Sans_3 } from "next/font/google";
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
 */
const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["700", "800"],
  variable: "--font-jakarta",
  display: "swap",
});

const sourceSans = Source_Sans_3({
  subsets: ["latin"],
  weight: ["400", "600", "700"],
  variable: "--font-source-sans",
  display: "swap",
});

const jetbrains = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["500", "700"],
  variable: "--font-jetbrains",
  display: "swap",
});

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
      className={`${jakarta.variable} ${sourceSans.variable} ${jetbrains.variable}`}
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
