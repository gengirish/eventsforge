"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CheckCircle2, Mail, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import {
  Field,
  FormError,
  SelectInput,
  SubmitButton,
  fieldA11y,
} from "@/components/dashboard/form-parts";
import { FieldInput } from "@/components/public/registration-fields";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { EventDto, InviteDto, TierDto } from "@/app/api/_dto";
import type { FormFieldDef } from "@/lib/registration-forms";

/**
 * Issue a comp ticket from the dashboard — hosts, co-hosts, volunteers, speakers, guests.
 *
 * The card is the front of `POST /api/events/[id]/invites` → `inviteAttendee()`, and it holds no
 * rules of its own. Every refusal it renders comes back from the API as a sentence written for
 * the organizer, and is shown verbatim for the reason `api-client.ts` gives about 409s: "Ravi
 * already holds a ticket for this event" and "Emergency contact is required" are the entire
 * value of the message, and replacing them with "Could not send invite" costs the organizer the
 * one thing they needed.
 *
 * ── Three things it deliberately does ────────────────────────────────────────
 *
 * **It only offers ₹0 tiers.** Comping a paid tier is refused server-side, because it would book
 * ₹0 against that tier and understate its takings for ever. Offering it here and refusing on
 * submit would be a worse version of the same conversation, so the select never contains one and
 * says why when it is empty.
 *
 * **It asks the event's own registration questions.** This path relaxes the *sales* gates — a
 * draft event, a closed deadline — and never the form. A required question with no answer comes
 * back as `FORM_INVALID`, so the questions are on screen rather than discovered by a rejection.
 *
 * **It reports the email separately from the ticket.** A minted ticket and a sent mail are two
 * outcomes and this can succeed at the first while failing the second — always, locally, where
 * `unusableBaseUrl()` refuses to mail a `localhost` link. Saying "invited" over a mail that
 * never left is how somebody arrives at a door expecting to be on a list nobody told them about.
 */

type Answers = Record<string, unknown>;

/** Rendered by the invite form. Everything else on the event's form is out of scope — see below. */
function invitableFields(fields: FormFieldDef[], ticketTypeId: string) {
  return fields.filter((f) => {
    if (f.archivedAt !== null) return false;
    /*
     * FILE questions are not asked here.
     *
     * `FieldInput` resolves a pending file through `POST /api/checkout/upload`, which is
     * anonymous, per-IP rate limited, and refuses any event that is not PUBLISHED — precisely
     * the event an invite most often targets. Wiring an organizer-authenticated upload is a
     * separate piece of work; until it exists, asking the question here would produce a control
     * that cannot submit.
     */
    if (f.type === "FILE") return false;
    // A ticket-scoped question may be limited to certain tiers. An empty list means every tier.
    if (f.scope === "PER_TICKET" && f.ticketTypeIds.length > 0) {
      return f.ticketTypeIds.includes(ticketTypeId);
    }
    return true;
  });
}

/** A required FILE question blocks the whole rail, so the panel says so instead of failing. */
function blockingFileFields(fields: FormFieldDef[], ticketTypeId: string) {
  return fields.filter(
    (f) =>
      f.archivedAt === null &&
      f.type === "FILE" &&
      f.required &&
      (f.scope !== "PER_TICKET" ||
        f.ticketTypeIds.length === 0 ||
        f.ticketTypeIds.includes(ticketTypeId))
  );
}

