"use client";

import { DateEcho } from "@/components/dashboard/date-echo";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { isoToZonedInput, zonedInputToIso } from "@/components/format";
import { START_IN_PAST_MESSAGE, startIsInPast } from "@/lib/validations";
import { Field, FormError, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { EventDto } from "@/app/api/_dto";

/**
 * Duplicate an event — `POST /api/events/[id]/duplicate`.
 *
 * The weekly-trip case: same tickets, questions and promo codes, a new date. The server copies;
 * this asks only for the new start (and optionally a title) and says what is *not* carried over,
 * because "where did my orders go" is the question an organizer would otherwise ask afterwards.
 *
 * The +7 days prefill is derived from the server-provided `startsAt`, never from the clock — a
 * clock read in a client component is a hydration mismatch. It is done on the wall-clock fields
 * of the event's own zone (calendar-day arithmetic via `Date.UTC`, which normalises overflow),
 * so a DST change between the two dates cannot shift the time of day. `endsAt` is deliberately
 * not sent: the server keeps the source's duration.
 */

function plusDays(dateInput: string, days: number): string {
  const [y, m, d] = dateInput.split("-").map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  const mm = String(next.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(next.getUTCDate()).padStart(2, "0");
  return `${next.getUTCFullYear()}-${mm}-${dd}`;
}

export function DuplicateEvent({
  event,
  minDate,
}: {
  event: Pick<EventDto, "id" | "title" | "startsAt" | "timezone">;
  /** Today's `YYYY-MM-DD` in the event's zone, computed on the server. Earlier days are greyed
   *  out; the submit check (clock read in the handler) is the actual rule. */
  minDate?: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dateError, setDateError] = useState<string | undefined>();
  const [titleError, setTitleError] = useState<string | undefined>();

  const [sourceDate, sourceTime] = isoToZonedInput(event.startsAt, event.timezone).split("T");
  const [date, setDate] = useState(() => plusDays(sourceDate, 7));
  const [time, setTime] = useState(sourceTime);
  const [title, setTitle] = useState(event.title);

  /** Start must not be in the past — same rule and message as `POST /api/events`. */
  function checkDate(): string | undefined {
    const startsAt = date && time ? zonedInputToIso(`${date}T${time.slice(0, 5)}`, event.timezone) : null;
    if (!startsAt) return "Enter a start date and time";
    if (startIsInPast(startsAt, new Date())) return START_IN_PAST_MESSAGE;
    return undefined;
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);
    setDateError(undefined);
    setTitleError(undefined);

    // `.slice(0, 5)`: a time input can emit HH:mm:ss, which zonedInputToIso rejects.
    const startsAt = date && time ? zonedInputToIso(`${date}T${time.slice(0, 5)}`, event.timezone) : null;
    const dateProblem = checkDate();
    if (!startsAt || dateProblem) {
      setDateError(dateProblem ?? "Enter a start date and time");
      return;
    }
    const trimmed = title.trim();
    if (trimmed.length < 3 || trimmed.length > 140) {
      setTitleError("A title needs 3 to 140 characters");
      return;
    }

    setPending(true);
    const res = await api.post<EventDto>(`/api/events/${event.id}/duplicate`, {
      startsAt,
      // Unchanged title is sent as null so the server applies its own default.
      title: trimmed === event.title ? null : trimmed,
    });

    if (!res.ok) {
      setPending(false);
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(res.error);
      return;
    }

    // `pending` stays set: this page is about to be left, and re-enabling would allow a second copy.
    toast.success("Event duplicated as a draft");
    router.push(`/dashboard/events/${res.data.id}`);
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (pending ? undefined : setOpen(next))}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          <Copy aria-hidden="true" className="size-4" />
          Duplicate
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>Duplicate “{event.title}”</DialogTitle>
            <DialogDescription>
              Ticket types, questions and promo codes are copied — promo codes start switched
              off. Orders, attendees, the door PIN, the online join link and the attendee group
              link are not. The copy starts as a draft.
            </DialogDescription>
          </DialogHeader>

          <FormError message={error} />

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="dup-date"
              label="New start date"
              required
              hint={`Local time in ${event.timezone}.`}
              error={dateError}
            >
              <Input
                {...fieldA11y("dup-date", true, dateError)}
                type="date"
                value={date}
                onChange={(e) => {
                  setDate(e.target.value);
                  if (dateError) setDateError(undefined);
                }}
                onBlur={() => setDateError(checkDate())}
                min={minDate}
                disabled={pending}
              />
              <DateEcho value={date} />
            </Field>
            <Field id="dup-time" label="Start time" required>
              <Input
                {...fieldA11y("dup-time")}
                type="time"
                value={time}
                onChange={(e) => {
                  setTime(e.target.value);
                  if (dateError) setDateError(undefined);
                }}
                onBlur={() => setDateError(checkDate())}
                disabled={pending}
              />
            </Field>
          </div>

          <Field id="dup-title" label="Title" error={titleError}>
            <Input
              {...fieldA11y("dup-title", false, titleError)}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={pending}
            />
          </Field>

          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingLabel="Duplicating…">
              Duplicate event
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
