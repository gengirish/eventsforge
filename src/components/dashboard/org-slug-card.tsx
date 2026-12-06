"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Field, FormError, fieldA11y } from "@/components/dashboard/form-parts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { OrgSlugDto } from "@/app/api/_dto";
import { orgSlugUpdateSchema } from "@/lib/validations";

/**
 * The org's public address, `/o/<slug>` -- `PUT /api/org/slug`, OWNER only (QA D10).
 *
 * Its own card and its own Save, apart from `OrgForm`: that form sends its whole field set on
 * every save, and an address change has to be a deliberate act, never a side effect of fixing a
 * typo in the About text. The hint states the redirect and the reservation, because both are
 * things an owner will otherwise ask support about.
 */
export function OrgSlugCard({ slug }: { slug: string }) {
  const router = useRouter();
  const [value, setValue] = useState(slug);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | undefined>(undefined);

  const unchanged = value.trim().toLowerCase() === slug;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (pending || unchanged) return;
    setError(null);
    setFieldError(undefined);

    const parsed = orgSlugUpdateSchema.safeParse({ slug: value });
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]?.message ?? "Invalid address");
      return;
    }

    setPending(true);
    const res = await api.put<OrgSlugDto>("/api/org/slug", parsed.data);
    setPending(false);
    if (!res.ok) {
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard/settings");
        return;
      }
      if (res.status === 409) setFieldError(res.error);
      else setError(res.error);
      return;
    }
    setValue(res.data.slug);
    toast.success(`Your page is now /o/${res.data.slug}. /o/${res.data.previousSlug} redirects to it.`);
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Public page address</CardTitle>
        <CardDescription>Your organizer page is at /o/{slug}.</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={onSubmit} noValidate aria-label="Public page address" className="space-y-4">
          <FormError message={error} />
          <Field
            id="org-slug"
            label="Address"
            hint="Lowercase letters, numbers and single hyphens. Links to your old address keep working and redirect here. An address you leave is retired for good: nobody can use it again, including you. Event links (/e/…) do not change."
            error={fieldError}
          >
            <div className="flex items-center gap-1">
              <span className="text-sm text-[var(--ink-muted)]" aria-hidden="true">
                /o/
              </span>
              <Input
                {...fieldA11y("org-slug", true, fieldError)}
                value={value}
                onChange={(e) => setValue(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                maxLength={80}
              />
            </div>
          </Field>
          <Button type="submit" disabled={pending || unchanged} aria-busy={pending}>
            {pending ? (
              <>
                <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                Saving…
              </>
            ) : (
              "Change address"
            )}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
