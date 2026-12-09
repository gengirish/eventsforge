"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useErrorFocus } from "@/components/use-error-focus";
import { Input } from "@/components/ui/input";
import {
  clearSession,
  isExpired,
  loadSession,
  saveSession,
  scannerAuthResponseSchema,
} from "@/components/scan/session";
import { HelpLink } from "@/components/help/help-link";

/**
 * PIN entry for venue staff.
 *
 * Two fields, because that is what the organizer hands a volunteer: the event id and a PIN.
 * Anything else on this screen is something to get wrong while a queue forms.
 *
 * An unexpired session skips straight through — an installed app should open *on the scanner*,
 * not on a login the volunteer already completed this morning.
 *
 * `requestedEventId` is the event a link named (`/scan?event=…`, which is where `/scan/<id>`
 * sends a phone with no session for that event). It pre-fills the field and puts the cursor in
 * the PIN box. It also **outranks a saved session for a different event**: a volunteer who
 * worked Friday's event and taps Saturday's link must land on Saturday's sign-in, not be
 * bounced back into Friday's scanner.
 */
export function ScannerLogin({ requestedEventId = null }: { requestedEventId?: string | null }) {
  const router = useRouter();
  const [eventId, setEventId] = useState(requestedEventId ?? "");
  const pinRef = useRef<HTMLInputElement>(null);
  const [pin, setPin] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Announced *and* focused — see `useErrorFocus`. Matters most on a wrong PIN at a venue door, on a phone, with a queue forming. */
  const errorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(errorRef, error);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let cancelled = false;
    // Async so the state updates land after the effect returns rather than cascading a second
    // render synchronously inside the first.
    void (async () => {
      const session = loadSession();
      const sameEvent = !requestedEventId || session?.eventId === requestedEventId;
      if (session && !isExpired(session) && sameEvent) {
        router.replace(`/scan/${session.eventId}`);
        return;
      }
      if (cancelled) return;
      if (session && isExpired(session)) {
        // Expired: keep the event id so only the PIN has to be retyped — unless a link named a
        // different event, which wins.
        if (!requestedEventId) setEventId(session.eventId);
        clearSession();
      }
      // A live session for another event is left alone: signing in here replaces it, and
      // backing out of this page keeps it.
      setChecking(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [router, requestedEventId]);

  // With the event already filled in, the PIN is the only thing left to type. Focused once the
  // form exists — it is not rendered while the session check above is running.
  useEffect(() => {
    if (!checking && requestedEventId) pinRef.current?.focus();
  }, [checking, requestedEventId]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);

    try {
      const res = await fetch(`/api/scan/${encodeURIComponent(eventId.trim())}/auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pin: pin.trim(), ...(label.trim() ? { label: label.trim() } : {}) }),
      });
      const body = await res.json().catch(() => null);

      if (!res.ok || !body?.success) {
        // Never distinguish "no such event" from "wrong PIN" in the copy — that difference is
        // an oracle for guessing which event ids exist.
        setError(
          res.status === 429
            ? "Too many attempts. Wait a minute and try again."
            : (body?.error ?? "That event and PIN did not match.")
        );
        setBusy(false);
        return;
      }

      const auth = scannerAuthResponseSchema.safeParse(body.data);
      if (!auth.success) {
        setError("The server sent an answer this scanner could not read. Try again.");
        setBusy(false);
        return;
      }
      saveSession({
        eventId: eventId.trim(),
        eventTitle: auth.data.eventTitle,
        token: auth.data.token,
        expiresAt: auth.data.expiresAt,
        label: label.trim() || undefined,
      });
      router.replace(`/scan/${encodeURIComponent(eventId.trim())}`);
    } catch {
      setError("No connection. The scanner needs network once, to sign in.");
      setBusy(false);
    }
  }

  if (checking) {
    return (
      <main className="flex min-h-dvh items-center justify-center">
        <Loader2 aria-hidden="true" className="size-6 animate-spin text-[var(--ink-faint)]" />
      </main>
    );
  }

  return (
    <main className="flex min-h-dvh flex-col justify-center px-5 py-10 [padding-bottom:max(2.5rem,env(safe-area-inset-bottom))]">
      <div className="mx-auto w-full max-w-sm space-y-8">
        <header className="space-y-2 text-center">
          <span className="grad-primary mx-auto flex size-14 items-center justify-center rounded-[var(--radius-lg)]">
            <ScanLine aria-hidden="true" className="size-7 text-white" />
          </span>
          <h1 className="text-[26px] tracking-[-0.02em]">Door scanner</h1>
          <p className="text-sm text-[var(--ink-muted)]">
            Enter the event and PIN your organizer gave you.
          </p>
        </header>

        <form onSubmit={submit} aria-label="Scanner sign in" className="space-y-4">
          <fieldset disabled={busy} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="scan-event" className="block text-sm font-semibold">
                Event ID
              </label>
              <Input
                id="scan-event"
                name="eventId"
                required
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={eventId}
                onChange={(e) => setEventId(e.target.value)}
                className="font-[family-name:var(--font-mono)]"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="scan-pin" className="block text-sm font-semibold">
                Door PIN
              </label>
              <Input
                ref={pinRef}
                id="scan-pin"
                name="pin"
                required
                // `numeric` shows a digit keypad without the autofill and validation baggage
                // `type="number"` drags in — and a leading zero must survive.
                inputMode="numeric"
                autoComplete="one-time-code"
                value={pin}
                onChange={(e) => setPin(e.target.value)}
                className="text-center font-[family-name:var(--font-mono)] text-2xl tracking-[0.3em]"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="scan-label" className="block text-sm font-semibold">
                Your name <span className="font-normal text-[var(--ink-faint)]">(optional)</span>
              </label>
              <Input
                id="scan-label"
                name="label"
                maxLength={40}
                placeholder="Gate 2 — Priya"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
              {/* Recorded against every check-in, which is what makes a duplicate scan
                  answerable with "admitted at 19:04 by Gate 2" rather than a bare refusal. */}
              <p className="text-xs text-[var(--ink-muted)]">
                Shown against the check-ins you record.
              </p>
            </div>
          </fieldset>

          {error ? (
            <p
              ref={errorRef}
              role="alert"
              tabIndex={-1}
              className="rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_88%)] px-4 py-3 text-sm focus-visible:outline-none"
            >
              {error}
            </p>
          ) : null}

          <Button type="submit" size="lg" className="w-full" disabled={busy}>
            {busy ? (
              <>
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                Signing in…
              </>
            ) : (
              "Start scanning"
            )}
          </Button>
        </form>

        <p className="text-center text-xs text-[var(--ink-muted)]">
          Sign in once with signal. After the attendee list downloads, scanning keeps working
          with no connection.{" "}
          <HelpLink to="door/install-the-scanner-and-sign-in" label="Scanner guide" />
        </p>

        {/* The way back. `/scan` is the installed app's start_url, so for someone who opened
            the app, not the site, this is the only link to the rest of EventsForge. It is set
            last and small so it never competes with the form. */}
        <p className="text-center text-xs">
          <Link
            href="/"
            className="rounded-[var(--radius-tight)] text-[var(--ink-muted)] underline-offset-4 hover:text-[var(--ink)] hover:underline focus-visible:ring-3 focus-visible:ring-[var(--violet-glow)] focus-visible:outline-none"
          >
            Events<span className="text-[var(--forge)]">Forge</span> home
          </Link>
        </p>
      </div>
    </main>
  );
}
