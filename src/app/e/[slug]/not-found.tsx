import Link from "next/link";
import { PublicShell } from "@/components/public/site-chrome";
import { Button } from "@/components/ui/button";

/**
 * The 404 a visitor sees for an event slug that is not a published event.
 *
 * The copy deliberately does not distinguish "never existed" from "exists but is a draft" or
 * "was cancelled". Saying "this event is not published yet" would confirm the slug, which is
 * how an unannounced launch leaks.
 */
export default function EventNotFound() {
  return (
    <PublicShell width="max-w-2xl">
      <div className="py-20 text-center">
        <p className="numeric text-[clamp(4rem,18vw,7rem)] leading-none font-bold text-[var(--ink)] opacity-15">
          404
        </p>
        <h1 className="mt-4 text-[clamp(1.75rem,5vw,2.5rem)] leading-[1.05] tracking-[-0.03em] text-balance">
          We could not find that event
        </h1>
        <p className="mx-auto mt-4 max-w-md text-[var(--ink-muted)] text-pretty">
          The link may be mistyped, or the event may no longer be on sale.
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
