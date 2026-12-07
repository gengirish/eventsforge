"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { KeyRound, Loader2, ScanLine } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { useRefreshAfterMutation } from "@/components/use-refresh-after-mutation";
import { formatDateTime } from "@/components/format";
import { Field, FormError } from "@/components/dashboard/form-parts";
import { ScannerLink } from "@/components/dashboard/scanner-link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { EventDto } from "@/app/api/_dto";
import type { ScannerPinDto } from "@/app/api/events/[id]/scanner-pin/route";
import { HelpLink } from "@/components/help/help-link";

/**
 * The door PIN. `PUT /api/events/[id]/scanner-pin` — its own endpoint rather than a field on
 * the event form, because migration 0003 replaced the plaintext column with a scrypt hash and
 * a PIN must be hashed before it is ever written.
 *
 * ── Why the PIN is echoed back once, deliberately ─────────────────────────────
 *
 * `scannerPinHash` is one-way. Nothing — not this page, not the API, not a database query —
 * can ever recover the PIN after it is set. An organizer who sets one and does not write it
 * down has to overwrite it, and if they discover that at the venue, the door is shut while
 * they find a laptop.
 *
 * So on success the PIN the organizer just typed is shown back to them, once, in the only
 * place it will ever appear, with the URL the door staff need beside it. It is held in React
 * state and is gone on the next navigation; nothing persists it. Showing it is the *safer*
 * option here — the alternative is a credential that exists only in someone's short-term
 * memory five minutes before a queue forms.
 *
 * The PIN is never rendered from server data, because the server does not have it. Everything
 * this component reads from `EventDto` is `hasScannerPin` / `scannerPinSetAt` — a boolean and
 * a timestamp.
 */

export function ScannerPinCard({ event }: { event: EventDto }) {
  const router = useRouter();
  const { refresh, refreshing } = useRefreshAfterMutation();
  const [pin, setPin] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The value just saved, shown once. Never read back from the server — it cannot be. */
  const [justSet, setJustSet] = useState<string | null>(null);
  /**
   * What the server accepted, applied at once. `event.hasScannerPin` is server props and only
   * changes when the refresh lands — seconds on production — so without this the "No PIN set"
   * warning outlived the "Door PIN set" toast (QA P2-4). Keyed on the props it was made against:
   * once the refreshed `event` differs, the server's answer wins again.
   */
  const [local, setLocal] = useState<{ base: string; hasPin: boolean } | null>(null);
  const propsKey = `${event.hasScannerPin}|${event.scannerPinSetAt ?? ""}`;
  const localApplies = local !== null && local.base === propsKey;
  const hasPin = localApplies ? local.hasPin : event.hasScannerPin;

  async function save(next: string | null) {
    if (pending) return;
    setError(null);
    setPending(true);

    const res = await api.put<ScannerPinDto>(`/api/events/${event.id}/scanner-pin`, {
      pin: next,
    });
    setPending(false);

    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      // Kept on screen rather than only in a toast: "PIN must be 4-8 digits" is an instruction,
      // and a toast that vanishes leaves the organizer guessing what was wrong.
      setError(res.error);
      return;
    }

    setLocal({ base: propsKey, hasPin: next !== null });
    if (next) {
      setJustSet(next);
      toast.success("Door PIN set");
    } else {
      setJustSet(null);
      toast.success("Door PIN cleared");
    }
    setPin("");
    refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="size-4" aria-hidden />
          Door PIN
        </CardTitle>
      </CardHeader>

      <CardContent className="space-y-4">
        <p className="text-sm text-ink-muted">
          Venue staff open the scanner with this PIN — they do not need an account. It is
          specific to this event and stops working the moment you change it.{" "}
          <HelpLink to="organizers/setting-the-door-pin" />
        </p>

        <p className="text-sm" data-testid="pin-state">
          {hasPin ? (
            <span className="text-positive">
              A PIN is set
              {/* Rendered in the event's own timezone, matching every other timestamp on this
                  page — an organizer reading "set 20:37" should see the venue's clock. */}
              {event.scannerPinSetAt && !localApplies
                ? ` — ${formatDateTime(event.scannerPinSetAt, event.timezone)}`
                : ""}
              .
            </span>
          ) : (
            <span className="text-warning">
              No PIN set. Door staff cannot open the scanner for this event yet.
            </span>
          )}
          {refreshing ? <span className="ml-2 text-ink-muted">Updating…</span> : null}
        </p>

        {/*
          The scanner address, shown ALWAYS — not only in the one-shot panel below.
          
          It used to live solely inside `justSet`, which renders once, immediately after a PIN is
          saved, and is gone on the next navigation. So an organizer who set the PIN yesterday had
          no way to find the scanner today: the event id appears nowhere else in the dashboard,
          and `/scan` cannot be browsed to without one. The PIN is unrecoverable by design; the
          *address* never needed to be, and treating them as one secret hid the half that is not.
        */}
        <div className="space-y-2 rounded-[var(--radius-base)] border border-[var(--line)] p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <ScanLine className="size-4" aria-hidden />
            Scanner address
          </p>
          <p className="text-sm text-ink-muted">
            Open this on the door phone, then enter the PIN. Same link every time — it is the
            event id, not a secret, and it admits nobody on its own.
          </p>
          <ScannerLink eventId={event.id} />
        </div>

        {justSet ? (
          // The one place this value will ever be visible. See the module comment.
          <div className="border-2 border-positive bg-surface p-4">
            <p className="text-sm font-semibold">Write this down now</p>
            <p className="mt-1 text-sm text-ink-muted">
              It cannot be shown again — it is stored as a one-way hash. To recover it you would
              have to set a new one.
            </p>
            <p className="mt-3 font-mono text-3xl tracking-[0.3em]">{justSet}</p>
          </div>
        ) : null}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(pin.trim());
          }}
          className="space-y-3"
        >
          <Field
            id="scanner-pin"
            label={hasPin ? "Replace the PIN" : "Set a PIN"}
            hint="4 to 8 digits. Anyone with it can check attendees in at the door."
          >
            <Input
              id="scanner-pin"
              // `inputMode` rather than `type="number"`: a numeric keypad on a phone, without
              // the spinner and scroll-to-change behaviour a number input brings.
              inputMode="numeric"
              autoComplete="off"
              pattern="\d{4,8}"
              maxLength={8}
              placeholder="112233"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              disabled={pending}
            />
          </Field>

          <FormError message={error} />

          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={pending || pin.trim().length < 4}>
              {pending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
              {hasPin ? "Replace PIN" : "Set PIN"}
            </Button>

            {hasPin ? (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => void save(null)}
              >
                Clear PIN
              </Button>
            ) : null}
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
