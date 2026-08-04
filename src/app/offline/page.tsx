import Link from "next/link";
import { WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * The service worker's navigation fallback. Precached on install, which is the only reason it
 * can be shown at all — a page fetched when the network is down is not a page.
 *
 * Deliberately does not say "check your connection". Whoever is reading this is standing
 * somewhere with no signal and already knows. It says which parts of the app still work,
 * because that is the only useful thing an offline page can tell anyone.
 */
export const metadata = { title: "Offline" };

export default function OfflinePage() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 px-6 py-16 text-center">
      <WifiOff aria-hidden="true" className="size-10 text-[var(--ink-faint)]" />

      <div className="space-y-2">
        <h1 className="text-[clamp(1.5rem,5vw,2rem)] tracking-[-0.02em]">No connection</h1>
        <p className="mx-auto max-w-[46ch] text-[var(--ink-muted)]">
          This page needs the network. Two things still work without it:
        </p>
      </div>

      <ul className="mx-auto max-w-[42ch] space-y-3 text-left text-sm">
        <li className="surface-raised rounded-[var(--radius-base)] p-4">
          <span className="block font-semibold">The door scanner</span>
          <span className="text-[var(--ink-muted)]">
            Once an event&rsquo;s attendee list is downloaded, scanning works fully offline and
            queues each check-in until signal returns.
          </span>
        </li>
        <li className="surface-raised rounded-[var(--radius-base)] p-4">
          <span className="block font-semibold">A ticket you have already opened</span>
          <span className="text-[var(--ink-muted)]">
            Its QR is stored on this device and will still scan.
          </span>
        </li>
      </ul>

      <div className="flex flex-wrap justify-center gap-3">
        <Button asChild>
          <Link href="/scan">Open the scanner</Link>
        </Button>
        <Button asChild variant="outline">
          <Link href="/">Try the home page</Link>
        </Button>
      </div>
    </main>
  );
}
