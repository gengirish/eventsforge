"use client";

import { useSyncExternalStore } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { PRIMARY_CTA } from "@/lib/constants";
import { parseClientUat } from "@/components/public/signed-in-hint";

/**
 * The header's account actions — "Sign in" + the organizer CTA, or "Dashboard" once signed in.
 *
 * A client island so the public pages stay static: the server (and the first client render, via
 * `getServerSnapshot`) always emits the signed-out markup, and the real answer is read from
 * Clerk's `__client_uat` cookie after hydration. No hydration mismatch, no `auth()` call.
 */

const noop = () => () => {};
const read = () => parseClientUat(document.cookie);
const server = () => false;

const linkClass =
  "inline-flex min-h-11 items-center rounded-[var(--radius-tight)] text-sm font-semibold text-[var(--ink-muted)] transition-colors duration-[var(--dur)] hover:text-[var(--ink)] focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none";

export function HeaderAccount({ quietCta }: { quietCta: boolean }) {
  const signedIn = useSyncExternalStore(noop, read, server);

  if (signedIn) {
    return (
      <Button asChild size="sm" className="h-11 px-3 text-[13px] sm:px-4 sm:text-sm">
        <Link href="/dashboard">Dashboard</Link>
      </Button>
    );
  }

  return (
    <>
      <Link href="/sign-in" className={linkClass}>
        Sign in
      </Link>
      <Button
        asChild
        variant={quietCta ? "outline" : "default"}
        size="sm"
        className={`${quietCta ? "hidden sm:inline-flex " : ""}h-11 px-3 text-[13px] sm:px-4 sm:text-sm`}
      >
        {/* The short label below `sm`, so the phone header fits on one line beside the theme
            toggle. Only one span is ever displayed, so the link's accessible name is exactly
            the visible text: display:none text is left out of the name. */}
        <Link href={PRIMARY_CTA.href}>
          <span className="sm:hidden">{PRIMARY_CTA.shortLabel}</span>
          <span className="hidden sm:inline">{PRIMARY_CTA.label}</span>
        </Link>
      </Button>
    </>
  );
}
