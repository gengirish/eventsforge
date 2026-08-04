import type { Metadata } from "next";
import { ScannerScreen } from "@/components/scan/scanner-screen";

/**
 * `/scan/[eventId]` — the scanner itself.
 *
 * A thin server shell around a client component, and it stays that way deliberately: this
 * page must render from the service worker cache with **no server involved at all**, because
 * the phone holding it is standing somewhere with no signal. Anything fetched here would be
 * something that fails at the door.
 *
 * Authorization is not enforced here either, and that is not an oversight. The credential is
 * the PIN token in the client's own storage, and every request the scanner makes carries it —
 * `requireScannerAccess()` checks it server-side on the manifest and on every check-in. A
 * server-side guard on this route would only stop the *page* rendering, which is precisely
 * what must keep working offline, while granting nothing extra: the page is a viewfinder, and
 * without a valid token it can neither download a list nor record a check-in.
 */
export const metadata: Metadata = {
  title: "Scanning",
  robots: { index: false, follow: false },
};

export default async function ScanEventPage({
  params,
}: {
  params: Promise<{ eventId: string }>;
}) {
  const { eventId } = await params;
  return <ScannerScreen eventId={eventId} />;
}
