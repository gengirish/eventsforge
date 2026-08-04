import type { MetadataRoute } from "next";

/**
 * The web app manifest — served at `/manifest.webmanifest` by Next's metadata route.
 *
 * Two audiences install this app, and they want opposite things:
 *
 *   - **Venue staff** install it to run a door. They need `/scan` on the home screen, a
 *     standalone window with no browser chrome to mis-tap, and it must open straight into the
 *     scanner rather than the marketplace.
 *   - **Attendees** install it, if at all, for one ticket. They are served by the service
 *     worker caching `/t/<token>` far more than by an icon.
 *
 * `start_url` is therefore `/scan`, not `/`. Installing is overwhelmingly a staff action —
 * nobody installs a ticketing marketplace — and an installed app that opens on a landing page
 * when the queue is already forming is the wrong default. Attendees reach their ticket by
 * link, which is unaffected by any of this.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "EventsForge — door scanner",
    short_name: "EventsForge",
    description:
      "Scan tickets at the door. Works offline once an event's attendee list is downloaded.",
    start_url: "/scan",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    // Matches --canvas / --violet-to in globals.css. `background_color` is the splash screen,
    // so a mismatch here is a white flash before a dark app.
    background_color: "#0a0b1e",
    theme_color: "#0a0b1e",
    categories: ["business", "productivity", "utilities"],
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      // `maskable` lets Android crop to its own shape without clipping the mark; without one
      // the launcher pastes the square icon into a white rounded box.
      { src: "/icons/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      {
        name: "Open scanner",
        short_name: "Scan",
        description: "Check attendees in at the door",
        url: "/scan",
      },
    ],
  };
}
