"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { api } from "@/components/api-client";
import { Field, FormError, SubmitButton, fieldA11y } from "@/components/dashboard/form-parts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { OrgBootstrapDto } from "@/app/api/_dto";
import { firstIssueMessage, orgBootstrapSchema, slugify } from "@/lib/validations";

/**
 * The onboarding form for a signed-in Clerk user with no `Admin` row — the UI half of the
 * API's 403 "No organization is linked to this account".
 *
 * `POST /api/org/bootstrap` creates the Organization and the OWNER Admin in one transaction; a
 * second call by the same user is a 409 by design, so the button disables on submit and the
 * error is shown verbatim rather than retried.
 */

export function BootstrapForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; slug?: string }>({});

  // Shown, not silently applied: the handle becomes the public /o/[orgSlug] URL and is not
  // editable afterwards, so the person gets to see it before committing.
  const proposed = slug.trim() || slugify(name);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (pending) return;

    setError(null);
    setFieldErrors({});

    const candidate = {
      name: name.trim(),
      ...(slug.trim() ? { slug: slug.trim() } : {}),
    };
    // The same schema the route handler parses, so a value this form accepts is a value the
    // API accepts. No parallel client-side rules to drift.
    const parsed = orgBootstrapSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = String(issue?.path?.[0] ?? "");
      const message = firstIssueMessage(parsed.error);
      if (path === "name" || path === "slug") setFieldErrors({ [path]: issue!.message });
      else setError(message);
      return;
    }

    setPending(true);
    const res = await api.post<OrgBootstrapDto>("/api/org/bootstrap", parsed.data);
    if (!res.ok) {
      setPending(false);
      if (res.status === 401) {
        router.push("/sign-in?redirect_url=/dashboard");
        return;
      }
      setError(res.error);
      return;
    }

    toast.success("Organization created");
    // Stay pending through the refresh — the server component re-renders into the real
    // dashboard, and re-enabling the button first would invite a second 409.
    router.refresh();
  }

  return (
    <Card className="mx-auto max-w-lg">
      <CardHeader>
        <CardTitle>Create your organization</CardTitle>
        <CardDescription>
          Events, tickets and payouts all belong to an organization. You will be its owner.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          onSubmit={onSubmit}
          noValidate
          aria-label="Create your organization"
          className="space-y-4"
        >
          <FormError message={error} />

          <Field
            id="org-name"
            label="Organization name"
            required
            error={fieldErrors.name}
            hint="Shown to attendees on every event page."
          >
            <Input
              {...fieldA11y("org-name", true, fieldErrors.name)}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Bengaluru Runners Collective"
              autoComplete="organization"
              disabled={pending}
            />
          </Field>

          <Field
            id="org-slug"
            label="Handle"
            error={fieldErrors.slug}
            hint={
              proposed
                ? `Your public page will be /o/${proposed}. Leave blank to use this.`
                : "Lowercase letters, numbers and single hyphens. Cannot be changed later."
            }
          >
            <Input
              {...fieldA11y("org-slug", true, fieldErrors.slug)}
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder={slugify(name) || "bengaluru-runners"}
              disabled={pending}
            />
          </Field>

          <SubmitButton pending={pending} pendingLabel="Creating…">
            Create organization
          </SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}
