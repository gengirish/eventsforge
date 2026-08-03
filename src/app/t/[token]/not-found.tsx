import Link from "next/link";
import { PublicShell } from "@/components/public/site-chrome";
import { Button } from "@/components/ui/button";

/**
 * The 404 for a ticket token that does not resolve.
 *
 * The copy deliberately does not distinguish "never existed" from "was revoked" from
 * "mistyped". A ticket link is a bearer credential, and a page that said "this ticket was
 * cancelled" would confirm to whoever holds a guessed or leaked token that they had found a
 * real one — the same reasoning as the event 404, with higher stakes.
 */
export default function TicketNotFound() {
  return (
    <PublicShell width="max-w-2xl">
      <div className="py-20 text-center">
        <p className="numeric text-[clamp(4rem,18vw,7rem)] leading-none font-bold text-[var(--ink)] opacity-15">
          404
        </p>
        <h1 className="mt-4 text-[clamp(1.75rem,5vw,2.5rem)] leading-[1.05] tracking-[-0.03em] text-balance">
          We could not find that ticket
        </h1>
        <p className="mx-auto mt-4 max-w-md text-[var(--ink-muted)] text-pretty">
          The link may be incomplete — they are long, and email clients sometimes wrap them. Try
          opening it again from the original message, or ask the organizer to resend it.
        </p>
        <div className="mt-8 flex justify-center">
          <Button asChild variant="default" size="lg">
            <Link href="/">Browse upcoming events</Link>
          </Button>
        </div>
      </div>
    </PublicShell>
  );
}
