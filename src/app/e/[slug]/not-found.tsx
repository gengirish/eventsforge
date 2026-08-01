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
      <div className="py-16 text-center">
        <p className="text-sm font-medium tracking-widest text-muted-foreground uppercase">
          404
        </p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-balance">
          We could not find that event
        </h1>
        <p className="mx-auto mt-3 max-w-md text-muted-foreground text-pretty">
          The link may be mistyped, or the event may no longer be on sale.
        </p>
        <div className="mt-6 flex justify-center">
          <Button asChild>
            <Link href="/">Browse upcoming events</Link>
          </Button>
        </div>
      </div>
    </PublicShell>
  );
}
