import type { FileAnswer } from "@/lib/registration-forms";

/**
 * Resolving a chosen file into a `FileAnswer`, for every surface that asks registration questions.
 *
 * ── Why this module exists at all ─────────────────────────────────────────────
 *
 * `FieldInput` (`registration-fields.tsx`) is deliberately shared between checkout and the
 * transfer claim page — CLAUDE.md's "one definition" list names it, because a SELECT that renders
 * as a dropdown on one surface and a text box on the other is a bug waiting for whichever surface
 * gets less traffic. But `FieldInput` must not *upload*: the upload route is rate-limited around
 * "fires once per submit", so the request has to belong to the submit handler, and each surface
 * has a different one.
 *
 * That split left both submit handlers needing the same two helpers, and they were written twice —
 * independently, byte-for-byte identical. That is exactly the drift the one-definition rule
 * exists to stop, and the dangerous direction here is specific: if one copy later learns something
 * the other does not — a retry, a size pre-check, a different failure message — the surface that
 * missed it fails in a way nobody is testing. The transfer claim page is already the quieter of
 * the two, and it is the one where a silent failure strands a paid seat.
 *
 * Client-only by nature: `File`, `FormData` and `fetch` are browser APIs. It lives beside its
 * consumers rather than in `src/lib/` for that reason — `src/lib/` holds logic callable from a
 * route, a cron or a script without change, and none of this is.
 *
 * ── The wire-format hazard ────────────────────────────────────────────────────
 *
 * A `File` cannot travel in a JSON body. `JSON.stringify(new File(…))` yields `{}` — a `File` has
 * no own enumerable properties — so a pending value that reaches the server arrives as an empty
 * object and fails `FIELD_VALIDATORS.FILE`'s `z.url()` check with a message that points at the
 * field rather than at the real cause. That is not hypothetical: it shipped for exactly as long as
 * it took to notice, on the claim page, the moment `FieldInput` learned to render a file picker.
 *
 * So `PendingFile` is a shape that must **never** reach the network. `resolvePendingFiles()` is
 * the only thing that removes it, and every submit handler must call it before it serialises
 * anything.
 */

/**
 * A file the user has chosen but which has not been uploaded yet. Written only by `FieldInput`,
 * removed only by `resolvePendingFiles()`, and never serialised.
 */
export type PendingFile = { pending: File };

export function isPendingFile(v: unknown): v is PendingFile {
  return (
    typeof v === "object" &&
    v !== null &&
    "pending" in v &&
    (v as { pending: unknown }).pending instanceof File
  );
}

/** Does this answer map contain anything that still needs uploading? */
export function hasPendingFiles(map: Record<string, unknown>): boolean {
  return Object.values(map).some(isPendingFile);
}

export type ResolvePendingFilesResult =
  | { ok: true; map: Record<string, unknown> }
  | { ok: false; message: string };

/**
 * Upload every `PendingFile` in one answer map and return a copy with each replaced by the
 * `FileAnswer` that `POST /api/checkout/upload` hands back. A map with nothing pending resolves
 * immediately without a request — most submits touch zero FILE fields.
 *
 * **Sequential, not `Promise.all`.** The upload route is rate-limited to 5 per IP per minute,
 * sized around "fires once per submit". Firing every attachment at once burns that budget for no
 * reason a real submit needs: a form realistically asks for one or two attachments, and the added
 * latency of doing them one at a time is invisible next to the hold-and-pay round trip that
 * follows it.
 *
 * **Returns a new map rather than mutating.** Callers pin the result back into React state as they
 * go, so a failure on the third attachment does not force a re-upload of the first two — which
 * matters precisely because of the rate limit above.
 *
 * Never throws. A network failure and a refusal both come back as `{ ok: false }` carrying the
 * server's own message where there is one, because the useful sentences ("that file's contents do
 * not match its extension") are written by the route that made the decision.
 */
export async function resolvePendingFiles(
  map: Record<string, unknown>,
  eventId: string
): Promise<ResolvePendingFilesResult> {
  const next = { ...map };

  for (const [fieldId, value] of Object.entries(map)) {
    if (!isPendingFile(value)) continue;

    const body = new FormData();
    body.set("eventId", eventId);
    body.set("fieldId", fieldId);
    body.set("file", value.pending);

    const res = await fetch("/api/checkout/upload", { method: "POST", body }).catch(() => null);
    const parsed = await res?.json().catch(() => null);
    if (!res || !res.ok || !parsed?.success) {
      return { ok: false, message: parsed?.error ?? "Could not upload the file. Try again." };
    }
    next[fieldId] = parsed.data as FileAnswer;
  }

  return { ok: true, map: next };
}
