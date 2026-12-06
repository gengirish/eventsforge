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
  /**
   * `code` is the server's machine-readable refusal (`ApiResponse.code`), present only where a
   * caller must branch on *which* refusal it was. Branch on it, never on `status` alone: a 409
   * means "refused for a reason you can act on", and one route can have several.
   */
  | { ok: false; error: string; status: number; code?: string };

async function send<T>(
  method: string,
  path: string,
  body: BodyInit | undefined,
  headers?: Record<string, string>
): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body });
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
    ...(parsed && !parsed.success && parsed.code ? { code: parsed.code } : {}),
    error:
      parsed && !parsed.success && parsed.error
        ? parsed.error
        : `Something went wrong (${res.status})`,
  };
}

function request<T>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  return send<T>(
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
    body === undefined ? undefined : { "content-type": "application/json" }
  );
}

/**
 * A file upload. Multipart, and therefore the one call here that is not JSON.
 *
 * It still goes through this module rather than calling `fetch` from the component, because the
 * two behaviours documented at the top of this file are exactly the ones an upload needs. A 401
 * is *likelier* here than anywhere else: the user has been sitting on an edit form, possibly for
 * a long time, which is precisely how a Clerk session expires. A component with its own `fetch`
 * would handle that differently from every other mutation in the dashboard.
 *
 * **No `content-type` header.** The browser has to set it itself, because only it knows the
 * multipart boundary it generated. Setting `multipart/form-data` by hand omits that boundary and
 * the server then fails to parse a body that looks perfectly fine on the wire — the classic
 * version of this bug, and the reason `send()` takes its headers as an argument rather than
 * assuming JSON.
 */
function upload<T>(path: string, file: File): Promise<ApiResult<T>> {
  const form = new FormData();
  form.append("file", file);
  return send<T>("POST", path, form);
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  post: <T>(path: string, body: unknown) => request<T>("POST", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  del: <T>(path: string) => request<T>("DELETE", path),
  upload,
};
