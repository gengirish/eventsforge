/**
 * The single response shape for every route handler under src/app/api.
 * See BLUEPRINT.md §6 — a handler parses, authorizes, delegates to src/lib, and
 * shapes the result into this union. Nothing else.
 */
export type ApiResponse<T> =
  | { success: true; data: T }
  | { success: false; error: string };
