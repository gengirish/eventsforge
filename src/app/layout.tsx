import type { Metadata } from "next";
import { Public_Sans, Space_Grotesk } from "next/font/google";
import "./globals.css";

// ClerkProvider is still deliberately NOT mounted here. Phase 1 mounts it around the
// /dashboard, /sign-in and /sign-up segments instead, so `npm run build` keeps working on a
// clean clone with no Clerk publishable key — see src/app/dashboard/layout.tsx.

/**
 * Two families, one job each — see DESIGN.md §3.
 *
 * Space Grotesk is the display face and the product's actual personality: its single-storey
 * `a`, the flat-topped `t` and the wide `g` are what stop this reading as another Geist/Inter
 * SaaS. It is also the numeric face, because its tabular figures are unusually even and this
 * product asks people to compare prices and seat counts down a column.
 *
 * Public Sans carries everything that is read rather than scanned. Space Grotesk gets noisy
 * at 13–16px in a dense table or a six-field form, which is most of the dashboard.
 *
 * `display: "swap"` on both: a blocked first paint is a worse failure than a font swap on the
 * mid-range Android most of this traffic arrives on.
 */
const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["500", "700"],
  variable: "--font-space-grotesk",
  display: "swap",
});

const publicSans = Public_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-public-sans",
  display: "swap",
});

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
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${spaceGrotesk.variable} ${publicSans.variable}`}>
      <body>{children}</body>
    </html>
  );
}