export function InvitePanel({
  eventId,
  eventStatus,
  tiers,
  fields,
}: {
  eventId: string;
  /** Only DRAFT and PUBLISHED events can be invited to — see below. */
  eventStatus: EventDto["status"];
  /** Every tier on the event. Filtered to the invitable ones here. */
  tiers: TierDto[];
  /** The event's live registration fields, as `FieldEditor` already loads them. */
  fields: FormFieldDef[];
}) {
  const router = useRouter();

  /*
   * Free and not archived. `inviteOnly` tiers sort first because they are the ones created for
   * this, but an ordinary ₹0 tier is offered too — a free meetup has no separate crew tier and
   * an organizer adding their photographer to it is doing something perfectly sensible.
   */
  const options = useMemo(
    () =>
      tiers
        .filter((t) => t.archivedAt === null && t.pricePaise === 0)
        .sort((a, b) => Number(b.inviteOnly) - Number(a.inviteOnly)),
    [tiers]
  );

  const [ticketTypeId, setTicketTypeId] = useState(options[0]?.id ?? "");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [note, setNote] = useState("");
  const [answers, setAnswers] = useState<Answers>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<{ email: string; result: InviteDto } | null>(null);

  /*
   * Absent, not disabled, for an event that was called off or is over.
   *
   * `takeHold()` admits exactly DRAFT and PUBLISHED — "not published" is four statuses, and
   * relaxing it wholesale would issue admission to an event the organizer themselves cancelled.
   * Rendering a card that can only ever 409 is the "disabled button with an explanation" that
   * `DeliveryPanel` declines to draw for an unpaid order, and for the same reason.
   */
  const invitable = eventStatus === "DRAFT" || eventStatus === "PUBLISHED";

  const asked = useMemo(
    () => (ticketTypeId ? invitableFields(fields, ticketTypeId) : []),
    [fields, ticketTypeId]
  );
  const blocked = useMemo(
    () => (ticketTypeId ? blockingFileFields(fields, ticketTypeId) : []),
    [fields, ticketTypeId]
  );

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;
    setError(null);

    /*
     * Split by scope on the way out, exactly as checkout posts it. The server will not merge
     * them for us and must not: `validateSubmission()` knows which scope each field id belongs
     * to, and a single flat map would make it guess.
     */
    const orderAnswers: Answers = {};
    const ticketAnswers: Answers = {};
    for (const field of asked) {
      const value = answers[field.id];
      if (value === undefined) continue;
      (field.scope === "PER_ORDER" ? orderAnswers : ticketAnswers)[field.id] = value;
    }

    setPending(true);
    const res = await api.post<InviteDto>(`/api/events/${eventId}/invites`, {
      ticketTypeId,
      name: name.trim(),
      email: email.trim(),
      phone: phone.trim() || null,
      note: note.trim() || null,
      answers: { order: orderAnswers, ticket: ticketAnswers },
    });
    setPending(false);

    if (!res.ok) {
      setError(res.error);
      return;
    }

    setLast({ email: email.trim(), result: res.data });
    // Cleared so the next invite starts from an empty form — this card is used in runs of five
    // or ten, and a name left in the box is how the same person gets invited twice. The tier and
    // the note survive, because those are the constants across a crew list.
    setName("");
    setEmail("");
    setPhone("");
    setAnswers({});

    toast.success(
      res.data.delivered
        ? `Ticket issued and emailed to ${res.data.recipients[0] ?? "the invitee"}`
        : "Ticket issued — the email did not send"
    );
    // The tier's held/sold counters and the order list both moved.
    router.refresh();
  }

  if (!invitable) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserPlus aria-hidden="true" className="size-4" />
          Invite someone
        </CardTitle>
        <CardDescription>
          Issues a real ticket without a payment — signed QR, wallet link, and the same door scan
          as any other attendee. For hosts, co-hosts, volunteers, speakers and guests.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {options.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">
            There is no free ticket type on this event yet. Add one above — set the price to ₹0,
            give it its own capacity so invites do not eat into what you are selling, and tick
            <span className="font-medium"> Invitation only</span> so nobody can buy it.
          </p>
        ) : blocked.length > 0 ? (
          <p className="flex items-start gap-2 text-sm text-[var(--critical)]">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <span>
              This ticket type has a required file upload
              {blocked.length === 1 ? ` (${blocked[0].label})` : ""}, which an invite cannot
              answer. Make that question optional to issue invites on this tier.
            </span>
          </p>
        ) : (
          <form onSubmit={onSubmit} className="space-y-4" noValidate>
            <Field id="invite-tier" label="Ticket type">
              <SelectInput
                {...fieldA11y("invite-tier")}
                value={ticketTypeId}
                onChange={(e) => {
                  setTicketTypeId(e.target.value);
                  // The applicable questions change with the tier, so answers to the previous
                  // tier's questions must not ride along into a submission they do not belong to.
                  setAnswers({});
                }}
                disabled={pending}
              >
                {options.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.inviteOnly ? " — invitation only" : ""}
                  </option>
                ))}
              </SelectInput>
            </Field>

            <div className="grid gap-4 sm:grid-cols-2">
              <Field id="invite-name" label="Name">
                <Input
                  {...fieldA11y("invite-name")}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={pending}
                  autoComplete="off"
                  required
                />
              </Field>
              <Field id="invite-email" label="Email">
                <Input
                  {...fieldA11y("invite-email")}
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  disabled={pending}
                  autoComplete="off"
                  required
                />
              </Field>
              <Field id="invite-phone" label="Phone (optional)">
                <Input
                  {...fieldA11y("invite-phone")}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  disabled={pending}
                  autoComplete="off"
                  placeholder="+91…"
                />
              </Field>
              <Field
                id="invite-note"
                label="Role or note (optional)"
                hint="Recorded on the order — “Co-host”, “Volunteer, gate 2”."
              >
                <Input
                  {...fieldA11y("invite-note")}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  disabled={pending}
                  autoComplete="off"
                />
              </Field>
            </div>

            {asked.length > 0 ? (
              <fieldset className="space-y-4 rounded-[var(--radius-base)] border border-[var(--line)] p-4">
                <legend className="px-1 text-sm font-medium">Registration questions</legend>
                {/* The same `FieldInput` checkout and the transfer claim page render. The field
                    types are the contract, and `registration-forms.ts` generates the matching Zod
                    schema from the same definitions — a second renderer here is how one surface
                    ends up asking a question another one validates differently. */}
                {asked.map((field) => (
                  <FieldInput
                    key={field.id}
                    field={field}
                    idPrefix="invite"
                    value={answers[field.id]}
                    onChange={(v) => setAnswers((a) => ({ ...a, [field.id]: v }))}
                  />
                ))}
              </fieldset>
            ) : null}

            {error ? <FormError message={error} /> : null}

            <SubmitButton pending={pending}>Issue ticket</SubmitButton>
          </form>
        )}

        {last ? (
          <div className="rounded-[var(--radius-base)] border border-[var(--line)] p-3 text-sm">
            <p className="flex flex-wrap items-center gap-2 font-medium">
              {last.result.delivered ? (
                <CheckCircle2 aria-hidden="true" className="size-4 text-[var(--positive)]" />
              ) : (
                <AlertTriangle aria-hidden="true" className="size-4 text-[var(--warning)]" />
              )}
              Ticket issued to {last.email}
              <Badge variant="outline" className="font-mono">
                {last.result.reference}
              </Badge>
            </p>
            {/*
              Both halves, always. The ticket is valid at `/t/[token]` whether or not the mail
              went, so a failed send is a thing to act on rather than a failed invite — and the
              organizer is the only person who can act on it, by forwarding the link from the
              order page.
            */}
            <p className="mt-1 flex items-start gap-2 text-[var(--ink-muted)]">
              <Mail aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              {last.result.delivered ? (
                <span>Emailed to {last.result.recipients.join(", ")}.</span>
              ) : (
                <span>
                  The email did not send{last.result.deliveryError ? `: ${last.result.deliveryError}` : ""}.
                  The ticket is valid — open the order to re-send it or forward the link.
                </span>
              )}
            </p>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
