"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import type { AnswerIssue, FormFieldDef } from "@/lib/registration-forms";
import { FieldInput, Labelled } from "@/components/public/registration-fields";
import { hasPendingFiles, resolvePendingFiles } from "@/components/public/registration-file-upload";
import { Button } from "@/components/ui/button";
import { useErrorFocus } from "@/components/use-error-focus";
import { Input } from "@/components/ui/input";
import type { ApiResponse } from "@/lib/api-response";
import { firstIssueMessage, optionalPhoneSchema } from "@/lib/validations";
import type { TransferClaimDto, TransferClaimErrorDto } from "@/app/api/transfers/claim/route";


/**
 * Accepting a handed-over ticket.
 *
 * The per-ticket questions are asked *here*, before the ticket moves, and the answers replace
 * the previous holder's rather than being inherited. That is a safety decision, not tidiness:
 * a t-shirt size belonging to somebody who is not coming is merely wrong, but an emergency
 * contact belonging to them is dangerous. That is also why a FILE answer must be uploaded fresh
 * here rather than carried over from whoever held the ticket before — an uploaded ID or medical
 * form belonging to the previous holder is squarely the "dangerous" case the re-answer rule
 * exists for, not merely the "wrong" one.
 *
 * On success the browser is sent straight to the new wallet link. The response deliberately
 * carries a *path* rather than the raw token in a field the page might log — the path is the
 * credential, and the sooner it is only in the address bar the better.
 */
