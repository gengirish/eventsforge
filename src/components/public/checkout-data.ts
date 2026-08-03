import { cache } from "react";
import type { FormFieldDef } from "@/lib/registration-forms";

/**
 * The registration fields a buyer has to fill in at checkout.
 *
 * Same dynamic `prisma` import as the other public loaders — `/e/[slug]` participates in a
 * build that runs with no `DATABASE_URL`.
 *
 * **Live fields only.** `archivedAt` is non-null for a field the organizer has retired, and
 * `RegistrationField` rows are archived rather than deleted precisely so the answers already
 * collected against them keep resolving. A retired field must not be presented to a new buyer,
 * but it must stay readable in an export — which is why the filter lives here, at the point of
 * *collection*, and not in the schema.
 *
 * The shape returned is `FormFieldDef`, the same structure `buildFieldSchema()` consumes and
 * `Order.formSnapshot` stores. The client renders from it and the server validates from it, so
 * the two cannot disagree about what was asked.
 */
async function db() {
  const { prisma } = await import("@/lib/prisma");
  return prisma;
}

export const loadEventFormFields = cache(
  async (eventId: string): Promise<FormFieldDef[]> => {
    if (!eventId) return [];

    try {
      const prisma = await db();
      const rows = await prisma.registrationField.findMany({
        where: { eventId, archivedAt: null },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      });

      return rows.map((row) => ({
        id: row.id,
        label: row.label,
        helpText: row.helpText,
        type: row.type,
        scope: row.scope,
        required: row.required,
        sortOrder: row.sortOrder,
        // Always arrays, so nothing downstream needs a null check to render.
        options: Array.isArray(row.options) ? (row.options as string[]) : [],
        maxLength: row.maxLength,
        ticketTypeIds: row.ticketTypeIds,
        archivedAt: null,
      }));
    } catch {
      // The event page must render without a database (it is prerendered in CI). No fields is
      // the safe degradation: checkout then refuses server-side if any were actually required.
      return [];
    }
  }
);

/**
 * `FILE` needs a Vercel Blob upload before the answer can be submitted, and the token is not
 * configured. Rather than render an input that cannot work, checkout detects this and says so.
 */
export function hasUnsupportedField(fields: FormFieldDef[]): boolean {
  return fields.some((f) => f.type === "FILE");
}
