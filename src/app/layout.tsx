import type { Metadata } from "next";
import "./globals.css";

// ClerkProvider is deliberately NOT mounted yet — nothing in phase 0 renders a Clerk
// component, and mounting it would make `npm run build` require a publishable key.
// Phase 1 adds it around the /dashboard segment when the console lands.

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
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
