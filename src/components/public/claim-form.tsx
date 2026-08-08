"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import type { AnswerIssue, FormFieldDef } from "@/lib/registration-forms";
import { FieldInput, Labelled } from "@/components/public/registration-fields";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ApiResponse } from "@/lib/api-response";
import type { TransferClaimDto, TransferClaimErrorDto } from "@/app/api/transfers/claim/route";

/**
 * Accepting a handed-over ticket.
 *
 * The per-ticket questions are asked *here*, before the ticket moves, and the answers replace
 * the previous holder's rather than being inherited. That is a safety decision, not tidiness:
 * a t-shirt size belonging to somebody who is not coming is merely wrong, but an emergency
 * contact belonging to them is dangerous.
 *
 * On success the browser is sent straight to the new wallet link. The response deliberately
 * carries a *path* rather than the raw token in a field the page might log — the path is the
 * credential, and the sooner it is only in the address bar the better.
 */
export function ClaimForm({
  claimToken,
  fields,
  suggestedName,
}: {
  claimToken: string;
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
  const [busy, setBusy] = useState(false);

  const issueFor = (fieldId: string) => issues.find((i) => i.fieldId === fieldId)?.message ?? null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setIssues([]);

    let res: Response;
    try {
      res = await fetch("/api/transfers/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          claimToken,
          attendeeName: name,
          attendeePhone: phone.trim() || undefined,
          answers,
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

      <Labelled
        id={`${prefix}-phone`}
        label="Phone"
        help="Optional. Used only if the organiser needs to reach you on the day."
      >
        <Input
          id={`${prefix}-phone`}
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          inputMode="tel"
          maxLength={20}
          autoComplete="tel"
        />
      </Labelled>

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
          role="alert"
          className="rounded-[var(--radius-base)] border border-[var(--critical)] bg-[color-mix(in_oklch,var(--critical),transparent_92%)] px-4 py-3 text-sm"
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
