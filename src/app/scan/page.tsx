import type { Metadata } from "next";
import { ScannerLogin } from "@/components/scan/scanner-login";

/**
 * `/scan` — where a volunteer starts.
 *
 * The manifest's `start_url`, so this is what an installed app opens to. It is deliberately
 * the *only* thing on the screen: someone opening this is standing at a door with a queue
 * forming, and anything else here is in the way.
 *
 * **No Clerk.** Venue staff do not have accounts — they are handed an event id and a PIN by
 * the organizer. `POST /api/scan/[eventId]/auth` exchanges that pair for a short-lived token
 * the browser keeps itself. Requiring a login here would mean provisioning accounts for
 * volunteers who work one evening, which is why the PIN path exists at all.
 *
 * `noindex`: a door tool has no business in a search result.
 */
export const metadata: Metadata = {
  title: "Door scanner",
  robots: { index: false, follow: false },
};

// The PIN exchange must never be prerendered or cached.
export const dynamic = "force-dynamic";

export default function ScanPage() {
  return <ScannerLogin />;
}
