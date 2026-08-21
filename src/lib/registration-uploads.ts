import "server-only";
import { prisma } from "@/lib/prisma";
import {
  uploadRegistrationFile,
  type RegistrationUploadResult,
  type UploadFailure,
} from "@/lib/blob";
import type { FileAnswer } from "@/lib/registration-forms";

/**
 * The server half of a registration `FILE` answer: deciding whether an anonymous caller is
 * allowed to spend storage, and then spending it.
 *
 * Lives here rather than in the route because `POST /api/checkout/upload` must stay a
 * parse → authorize → delegate → shape handler with no `prisma` import (CLAUDE.md,
 * "Architecture"), and rather than in `registration-forms.ts` because that module is imported by
 * client components and deliberately has no runtime dependency but Zod.
 *
 * ── Why the gate is what it is ────────────────────────────────────────────────
 *
 * This is the **second DoS-shaped endpoint** after `/api/checkout/hold`: public, unauthenticated,
 * and it spends a billed resource before any money changes hands. The obvious gate — "require a
 * live hold" — is not reachable, and the reason is structural rather than a matter of effort:
 *
 *   `checkout-form.tsx` posts the answers to `/api/checkout/hold` at submit. That route calls
 *   `createPendingOrder()`, which runs `validateSubmission()` *before* `takeHold()`. So the
 *   answers — including this file's URL — are validated before any hold exists.
 *
 * Gating on a hold would mean either splitting answer validation across two requests (breaking
 * the form engine's second invariant: server validation is authoritative and happens in one
 * place) or taking the hold when the form opens rather than when it is submitted, which would
 * reserve seats for anyone who merely clicks into checkout.
 *
 * So the gate is everything else that was available, cheapest first:
 *
 *   1. `Origin`, in the route — multipart gets no CORS preflight and there is no cookie here.
 *   2. A per-IP rate limit, in the route.
 *   3. **The event is real, PUBLISHED, and still sellable** — `endsAt > now`, the same predicate
 *      `takeHold()` refuses on with `EVENT_ENDED`. An event that cannot sell a seat has no
 *      business accepting an attachment.
 *   4. **The field is real, live, and actually a `FILE` field on that event.** This is what stops
 *      the endpoint being generic storage: without it, any `eventId` plus any string would take
 *      bytes.
 *
 * The residue is an orphan blob when somebody uploads and then abandons at the payment step.
 * That is accepted, exactly as PRODUCTION-HARDENING §5 accepts it for branding uploads — bounded
 * by the rate limit and the 5 MB cap. **Do not add a cleanup cron.** `vercel.json` is
 * `{ "crons": [] }` — every schedule was removed on 2026-08-21 after a per-minute one
 * exhausted the database's compute quota, and a blob nobody is paying for is not the reason
 * to start that list again.
 */

export type RegistrationUploadRefusal =
  /** No such event, or it is not PUBLISHED. Deliberately not distinguished — see below. */
  | "EVENT_UNAVAILABLE"
  /** The event has ended, so nothing about it is still being collected. */
  | "EVENT_ENDED"
  /** No such field on that event, it is archived, or it is not a `FILE` field. */
  | "FIELD_UNAVAILABLE";

export type PrepareUploadResult =
  | { ok: true; eventId: string; fieldId: string }
  | { ok: false; reason: RegistrationUploadRefusal };

/**
 * May this caller upload against this field?
 *
 * **A missing event and an unpublished one give the same answer**, and a missing field and a
 * wrong-typed one likewise. This endpoint is anonymous, so distinguishing them would turn it into
 * an oracle: an unauthenticated caller could walk ids and learn which events exist as drafts and
 * what shape their registration forms are. The organizer-facing routes are free to be specific
 * because they are already role-gated and org-scoped; this one is not.
 */
export async function prepareRegistrationUpload(input: {
  eventId: string;
  fieldId: string;
  now?: Date;
}): Promise<PrepareUploadResult> {
  const now = input.now ?? new Date();

  const event = await prisma.event.findFirst({
    where: { id: input.eventId, status: "PUBLISHED" },
    select: { id: true, endsAt: true },
  });
  if (!event) return { ok: false, reason: "EVENT_UNAVAILABLE" };

  // The same bound `takeHold()` uses. An event sells until it *ends*, not until it starts —
  // door sales and walk-ups on a multi-day event are a normal case, and CLAUDE.md records what
  // clamping to `startsAt` cost on the UPI rail.
  if (event.endsAt <= now) return { ok: false, reason: "EVENT_ENDED" };

  const field = await prisma.registrationField.findFirst({
    where: {
      id: input.fieldId,
      eventId: event.id,
      type: "FILE",
      archivedAt: null,
    },
    select: { id: true },
  });
  if (!field) return { ok: false, reason: "FIELD_UNAVAILABLE" };

  return { ok: true, eventId: event.id, fieldId: field.id };
}

/** Every way `storeRegistrationFile()` can say no — storage failures and gate refusals alike. */
export type StoreRegistrationFileFailure = UploadFailure | RegistrationUploadRefusal;

export type StoreRegistrationFileResult =
  | { ok: true; answer: FileAnswer }
  | { ok: false; reason: StoreRegistrationFileFailure };

/**
 * Gate, then store, then shape the result as the `FileAnswer` the form engine validates.
 *
 * Returning the exact `FileAnswer` shape is deliberate: the client drops it straight into its
 * answer map and posts it to `/api/checkout/hold`, where `FIELD_VALIDATORS.FILE` re-validates it
 * from scratch. Nothing here is trusted downstream — the URL, name, size and content type are all
 * re-checked by the same schema that checks a hand-written payload, because this response travels
 * through a browser and comes back.
 */
export async function storeRegistrationFile(input: {
  eventId: string;
  fieldId: string;
  fileName: string;
  bytes: ArrayBuffer;
  now?: Date;
}): Promise<StoreRegistrationFileResult> {
  const gate = await prepareRegistrationUpload({
    eventId: input.eventId,
    fieldId: input.fieldId,
    now: input.now,
  });
  if (!gate.ok) return { ok: false, reason: gate.reason };

  const stored: RegistrationUploadResult = await uploadRegistrationFile({
    eventId: gate.eventId,
    fieldId: gate.fieldId,
    fileName: input.fileName,
    bytes: input.bytes,
  });
  if (!stored.ok) return { ok: false, reason: stored.reason };

  return {
    ok: true,
    answer: {
      url: stored.url,
      // The attendee's own filename, sanitised of path separators by `isAllowedFileName()` when
      // the answer is validated. It is what the organizer sees and what the download is named,
      // so it is preserved rather than replaced by the storage pathname.
      name: input.fileName,
      sizeBytes: stored.sizeBytes,
      contentType: stored.contentType,
    },
  };
}
