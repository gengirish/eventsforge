import type { Metadata } from "next";
import { JetBrains_Mono, Plus_Jakarta_Sans, Source_Sans_3 } from "next/font/google";
import "./globals.css";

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
    <html
      lang="en"
      className={`${jakarta.variable} ${sourceSans.variable} ${jetbrains.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
