"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";

/**
 * Sign-in boundary. The sign-in page reads no database (Clerk renders it), so a failure here is
 * Clerk or the deploy itself; say so in the product's voice and offer a retry. No error.message.
 */
export default function SignInError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-4 px-6 py-16">
      <h1 className="text-xl font-semibold">Sign in is not loading right now</h1>
      <p className="text-sm text-muted-foreground">
        Try again in a moment.
        {error.digest ? ` If it keeps happening, quote reference ${error.digest}.` : ""}
      </p>
      <div className="flex flex-wrap gap-3">
        <Button type="button" onClick={reset}>
          Retry
        </Button>
        <Button asChild variant="outline">
          <Link href="/">Go to the home page</Link>
        </Button>
      </div>
    </main>
  );
}
