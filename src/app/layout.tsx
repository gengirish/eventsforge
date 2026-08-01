import type { Metadata } from "next";
import { Geist } from "next/font/google";
import "./globals.css";

// ClerkProvider is still deliberately NOT mounted here. Phase 1 mounts it around the
// /dashboard, /sign-in and /sign-up segments instead, so `npm run build` keeps working on a
// clean clone with no Clerk publishable key — see src/app/dashboard/layout.tsx.
//
// The only phase-1 change to this file is font wiring, which shadcn's init requires: the
// `--font-geist` custom property is what `--font-sans` in globals.css resolves against.

const geist = Geist({
  subsets: ["latin"],
  variable: "--font-geist",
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
    <html lang="en" className={geist.variable}>
      <body>{children}</body>
    </html>
  );
}
