import crypto from "node:crypto";
import { auth, currentUser } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { Prisma, type AdminRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { retiredSlugOwner } from "@/lib/org-slug";
import type { ApiResponse } from "@/lib/api-response";
import { getSigningKeys, type SigningKey } from "@/lib/tickets";

/**
 * The authorization spine. BLUEPRINT.md §3.2 "Amended 2026-08-01":
 *
 *   - `src/middleware.ts` does AUTHENTICATION only — session or no session.
 *   - AUTHORIZATION lives here, called as the first statement of every protected handler:
 *         const session = await requireRole("MANAGER");
 *
 * `grep -rn "requireRole\|requireSession" src/app/api/` enumerates every guarded route, and
 * a handler missing that call is a visible omission rather than an invisible gap in a regex.
 *
 * Fail-closed is the whole point. Phase 0 left `resolveAdminRole()` returning null with the
 * guards falling open; that is gone. No Clerk user → deny. Clerk user with no `Admin` row →
 * deny. There is no branch here where an unknown caller is treated as authorized.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Session
// ─────────────────────────────────────────────────────────────────────────────

export type Session = {
  adminId: string;
  orgId: string;
  role: AdminRole;
  email: string;
  clerkUserId: string;
};

/**
 * Role ordering. OWNER > MANAGER > SCANNER, so `requireRole("MANAGER")` admits OWNER and
 * MANAGER and rejects SCANNER. Ranks are compared, never string-equality — a new role added
 * to the enum without a rank here is a type error, not a silent bypass.
 */
export const ROLE_RANK: Record<AdminRole, number> = {
  OWNER: 3,
  MANAGER: 2,
  SCANNER: 1,
};

export function hasRole(role: AdminRole, minimum: AdminRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

// ─────────────────────────────────────────────────────────────────────────────
// How authorization failures surface
// ─────────────────────────────────────────────────────────────────────────────

export type AuthErrorCode =
  | "UNAUTHENTICATED"
  | "NO_ADMIN"
  | "FORBIDDEN"
  /** `/api/admin/*` — a platform operator's shared secret, not an organizer's session. */
  | "BAD_ADMIN_SECRET"
  /** `/api/admin/*` — signed in, but not on `OPERATOR_CLERK_USER_IDS` (src/lib/operators.ts). */
  | "NOT_OPERATOR";

/**
 * Thrown by `requireSession()` / `requireRole()`. Handlers do not catch it — `withApiErrors`
 * does, and turns it into a 401/403 `ApiResponse`. Throwing rather than returning a union is
 * deliberate: a forgotten check cannot silently continue into the query, and a handler that
 * forgets the wrapper fails closed with a 500 rather than open with a 200.
 */
export class AuthError extends Error {
  readonly status: 401 | 403;
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, status: 401 | 403, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

/** Client-safe JSON body. Never carries a Prisma error, a stack, or a record id. */
export function apiError(error: string, status: number): NextResponse {
  return NextResponse.json<ApiResponse<never>>({ success: false, error }, { status });
}

export function apiOk<T>(data: T, status = 200): NextResponse {
  return NextResponse.json<ApiResponse<T>>({ success: true, data }, { status });
}

/**
 * Wraps a route handler so `AuthError` becomes 401/403 and anything unexpected becomes a
 * generic 500 — the error detail goes to the server log, never to the client.
 *
 * Every handler under src/app/api is wrapped. That is what makes "it is impossible to forget
 * to check the session" true: `requireRole()` throws, and the wrapper is the only thing that
 * converts a throw into a response.
 */
export function withApiErrors<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>
): (...args: Args) => Promise<Response> {
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof AuthError) {
        return apiError(err.message, err.status);
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError) {
        // A unique-constraint violation that reached here is a collision the handler did not
        // anticipate. 409, with no field names or record ids leaked.
        if (err.code === "P2002") {
          return apiError("That value is already taken", 409);
        }
        if (err.code === "P2025") {
          return apiError("Not found", 404);
        }
      }
      console.error("[api] unhandled error", err);
      return apiError("Something went wrong", 500);
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Clerk identity
// ─────────────────────────────────────────────────────────────────────────────

export type ClerkIdentity = {
  clerkUserId: string;
  email: string | null;
  name: string | null;
};

/**
 * Playwright cannot drive Clerk's hosted UI, so BLUEPRINT.md §8 already sanctions swapping
 * the middleware for a pass-through behind `E2E_BYPASS_CLERK=1` — phase 0 shipped that switch
 * in `src/middleware.ts`. In that mode `auth()` throws ("clerkMiddleware() was not run"), so
 * the identity has to come from a header instead.
 *
 * Two locks, both required, and the production one cannot be flipped by an env var alone:
 *   1. NODE_ENV !== "production"
 *   2. E2E_BYPASS_CLERK === "1"
 *
 * Even in bypass mode this only supplies a *claimed* clerkUserId — the Admin row still has to
 * exist for `getSession()` to return anything, so it grants no role it was not seeded with.
 */
function e2eBypassEnabled(): boolean {
  return (
    process.env.NODE_ENV !== "production" && process.env.E2E_BYPASS_CLERK === "1"
  );
}

async function e2eIdentity(): Promise<ClerkIdentity | null> {
  const h = await headers();
  const clerkUserId = h.get("x-e2e-clerk-user-id");
  if (!clerkUserId) return null;
  return {
    clerkUserId,
    email: h.get("x-e2e-clerk-email"),
    name: h.get("x-e2e-clerk-name"),
  };
}

/**
 * The signed-in Clerk user, independent of whether they have an `Admin` row. Only
 * `/api/org/bootstrap` needs this — every other route wants `getSession()`.
 * `email` costs a round trip to Clerk, so it is fetched lazily by `getClerkIdentityWithEmail`.
 */
export async function getClerkUserId(): Promise<string | null> {
  if (e2eBypassEnabled()) {
    return (await e2eIdentity())?.clerkUserId ?? null;
  }
  try {
    const { userId } = await auth();
    return userId ?? null;
  } catch {
    // auth() throws when clerkMiddleware did not run for this path. Deny, never assume.
    return null;
  }
}

export async function getClerkIdentityWithEmail(): Promise<ClerkIdentity | null> {
  if (e2eBypassEnabled()) return e2eIdentity();

  const userId = await getClerkUserId();
  if (!userId) return null;

  const user = await currentUser().catch(() => null);
  const email =
    user?.primaryEmailAddress?.emailAddress ??
    user?.emailAddresses?.[0]?.emailAddress ??
    null;
  const name =
    user?.fullName ??
    [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() ??
    null;
  return { clerkUserId: userId, email, name: name || null };
}

// ─────────────────────────────────────────────────────────────────────────────
// getSession / requireSession / requireRole
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolves the Clerk user, then loads their `Admin` row for `orgId` and `role`.
 * Returns null — never a partially populated session — when either half is missing.
 *
 * The Admin row is the source of truth for role and org, not Clerk session claims: claims are
 * cached in the token and go stale for up to a minute after a role change, which is the wrong
 * behaviour for a demotion.
 */
export async function getSession(): Promise<Session | null> {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) return null;

  const admin = await prisma.admin.findUnique({
    where: { clerkUserId },
    select: { id: true, orgId: true, role: true, email: true },
  });
  if (!admin) return null;

  return {
    adminId: admin.id,
    orgId: admin.orgId,
    role: admin.role,
    email: admin.email,
    clerkUserId,
  };
}

/** A session or a thrown `AuthError`. There is no third outcome. */
export async function requireSession(): Promise<Session> {
  const clerkUserId = await getClerkUserId();
  if (!clerkUserId) {
    throw new AuthError("UNAUTHENTICATED", 401, "Sign in to continue");
  }

  const admin = await prisma.admin.findUnique({
    where: { clerkUserId },
    select: { id: true, orgId: true, role: true, email: true },
  });
  if (!admin) {
    // Signed in to Clerk but not a member of any organization. Distinct from 401 so the
    // dashboard can route them to the bootstrap flow instead of back to sign-in.
    throw new AuthError("NO_ADMIN", 403, "No organization is linked to this account");
  }

  return {
    adminId: admin.id,
    orgId: admin.orgId,
    role: admin.role,
    email: admin.email,
    clerkUserId,
  };
}

/**
 * The guard. `await requireRole("OWNER")` in a handler that a MANAGER hits throws, and the
 * request never reaches the query.
 */
export async function requireRole(minimum: AdminRole): Promise<Session> {
  const session = await requireSession();
  if (!hasRole(session.role, minimum)) {
    throw new AuthError("FORBIDDEN", 403, "You do not have access to this action");
  }
  return session;
}

// ─────────────────────────────────────────────────────────────────────────────
// Platform operator — /api/admin/*
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The `/api/admin/*` guard: a shared secret held by whoever operates the platform, checked as
 * the first statement of a handler exactly like `requireRole()`.
 *
 * **This is a different axis of authority from every role in `AdminRole`.** `OWNER` is the
 * *organizer's* top role — it means "runs this organization", not "runs IntelliForge". Actions
 * where the organizer is the interested party therefore cannot be OWNER-gated without becoming
 * self-attested: an organizer marking their own settlement SETTLED is writing themselves a
 * receipt for money they never received, and (per CLAUDE.md "Fees and promos") an organizer can
 * already zero their own platform fee. Both belong here.
 *
 * Throws like `requireRole()` so `withApiErrors()` is still the only thing turning a failure into
 * a response, and a handler that forgets the wrapper fails closed.
 *
 * **Fails closed when unset.** An unconfigured `ADMIN_SECRET` refuses every request rather than
 * admitting them — the opposite of the `isXConfigured()` convention, and deliberately so. That
 * convention exists so the app *boots* without an integration; this is an authorization check,
 * and a missing key must never widen access. A bare clone therefore has admin routes that
 * answer 401, which is the correct posture for a surface with no other guard on it.
 *
 * The comparison is constant-time. A `===` on a secret leaks its prefix through response timing
 * to an attacker who can measure it, and this endpoint is reachable without a session.
 */
export function requireAdminSecret(request: Request): void {
  const expected = process.env.ADMIN_SECRET;
  if (!expected || expected.length === 0) {
    throw new AuthError("BAD_ADMIN_SECRET", 401, "Not authorized");
  }

  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";

  // Length is compared first and separately: `timingSafeEqual` throws on a length mismatch, and
  // the length of a shared secret is not the part worth protecting.
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AuthError("BAD_ADMIN_SECRET", 401, "Not authorized");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Org provisioning
// ─────────────────────────────────────────────────────────────────────────────

export type BootstrapInput = {
  clerkUserId: string;
  email: string;
  name: string;
  orgName: string;
  slug: string;
};

export type BootstrapResult =
  | {
      ok: true;
      value: { orgId: string; slug: string; adminId: string; role: AdminRole };
    }
  | { ok: false; error: string; status: 409 };

/**
 * Turns a signed-in Clerk user with no `Admin` row into the OWNER of a new Organization.
 *
 * Lives in src/lib because it is a two-table `$transaction` — BLUEPRINT.md §3 keeps that out
 * of route handlers. Idempotency is structural rather than best-effort: `Admin.clerkUserId` is
 * unique, so two concurrent bootstraps cannot both land, and the loser is reported as a
 * conflict rather than silently creating a second orphan organization.
 */
class SlugRetired extends Error {}

export async function bootstrapOrganization(
  input: BootstrapInput
): Promise<BootstrapResult> {
  const existing = await prisma.admin.findUnique({
    where: { clerkUserId: input.clerkUserId },
    select: { id: true },
  });
  if (existing) {
    return {
      ok: false,
      status: 409,
      error: "This account already belongs to an organization",
    };
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      const org = await tx.organization.create({
        data: { name: input.orgName, slug: input.slug },
        select: { id: true, slug: true },
      });
      // A renamed org's old slug keeps redirecting to it and is never handed to anyone else --
      // including a brand-new org whose name happens to slugify to it (Phase 3 review H1).
      // After the write, for the reason on `retiredSlugOwner()`.
      if (await retiredSlugOwner(tx, org.slug)) throw new SlugRetired();
      const admin = await tx.admin.create({
        data: {
          orgId: org.id,
          clerkUserId: input.clerkUserId,
          email: input.email,
          name: input.name || null,
          role: "OWNER",
        },
        select: { id: true, role: true },
      });
      return { org, admin };
    });

    return {
      ok: true,
      value: {
        orgId: created.org.id,
        slug: created.org.slug,
        adminId: created.admin.id,
        role: created.admin.role,
      },
    };
  } catch (err) {
    if (err instanceof SlugRetired) {
      return { ok: false, status: 409, error: "That organization handle is already taken" };
    }
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      const target = String(err.meta?.target ?? "");
      if (target.includes("clerkUserId")) {
        return {
          ok: false,
          status: 409,
          error: "This account already belongs to an organization",
        };
      }
      return {
        ok: false,
        status: 409,
        error: "That organization handle is already taken",
      };
    }
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Scanner PIN — hash, org-scoped write. PLAN-REFUNDS-SCANNER.md §S0/§S1.
// ─────────────────────────────────────────────────────────────────────────────
//
// `Event.scannerPinHash` replaced the plaintext `scannerPin` column in migration 0003. A PIN
// is a shared door credential handed to volunteers, so it is never stored, logged, or returned
// as anything but a hash — `_dto.ts` exposes only `hasScannerPin` (+ `scannerPinSetAt`), never
// this column.
//
// NOTE (worktree state, see BLOCKED in the handoff): as of this change,
// `prisma/schema.prisma` in *this* worktree still declares `Event.scannerPin String?`, not
// `scannerPinHash` / `scannerPinSetAt`. `prisma/` has exactly one writer (`ef-schema`) per
// BUILD-PLAN.md §1, so this file is written against the target column names from
// PLAN-REFUNDS-SCANNER.md §S0 rather than blocking on a file this agent does not own. It will
// not typecheck until migration 0003 lands in this branch — see the handoff's BLOCKED section.

const SCRYPT_KEYLEN = 64;

function scryptHash(input: string, salt: Buffer, keylen = SCRYPT_KEYLEN): Buffer {
  return crypto.scryptSync(input, salt, keylen);
}

/**
 * `scrypt:<saltHex>:<hashHex>`. A fresh random salt on every call, so hashing the same PIN
 * twice produces two different stored values (the S0 gate) — a stolen hash cannot be
 * dictionary-matched against another event's PIN of the same digits.
 */
export function hashScannerPin(pin: string): string {
  const salt = crypto.randomBytes(16);
  const hash = scryptHash(pin, salt);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

/** Never throws on a malformed stored value — a corrupt hash fails the PIN, it does not 500. */
function verifyScannerPinHash(pin: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    if (expected.length === 0) return false;
    const actual = scryptHash(pin, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export type SetScannerPinResult =
  | { ok: true; hasScannerPin: boolean; scannerPinSetAt: Date | null }
  | { ok: false };

/**
 * Org-scoped write, called by `PUT /api/events/[id]/scanner-pin`. `pin: null` (or `""`, the
 * route normalizes both to `null`) clears the PIN — the only revocation granularity a
 * stateless PIN token supports (S0 decision: no `ScannerSession` table).
 *
 * `updateMany` rather than `update`: `Event.id` alone is not org-scoped, so a plain `update`
 * would happily write a row belonging to another organization if the id merely existed. A
 * `count of 0` here means "not found *for this org*" and is mapped to 404 by the caller,
 * never a Prisma "record not found" throw carrying a record id.
 */
export async function setEventScannerPin(
  orgId: string,
  eventId: string,
  pin: string | null
): Promise<SetScannerPinResult> {
  const result = await prisma.event.updateMany({
    where: { id: eventId, orgId },
    data: pin
      ? { scannerPinHash: hashScannerPin(pin), scannerPinSetAt: new Date() }
      : { scannerPinHash: null, scannerPinSetAt: null },
  });
  if (result.count === 0) return { ok: false };

  const event = await prisma.event.findFirst({
    where: { id: eventId, orgId },
    select: { scannerPinHash: true, scannerPinSetAt: true },
  });
  return {
    ok: true,
    hasScannerPin: Boolean(event?.scannerPinHash),
    scannerPinSetAt: event?.scannerPinSetAt ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Scanner PIN token — stateless, event-scoped, ~12h. PLAN-REFUNDS-SCANNER.md §S0/§S1.
// ─────────────────────────────────────────────────────────────────────────────
//
// No session table: the token is an HMAC over `{eventId, label, exp}`, signed with the same
// rotating key set `src/lib/tickets.ts` uses for QR codes (`TICKET_SIGNING_SECRET`). Reusing
// `getSigningKeys()` rather than a second secret means a key rotation retires outstanding PIN
// tokens on the identical schedule to outstanding QR codes, and there is exactly one place
// that owns "which secret is currently active". Revocation is "rotate the PIN"
// (`setEventScannerPin`) — a table would buy per-device revocation nobody asked for.

const PIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // ~12h, per S0
const PIN_SEP = ".";
const PIN_LABEL_PATTERN = /[^A-Za-z0-9 _-]/g;

/** A device/gate label ("gate-2"), sanitized so it cannot smuggle the token separator. */
function sanitizePinLabel(label: string | undefined): string {
  const cleaned = (label ?? "").replace(PIN_LABEL_PATTERN, "").trim().slice(0, 40);
  return cleaned || "gate";
}

function pinTokenDigest(key: SigningKey, eventId: string, label: string, exp: number): string {
  return crypto
    .createHmac("sha256", key.secret)
    .update(`scanpin${PIN_SEP}${key.version}${PIN_SEP}${eventId}${PIN_SEP}${label}${PIN_SEP}${exp}`, "utf8")
    .digest("base64url");
}

/** Constant-time, and never throws on a malformed candidate. Mirrors `tickets.ts`'s helper. */
function pinDigestsMatch(expected: string, candidate: string): boolean {
  if (typeof candidate !== "string" || candidate.length !== expected.length) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

export type ScannerPinToken = { token: string; expiresAt: string };

/** `null` when no signing key is configured — mirrors `signTicketQr()`'s degrade-not-throw. */
export function signScannerPinToken(eventId: string, label?: string): ScannerPinToken | null {
  const [key] = getSigningKeys();
  if (!key || !eventId) return null;
  const safeLabel = sanitizePinLabel(label);
  const exp = Date.now() + PIN_TOKEN_TTL_MS;
  const signature = pinTokenDigest(key, eventId, safeLabel, exp);
  return {
    token: [key.version, eventId, safeLabel, String(exp), signature].join(PIN_SEP),
    expiresAt: new Date(exp).toISOString(),
  };
}

type PinTokenClaim = { ok: true; label: string } | { ok: false };

/**
 * Well-formed, unexpired, signed by a still-configured key, and scoped to exactly this event
 * — a token minted for event A must not authorize event B (the same "WRONG_EVENT" concern
 * S2's check-in handler enforces on the ticket itself).
 */
function verifyScannerPinToken(token: string, eventId: string): PinTokenClaim {
  const keys = getSigningKeys();
  if (keys.length === 0 || !token || !eventId) return { ok: false };

  const parts = token.trim().split(PIN_SEP);
  if (parts.length !== 5) return { ok: false };
  const [version, tokenEventId, label, expRaw, signature] = parts;
  if (!version || !tokenEventId || !label || !expRaw || !signature) return { ok: false };
  if (tokenEventId !== eventId) return { ok: false };

  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < Date.now()) return { ok: false };

  const key = keys.find((k) => k.version === version);
  if (!key) return { ok: false };

  if (!pinDigestsMatch(pinTokenDigest(key, tokenEventId, label, exp), signature)) {
    return { ok: false };
  }
  return { ok: true, label };
}

export type ScannerPinExchangeResult =
  | { ok: true; token: string; expiresAt: string; eventTitle: string }
  | { ok: false; reason: "NOT_FOUND" | "NO_PIN_SET" | "INVALID_PIN" | "NOT_CONFIGURED" };

/**
 * The PIN exchange, called by `POST /api/scan/[eventId]/auth`. Deliberately not session-scoped
 * — a door volunteer has no Clerk account — so the only gate is "does this PIN match this
 * event's hash". The four failure reasons collapse to one client-facing message in the route
 * (an unauthenticated caller distinguishing "no PIN set" from "wrong PIN" is an oracle);
 * rate-limiting the guesses is the route's job (`rateLimitAsync`, mandatory per S2).
 */
export async function exchangeScannerPin(
  eventId: string,
  pin: string,
  label?: string
): Promise<ScannerPinExchangeResult> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    // `title` rides along so the scanner can name the event it is signed into — a volunteer who
    // typed the wrong event id must see the wrong name before admitting anybody. Read only after
    // the PIN matches, so it is never an oracle for an unauthenticated caller.
    select: { scannerPinHash: true, title: true },
  });
  if (!event) return { ok: false, reason: "NOT_FOUND" };
  if (!event.scannerPinHash) return { ok: false, reason: "NO_PIN_SET" };
  if (!verifyScannerPinHash(pin, event.scannerPinHash)) {
    return { ok: false, reason: "INVALID_PIN" };
  }
  const signed = signScannerPinToken(eventId, label);
  if (!signed) return { ok: false, reason: "NOT_CONFIGURED" };
  return { ok: true, token: signed.token, expiresAt: signed.expiresAt, eventTitle: event.title };
}

// ─────────────────────────────────────────────────────────────────────────────
// requireScannerAccess — S1 wave 2
// ─────────────────────────────────────────────────────────────────────────────

export type ScannerIdentity =
  | { kind: "admin"; adminId: string; name: string }
  | { kind: "pin"; label: string };

/** `Authorization: Bearer <token>` carries the PIN token — the venue-staff branch has no
 * cookie, so the credential has to travel as an explicit header the scanner PWA stores itself
 * (IndexedDB), set from the response of `POST /api/scan/[eventId]/auth`. */
async function bearerToken(): Promise<string | null> {
  const h = await headers();
  const value = h.get("authorization");
  if (!value) return null;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() || null;
}

/**
 * The scanner's own guard, sitting beside `requireRole()` and throwing the identical
 * `AuthError` so `withApiErrors()` maps both the same way (PLAN-REFUNDS-SCANNER.md §S1).
 * Accepts *either*:
 *
 *   - a Clerk session whose `Admin` row is SCANNER-or-higher (a ranked check, so MANAGER and
 *     OWNER pass too) **and** whose org owns `eventId`; or
 *   - a valid event-scoped PIN token for that exact `eventId`, carried as
 *     `Authorization: Bearer <token>`.
 *
 * No Clerk session at all is the *expected* shape for a door volunteer, not an error, so the
 * function falls through to the PIN branch on any Clerk miss rather than throwing early.
 */
export async function requireScannerAccess(eventId: string): Promise<ScannerIdentity> {
  if (!eventId) {
    throw new AuthError("FORBIDDEN", 403, "Event is required");
  }

  const clerkUserId = await getClerkUserId();
  if (clerkUserId) {
    const admin = await prisma.admin.findUnique({
      where: { clerkUserId },
      select: { id: true, orgId: true, role: true, name: true, email: true },
    });
    if (admin && hasRole(admin.role, "SCANNER")) {
      const event = await prisma.event.findFirst({
        where: { id: eventId, orgId: admin.orgId },
        select: { id: true },
      });
      if (event) {
        return { kind: "admin", adminId: admin.id, name: admin.name || admin.email };
      }
    }
    // Signed in, but not a SCANNER+ for this event's org — fall through to the PIN branch
    // rather than deny immediately (e.g. staff covering a co-hosted door on someone else's
    // event, carrying that event's PIN token in the same browser).
  }

  const token = await bearerToken();
  if (token) {
    const claim = verifyScannerPinToken(token, eventId);
    if (claim.ok) {
      return { kind: "pin", label: claim.label };
    }
  }

  throw new AuthError("UNAUTHENTICATED", 401, "Scanner access required");
}