export function ClaimForm({
  claimToken,
  eventId,
  fields,
  suggestedName,
}: {
  claimToken: string;
  /** Scopes a FILE-field upload to `POST /api/checkout/upload`, which validates the field
   *  against this exact event (see `prepareRegistrationUpload()`). */
  eventId: string;
  fields: FormFieldDef[];
  /** From `TicketTransfer.toName` when the sender supplied one — saves retyping. */
  suggestedName: string | null;
}) {
  const router = useRouter();
  const prefix = useId();
  const [name, setName] = useState(suggestedName ?? "");
  const [phone, setPhone] = useState("");
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [issues, setIssues] = useState<AnswerIssue[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** Announced *and* focused — see `useErrorFocus`. Matters most on the transfer claim page — the recipient is a stranger to this product and this is the only
   * screen they will ever see of it. */
  const errorRef = useRef<HTMLParagraphElement>(null);
  useErrorFocus(errorRef, error);
  /** The phone box's own message, from `optionalPhoneSchema` — the same schema
   *  `transferClaimSchema` uses server-side, so the two cannot disagree. */
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /**
   * `null` means "not given" — this field is optional and blank must stay blank rather than
   * normalising into `"+91"`. Anything else comes back as E.164.
   */
  function readPhone(raw: string):
    | { ok: true; phone: string | null }
    | { ok: false; message: string } {
    const parsed = optionalPhoneSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, message: firstIssueMessage(parsed.error) };
    return { ok: true, phone: parsed.data ? parsed.data : null };
  }

  const issueFor = (fieldId: string) => issues.find((i) => i.fieldId === fieldId)?.message ?? null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;

    // Judged before `setBusy(true)`: a number this form would not send is not worth a spinner.
    const read = readPhone(phone);
    if (!read.ok) {
      setPhoneError(read.message);
      return;
    }
    setPhoneError(null);
    const normalized = read.phone;
    // Show what will be stored, in the box they just typed it into.
    if (normalized && normalized !== phone) setPhone(normalized);

    setBusy(true);
    setError(null);
    setIssues([]);

    // ── Upload any chosen files before the claim request ──────────────────
    //
    // `claimTransfer()` runs `parseAnswers()` synchronously inside its own call — there is no
    // separate hold step here to defer to — so a `{ pending: File }` reaching the route is not a
    // valid answer to Zod's `FILE` shape at all. Resolving it to a real `FileAnswer` first is what
    // turns "picked a file" into something the server can accept, exactly as `checkout-form.tsx`
    // does ahead of `/api/checkout/hold`.
    //
    // A local copy, not `answers` itself — `setAnswers` is async, so the body built below reads
    // from this local while the setter below only keeps an already-uploaded file out of a retry.
    let claimAnswers: Record<string, unknown> = answers;
    if (hasPendingFiles(answers)) {
      const uploaded = await resolvePendingFiles(answers, eventId);
      if (!uploaded.ok) {
        setBusy(false);
        setError(uploaded.message);
        return;
      }
      claimAnswers = uploaded.map;
      // Pin the successful uploads back into state so a later failure in this same submit (e.g.
      // the claim request itself, or a second FILE field) does not force an already-uploaded file
      // to be re-sent — and re-billed against the upload route's 5/min budget — on retry.
      setAnswers(claimAnswers);
    }

    let res: Response;
    try {
      res = await fetch("/api/transfers/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          claimToken,
          attendeeName: name,
          // Already E.164 — normalised above by the schema the route parses.
          attendeePhone: normalized ?? undefined,
          answers: claimAnswers,
        }),
      });
    } catch {
      setBusy(false);
      setError("Could not reach the server. Check your connection and try again.");
      return;
    }

    let parsed: (ApiResponse<TransferClaimDto> | TransferClaimErrorDto) | null = null;
    try {
      parsed = (await res.json()) as ApiResponse<TransferClaimDto> | TransferClaimErrorDto;
    } catch {
      parsed = null;
    }

    if (parsed && parsed.success) {
      // Deliberately not setBusy(false) — the navigation is the end of this component's life,
      // and re-enabling the button first invites a second submit against a claimed transfer.
      router.replace(parsed.data.ticketPath);
      return;
    }

    setBusy(false);
    if (parsed && !parsed.success) {
      setError(parsed.error);
      if ("issues" in parsed && parsed.issues) setIssues(parsed.issues);
      // Any terminal reason means this page is now stale — the offer was claimed, withdrawn or
      // has expired. Re-render the server component so it shows why instead of leaving a form
      // that cannot succeed.
      if ("reason" in parsed && parsed.reason !== "FORM_INVALID") router.refresh();
      return;
    }
    setError(`Something went wrong (${res.status})`);
  }

  const nameIssue = issues.find((i) => i.fieldId === "attendeeName")?.message ?? null;

  return (
    <form onSubmit={submit} className="space-y-5" noValidate>
      <Labelled id={`${prefix}-name`} label="Your full name" required>
        <Input
          id={`${prefix}-name`}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          autoComplete="name"
          aria-invalid={nameIssue ? true : undefined}
        />
      </Labelled>
      {nameIssue ? <p className="text-sm text-[var(--critical)]">{nameIssue}</p> : null}

      {/*
        Ten digits is fine — `optionalPhoneSchema` adds the country code and the blur handler
        writes the result back, so the claimant sees the number that will actually be stored.
        `type="tel"` for semantics and autofill, `inputMode="numeric"` for the keyboard a ten-digit
        number wants — the same trade-off `checkout-form.tsx` documents at length (an iOS numeric
        pad has no `+`, so an international claimant reaches for the letter keyboard; `00` dialling
        is accepted too). Kept identical to checkout on purpose: this form asks the same question.
      */}
      <Labelled
        id={`${prefix}-phone`}
        label="Phone"
        help="Optional. A 10-digit Indian number is fine. Used only if the organiser needs to reach you on the day."
      >
        <Input
          id={`${prefix}-phone`}
          value={phone}
          onChange={(e) => {
            setPhone(e.target.value);
            if (phoneError) setPhoneError(null);
          }}
          onBlur={() => {
            const read = readPhone(phone);
            if (!read.ok) {
              setPhoneError(read.message);
              return;
            }
            setPhoneError(null);
            const next = read.phone;
            if (next) setPhone(next);
          }}
          type="tel"
          inputMode="numeric"
          maxLength={24}
          autoComplete="tel"
          placeholder="9876543210"
          aria-invalid={phoneError ? true : undefined}
        />
      </Labelled>
      {phoneError ? <p className="text-sm text-[var(--critical)]">{phoneError}</p> : null}

      {fields.map((field) => (
        <div key={field.id} className="space-y-1">
          <FieldInput
            field={field}
            idPrefix={prefix}
            value={answers[field.id]}
            onChange={(v) => setAnswers((a) => ({ ...a, [field.id]: v }))}
          />
          {issueFor(field.id) ? (
            <p className="text-sm text-[var(--critical)]">{issueFor(field.id)}</p>
          ) : null}
        </div>
      ))}

      {error ? (
        <p
          ref={errorRef}
          role="alert"
          tabIndex={-1}
          className="rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm focus-visible:outline-none"
        >
          {error}
        </p>
      ) : null}

      <Button type="submit" disabled={busy} aria-busy={busy} className="w-full">
        {busy ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : null}
        {busy ? "Claiming…" : "Claim this ticket"}
      </Button>
    </form>
  );
}
