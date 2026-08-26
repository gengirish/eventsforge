import Link from "next/link";
import { PublicShell } from "@/components/public/site-chrome";
import { Button } from "@/components/ui/button";
import { HELP_ROOT } from "@/lib/help/registry";

/**
 * The catch-all 404, and the reason it exists: without a `not-found.tsx` at the root, Next
 * serves its own — an unstyled "404 | This page could not be found" that names no product and
 * offers no next step. That is the same failure `src/app/error.tsx` was written to replace,
 * one status code over.
 *
 * `/e/[slug]` and `/t/[token]` keep their own, because their copy has to be careful about what
 * it confirms. Everything else `notFound()` is reachable from lands here, and two of those are
 * routine rather than exceptional:
 *
 *   /transfer/[claimToken]  a claim link that was already used, or the sender's own copy after
 *                           the recipient claimed it — `claimTransfer()` rotates the token
 *   /refund/[token]         a destination link past its 14-day life, or already submitted
 *   /o/[orgSlug]            an organizer page shared after the slug changed
 *
 * So this page is on the path of a link somebody was *sent* and expected to work. It says the
 * one thing that is true for every route above — the link did not resolve — and gives both
 * audiences a way out, because the same page answers an attendee holding a dead WhatsApp link
 * and an organizer who mistyped a URL.
 */
export default function NotFound() {
  return (
    <PublicShell width="max-w-2xl">
      <div className="py-20 text-center">
        <p className="numeric text-[clamp(4rem,18vw,7rem)] leading-none font-bold text-[var(--ink)] opacity-15">
          404
        </p>
        <h1 className="mt-4 text-[clamp(1.75rem,5vw,2.5rem)] leading-[1.05] tracking-[-0.03em] text-balance">
          That link did not lead anywhere
        </h1>
        <p className="mx-auto mt-4 max-w-md text-[var(--ink-muted)] text-pretty">
          It may be mistyped, or it may have already been used — transfer and refund links stop
          working once they have done their job.
        </p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <Button asChild variant="default" size="lg">
            <Link href="/">Browse upcoming events</Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link href={HELP_ROOT}>Help centre</Link>
          </Button>
        </div>
      </div>
    </PublicShell>
  );
}
