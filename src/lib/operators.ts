import { AuthError, getClerkIdentityWithEmail, getClerkUserId, requireAdminSecret } from "@/lib/auth";
import { MAX_REASON_LENGTH, type Operator } from "@/lib/operator-log";
import { originAllowed } from "@/lib/upload-origin";

/**
 * The platform operator — the people who may change what an organization is allowed to do or
 * charged (plan, limits, fee) and record payouts (settlements). The /admin console and every
 * `/api/admin/*` route.
 *
 * Two ways in, one principal:
 *
 * - **A Clerk session whose user id is on `OPERATOR_CLERK_USER_IDS`** (comma-separated, read at
 *   request time, so a removal takes effect on the next request). This is the console. Checked
 *   against the verified Clerk user id, never a claim, never an `AdminRole`: `OWNER` is the
 *   *organizer's* top role, and an operator control gated on it lets an organizer raise their own
 *   limits. An empty or unset list refuses everyone — a missing key must never widen access, the
 *   same inversion `requireAdminSecret()` makes.
 * - **`Authorization: Bearer $ADMIN_SECRET`**, the curl path that predates the console. Kept so
 *   existing runbooks still work. A request that sends the header is judged on it alone and never
 *   falls through to the cookie, so a wrong secret is a 401 even from a signed-in operator.
 *
 * The cookie path also checks `Origin` on writes. Clerk's cookie is `SameSite=Lax`, which already
 * stops a cross-site POST carrying it; this is the second lock, for the same reason
 * `originAllowed()` guards the multipart routes — `req.json()` parses a `text/plain` body, so a
 * cross-site form can deliver JSON without a preflight.
 *
 * Under `E2E_BYPASS_CLERK=1` (never in production) the Clerk id comes from the e2e header, so an
 * e2e run can act as an operator only if its fixture id is on the allowlist the run itself set.
 */

export function operatorAllowlist(): ReadonlySet<string> {
  return new Set(
    (process.env.OPERATOR_CLERK_USER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  );
}

export function isOperatorClerkId(clerkUserId: string | null | undefined): boolean {
  return !!clerkUserId && operatorAllowlist().has(clerkUserId);
}

const READ_METHODS = new Set(["GET", "HEAD"]);

/**
 * The first statement of every `/api/admin/*` handler. Throws `AuthError` (401/403), which
 * `withApiErrors()` turns into the response, exactly like `requireRole()`.
 */
export async function requireOperator(req: Request): Promise<Operator> {
  if (req.headers.has("authorization")) {
    requireAdminSecret(req);
    return { kind: "ADMIN_SECRET" };
  }

  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) throw new AuthError("UNAUTHENTICATED", 401, "Sign in to continue");
  if (!isOperatorClerkId(clerkUserId)) {
    throw new AuthError("NOT_OPERATOR", 403, "Operator access required");
  }

  if (READ_METHODS.has(req.method)) return { kind: "CLERK", clerkUserId, label: null };

  if (!originAllowed(req)) throw new AuthError("FORBIDDEN", 403, "Cross-origin request refused");
  // The email is for the log's "who", and costs a Clerk round trip, so only writes pay for it.
  const identity = await getClerkIdentityWithEmail().catch(() => null);
  return { kind: "CLERK", clerkUserId, label: identity?.email ?? null };
}

// ─────────────────────────────────────────────────────────────────────────────
// Reasons
// ─────────────────────────────────────────────────────────────────────────────

export const MIN_REASON_LENGTH = 5;

/**
 * A console change must say why; a curl change may. The console is where a reason costs nothing
 * to type and is the only "why" the log will ever have; the curl path predates the log, and
 * refusing its documented calls would break runbooks for no gain in accountability — the secret
 * is anonymous whatever it writes.
 *
 * Returns the refusal sentence, or null when the reason is acceptable.
 */
export function reasonRefusal(operator: Operator, reason: string | undefined | null): string | null {
  const r = reason?.trim() ?? "";
  if (r.length > MAX_REASON_LENGTH) return `Keep the reason under ${MAX_REASON_LENGTH} characters`;
  if (operator.kind === "CLERK" && r.length < MIN_REASON_LENGTH) {
    return `Say why you are making this change (at least ${MIN_REASON_LENGTH} characters)`;
  }
  return null;
}

export {
  MAX_REASON_LENGTH,
  type Operator,
  type OperatorAudit,
  recordOperatorAction,
  loadOperatorActions,
  type OperatorActionDto,
  type OperatorActionPage,
} from "@/lib/operator-log";
