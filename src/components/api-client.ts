import type { ApiResponse } from "@/lib/api-response";

/**
 * The browser half of the wire contract. Every mutation in the dashboard goes through here
 * rather than a server action, so the route handlers in `src/app/api/**` — and the
 * `requireRole()` guard at the top of each one — stay the only way a write reaches the
 * database.
 *
 * The status code is carried out with the message because two of them are load-bearing:
 *
 *   401 → the session is gone; the page must send the user to /sign-in rather than show a
 *         validation-shaped error under a field.
 *   409 → the API refused for a reason the user can act on ("Capacity cannot go below 35 —
 *         30 sold and 5 currently held", "Add at least one ticket type before publishing").
 *         That sentence is the useful part and is shown verbatim.
 */

export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status: number };

async function request<T>(
  method: string,
  path: string,
  body?: unknown
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // Offline, DNS, or a dropped connection. Never surfaced as a validation error.
    return { ok: false, error: "Could not reach the server. Check your connection.", status: 0 };
  }

  let parsed: ApiResponse<T> | null = null;
  try {
    parsed = (await res.json()) as ApiResponse<T>;
  } catch {
    parsed = null;
  }

  if (parsed && parsed.success) return { ok: true, data: parsed.data };

  return {
    ok: false,
    status: res.status,
    error:
      parsed && !parsed.success && parsed.error
        ? parsed.error
        : `Something went wrong (${res.status})`,
  };
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  del: <T>(path: string) => request<T>("DELETE", path),
};
