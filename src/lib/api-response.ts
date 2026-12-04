/**
 * The single response shape for every route handler under src/app/api.
 * See BLUEPRINT.md §6 — a handler parses, authorizes, delegates to src/lib, and
 * shapes the result into this union. Nothing else.
 */
export type ApiResponse<T> =
  | { success: true; data: T }
  /**
   * `code` is present only where a client must branch on the refusal rather than show it
   * (e.g. `GATEWAY_NOT_CONNECTED`, `CONNECTED_EVENTS_LIVE`). `error` stays the human sentence.
   */
  | { success: false; error: string; code?: string };
