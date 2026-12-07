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

/**
 * `?event=` pre-fills the Event ID, so the link an organizer copies from the dashboard
 * (`/scan/<eventId>`, which lands here when this phone has no session for it) leaves the
 * volunteer one thing to type: the PIN. Still editable — it is a convenience, not a binding.
 *
 * Only an id-shaped value is passed on. Anything else is dropped rather than echoed into an
 * input, so a crafted link cannot put arbitrary text in front of door staff.
 */
const EVENT_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

export default async function ScanPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = (await searchParams).event;
  const event = typeof raw === "string" ? raw.trim() : "";
  return <ScannerLogin requestedEventId={EVENT_ID_SHAPE.test(event) ? event : null} />;
}
