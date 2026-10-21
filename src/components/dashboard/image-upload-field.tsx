"use client";

import { useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, fieldA11y } from "@/components/dashboard/form-parts";
import type { HelpArticleId } from "@/lib/help/registry";
import { api } from "@/components/api-client";
import type { UploadedImageDto } from "@/app/api/_dto";
import {
  MAX_IMAGE_UPLOAD_BYTES,
  UPLOADABLE_IMAGE_MIME,
  UPLOAD_ACCEPT_ATTR,
} from "@/lib/constants";

/**
 * A URL field that can also be filled by uploading a file. Used for the organizer logo
 * (`org-form.tsx`) and the event banner (`event-form.tsx`), which are the same interaction
 * against two columns.
 *
 * **The text input is not decoration and must not be removed.** An organizer already hosting
 * images on their own CDN keeps working exactly as before; the upload is an additional way to
 * fill the same field, and everything downstream — `optionalUrl` in `validations.ts`, the plain
 * `<img>` renderers, `nullable()` turning "" into NULL — is untouched by it.
 *
 * Two things here are bugs waiting to happen if edited carelessly:
 *
 * 1. **Every button is `type="button"`.** Both parents render this inside a `<form onSubmit>`,
 *    where a bare `<button>` defaults to `submit` — so "Remove" would save the whole form.
 * 2. **`onUploadingChange` must reach the parent's submit button.** See `org-form.tsx`.
 */

type Props = {
  /** Drives the `Field`/`fieldA11y` id pair, so the label and error stay wired to the input. */
  id: string;
  label: string;
  hint?: string;
  /** Passed straight through to `Field`, so upload help reads like every other field hint. */
  helpTo?: HelpArticleId;
  /** The current URL. Free text — it may be a blob URL, an organizer's CDN, or nonsense. */
  value: string;
  onChange: (url: string) => void;
  endpoint: "/api/org/logo" | "/api/org/event-banner";
  /** A server-side field error from the parent. Wins over a local upload error. */
  error?: string;
  disabled?: boolean;
  /** Lets the parent block Save while bytes are in flight. */
  onUploadingChange?: (uploading: boolean) => void;
  /**
   * `"none"` suppresses the thumbnail below the controls, for a caller that renders the image
   * itself at a size worth looking at — `event-composer.tsx` shows it as a full 16:7 cover well.
   * Two previews of one value is not a second opinion, it is just noise.
   */
  previewShape: "square" | "wide" | "none";
};

export function ImageUploadField({
  id,
  label,
  hint,
  helpTo,
  value,
  onChange,
  endpoint,
  error,
  disabled,
  onUploadingChange,
  previewShape,
}: Props) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [previewBroken, setPreviewBroken] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileInputId = useId();

  const maxMb = Math.round(MAX_IMAGE_UPLOAD_BYTES / (1024 * 1024));
  const shownError = error ?? uploadError ?? undefined;

  function setBusy(next: boolean) {
    setUploading(next);
    onUploadingChange?.(next);
  }

  async function handleFile(file: File) {
    setUploadError(null);

    // Both re-checked server-side. These exist so an obviously-wrong file fails instantly
    // instead of after a 5 MB round trip; they are a convenience, never the guard.
    if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
      setUploadError(`That image is larger than ${maxMb} MB`);
      return;
    }
    if (!(UPLOADABLE_IMAGE_MIME as readonly string[]).includes(file.type)) {
      setUploadError("Choose a PNG, JPEG or WebP image");
      return;
    }

    setBusy(true);
    setStatus("Uploading…");
    const res = await api.upload<UploadedImageDto>(endpoint, file);
    setBusy(false);

    if (!res.ok) {
      setStatus("");
      setUploadError(res.error);
      return;
    }

    setPreviewBroken(false);
    onChange(res.data.url);
    // `width`/`height` are 0 when the server could not load `sharp` and stored the original
    // bytes — it genuinely does not know the dimensions there, so say nothing rather than "0 × 0".
    setStatus(
      res.data.width > 0 && res.data.height > 0
        ? `Uploaded — ${res.data.width} × ${res.data.height}`
        : "Uploaded"
    );
    // The same file can be picked again after a Remove, and a native file input does not fire
    // `change` when re-selecting an identical path.
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  return (
    <Field id={id} label={label} hint={hint} helpTo={helpTo} error={shownError}>
      <div className="space-y-2">
        <Input
          {...fieldA11y(id, Boolean(hint || helpTo), shownError)}
          type="url"
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setPreviewBroken(false);
            setStatus("");
          }}
          placeholder="https://…"
          disabled={disabled || uploading}
        />

        <div className="flex flex-wrap items-center gap-3">
          {/*
            A plain, visible native file input rather than a hidden one behind a styled button —
            the same trade `form-parts.tsx` makes and documents for `SelectInput`: it is
            keyboard- and screen-reader-correct on every platform with no JS runtime, it works
            before hydration, and it is one `setInputFiles()` call to drive from a test. A
            `display:none` input clicked through a ref is the standard way this control becomes
            unreachable by keyboard.
          */}
          <label htmlFor={fileInputId} className="sr-only">
            {`Upload ${label.toLowerCase()} image file`}
          </label>
          <input
            ref={fileInputRef}
            id={fileInputId}
            type="file"
            accept={UPLOAD_ACCEPT_ATTR}
            disabled={disabled || uploading}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFile(file);
            }}
            className="max-w-full text-sm text-[var(--ink-muted)] file:mr-3 file:rounded-lg file:border file:border-[var(--line-strong)] file:bg-transparent file:px-3 file:py-1.5 file:text-sm file:text-[var(--ink)] hover:file:bg-[var(--surface-raised)] disabled:opacity-50"
          />

          {value ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled || uploading}
              onClick={() => {
                onChange("");
                setStatus("");
                setUploadError(null);
                setPreviewBroken(false);
                if (fileInputRef.current) fileInputRef.current.value = "";
              }}
            >
              Remove
            </Button>
          ) : null}

          {uploading ? (
            <span className="flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
              <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
              Uploading…
            </span>
          ) : null}
        </div>

        {/*
          An upload resolves long after the click that started it, and `Field`'s error paragraph
          has no `role="alert"` — so without a live region a screen-reader user gets no signal
          that anything happened at all.
        */}
        <p role="status" aria-live="polite" className="sr-only">
          {uploading ? "Uploading image" : status}
        </p>
        {status && !uploading ? (
          <p className="text-xs text-[var(--ink-muted)]">{status}</p>
        ) : null}

        {value && !previewBroken && previewShape !== "none" ? (
          /* The value is free text and may point at any organizer-hosted origin. `next/image`
             throws at request time on a hostname missing from next.config.ts →
             images.remotePatterns, which is the same failure `event-card.tsx` and
             `org-mark.tsx` both document refusing. Do not "fix" this to `<Image />`. */
          // eslint-disable-next-line @next/next/no-img-element -- see above
          <img
            src={value}
            alt=""
            onError={() => setPreviewBroken(true)}
            className={
              previewShape === "square"
                ? "size-16 rounded-[var(--radius-base)] border border-[var(--line)] object-cover"
                : // 16:7, the ratio `EventBanner` enforces on `/e/[slug]`. A fixed `h-20` over
                  // `max-w-xs` is 3.2:1 and crops the top and bottom of a 16:7 image that the
                  // public page shows whole.
                  "aspect-[16/7] w-full max-w-xs rounded-[var(--radius-base)] border border-[var(--line)] object-cover"
            }
          />
        ) : null}
      </div>
    </Field>
  );
}
