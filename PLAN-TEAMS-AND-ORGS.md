# EventsForge — One Person, Several Organizations

> **Why this file exists.** On 2026-08-28 a draft event was created for the Federal Bank Gunners
> organization and its author could not find it. Not a bug: `Admin.clerkUserId` is `@unique`
> **globally**, so one Clerk user gets at most one `Admin` row and therefore exactly one
> organization. The account that owns the event is a different Google login from the one that
> built it.
>
> That is the shape the product is in today: **ten organizations, ten separate logins.** And
> because `POST /api/org/bootstrap` is the only thing in the codebase that ever writes an `Admin`
> row — its whole purpose being a Clerk user who has *none* yet — there is also no way to invite
> a colleague. `MANAGER` and `SCANNER` exist in the enum and nobody can be given one.
>
> This is the phased plan to fix both, written to the conventions in [BUILD-PLAN.md](BUILD-PLAN.md)
> §0 and §1. It touches the authorization boundary, so it is not a quick edit.
>
> Where this file and [CLAUDE.md](CLAUDE.md) disagree about what exists, CLAUDE.md is correct.

---

## 0. Three design calls, made before any code

### 0.1 The active organization is a *hint*. The database is the grant.

Whatever carries "which org am I looking at" — a cookie, a URL segment, a header — it is chosen
by the client and must be treated that way. The invariant that makes it safe is one line in
`getSession()`:

```ts
prisma.admin.findFirst({ where: { clerkUserId, orgId: requestedOrgId, revokedAt: null } })
```

**A miss is "no session", never "fall back to their first org".** A fallback is precisely what
turns a stale bookmark or a typo'd org id into a silent cross-tenant read — the caller believes
they are looking at org B, the query answers for org A, and every `orgId: session.orgId` clause
downstream is faithfully scoped to the wrong tenant. The clause is not the bug; the resolution
above it is.

This also means the selector needs no signing, no encryption and no tamper-proofing. Forging it
buys nothing: you can only select an organization you already have a row in.

**Not Clerk `publicMetadata`.** CLAUDE.md is explicit that the `Admin` row, not a session claim,
is the source of truth for role and org, because claims are cached in the token and go stale for
up to a minute after a demotion. Putting the active org in a claim reintroduces exactly that lag
on the one value that decides which tenant's data is read.

### 0.2 Membership is added and revoked. An `Admin` row is never moved or deleted.

`Admin.id` is an **audit identity**, referenced from six places:

| Column | FK? |
| --- | --- |
| `Ticket.checkedInById` | yes, `ON DELETE SET NULL` |
| `MealCoupon.redeemedById` | yes, `ON DELETE SET NULL` |
| `TicketTransfer.initiatedByAdminId` | yes, `ON DELETE SET NULL` |
| `Order.verifiedByAdminId` | **no FK, deliberately** |
| `Refund.initiatedByAdminId` | **no FK, deliberately** |
| `Refund.payoutMarkedByAdminId` | **no FK, deliberately** |

The three without a foreign key are that way on purpose — the schema says so at
`Order.verifiedByAdminId`: "It must survive the admin leaving the org: the record of who approved
money is worth more than referential tidiness, and a CASCADE here would delete exactly the
evidence a dispute needs."

So the obvious shortcut — *move* somebody's `Admin` row to another org — is the one thing this
plan may never do. It silently re-attributes every check-in, every UPI verification and every
refund that row ever authorised to an organization that had nothing to do with them. Adding a
membership creates a **new** row; leaving an organization sets `revokedAt` on the existing one and
keeps it. Same archive-never-delete rule `RegistrationField` and `TicketType` already follow, for
the same reason: the rows that point at it are still true.

### 0.3 Phase 1 must be invisible to every user who exists today

All ten current admins hold exactly one membership. After the unique constraint is relaxed,
`getSession()` with no selector present must resolve to precisely the row it resolves to now.

That falls out of one rule: **with exactly one live membership, the selector is ignored.** It only
becomes load-bearing for a user who has two. Ten of ten existing logins therefore see no change
at all, and the first person to notice anything is the first person deliberately added to a second
organization — which is the only safe way to ship a change to session resolution.

It also gives every phase gate a free assertion: *sign in as each existing admin and land exactly
where you did before.*

---

## 1. Phase 0 — Decisions (no code)

Three, and the first is the one that shapes everything after it.

| # | Decision | Notes |
| --- | --- | --- |
| 0.1 | **Cookie or URL segment for the active org?** | A cookie (`ef_org`) is a much smaller change: no dashboard route moves. A URL segment (`/dashboard/[orgSlug]/…`) is what GitHub, Stripe and Vercel all converged on, and for good reasons — a dashboard link is shareable and unambiguous, two tabs can sit on two organizations, and there is no hidden state to get out of step with the page. It also means every dashboard route and every internal link moves. **Recommendation: cookie in Phase 1, and be honest that URL scoping is then unlikely ever to happen** — if two-tabs matters, pay for it now. |
| 0.2 | **May a `MANAGER` invite?** | Recommendation: no. `OWNER` only, matching `PUT /api/org`. A MANAGER who can mint MANAGERs is an escalation path with no ceiling. |
| 0.3 | **Do the ten existing logins get consolidated?** | Optional, and separable (Phase 5). Doing it means one person holds ten memberships and an org switcher becomes a daily control rather than a rare one — which is worth knowing *before* designing the switcher. |

**Gate.** 0.1 is written down with its reasoning, because the phases below are shaped by it and
re-deciding it in Phase 3 costs the whole of Phase 2.

---

## 2. Phase 1 — Multi-membership, with no behaviour change

One serial `ef-schema` call, then `ef-api`.

**Schema.**

| Change | Notes |
| --- | --- |
| `Admin.clerkUserId` — drop the global `@unique` | Replaced by `@@unique([clerkUserId, orgId])`. |
| `Admin.revokedAt DateTime? @db.Timestamptz(3)` | Leaving an organization. Never a delete — §0.2. |
| Partial unique index on `(clerkUserId, orgId) WHERE revokedAt IS NULL` | So re-inviting somebody who left is one new live row alongside the revoked one, rather than a conflict. Same shape as `TicketTransfer_one_pending_per_ticket`. |

**`src/lib/auth.ts`.** `getSession()` gains the resolution in §0.1 plus the single-membership fast
path in §0.3. `requireRole()` does **not** change shape — still the first statement of every
handler, still throwing, still ranked. Only what it reads underneath changes.

Two traps worth naming now, because both fail quietly:

- **`needs-bootstrap` must not swallow a bad selector.** Today `getSession()` returning null means
  "this Clerk user has no organization", and `loadDashboard()` renders the org-creation form.
  After this change it can *also* mean "the selected org is not one of yours" — and showing
  somebody a create-an-organization form because they followed a stale link is how a duplicate
  org gets made. The two states must be distinguished.
- **`E2E_BYPASS_CLERK` needs an org.** `x-e2e-clerk-user-id` identifies a Clerk user, which is no
  longer enough to identify a membership. Add `x-e2e-org-id`, defaulting to the single-membership
  path so no existing spec changes.

**`ef-test`.** The whole-truth test for this phase is a *negative*: a session carrying an org id
the user has no live row in must resolve to no session, and must not fall back. Assert it against
a real second organization, not a mock.

**Gate.** Every existing admin signs in and lands exactly where they did before. One user is given
a second membership by hand and can reach both. A forged selector resolves to nothing.

---

## 3. Phase 2 — The switcher and the member list

`ef-ui`, plus a small `ef-api` read.

- **An org switcher** in the dashboard nav, listing live memberships with their role. Hidden
  entirely for a user with one — nine of ten screens should not grow a control that never does
  anything.
- **`/dashboard/settings` gains a Team card**: who is in this organization, their role, and when
  they were last active (`Admin.lastActiveAt` already exists and nothing reads it).
- **Read-only in this phase.** No invite, no role change, no revoke. Shipping the *view* first
  means the list is proven against real data before anything can write to it, and a team list is
  independently useful the day it lands.

**Gate.** A two-membership user can switch and every scoped query follows. A one-membership user
sees no switcher at all.

---

## 4. Phase 3 — Invites

`ef-schema`, `ef-api`, `ef-integrations`, `ef-ui`.

An invite must work for somebody who **has no Clerk account yet**, so it is a token flow rather
than a user lookup.

`AdminInvite`: `orgId`, `email`, `role`, `token`, `expiresAt`, `invitedByAdminId`, `acceptedAt`.

The discipline is already written down twice in this codebase — `TicketTransfer.claimToken` and
`Refund` VPA claim links — and it transfers directly:

- **Single-use, enforced by a conditional UPDATE** on `acceptedAt IS NULL`, not by a read. A
  forwarded invite link must not mint a second membership.
- **Expiring.** Seven days, matching a transfer offer.
- **The email is the identity.** Accepting must check that the signed-in Clerk user's verified
  email matches the invite. Without that, an invite forwarded to a group chat is a membership for
  whoever clicks first — the same reasoning that makes `submitBuyerVpa()` refuse to let an
  organizer type a buyer's VPA.
- **Sent through `notify()`**, never the AgentMail client directly, and via `siteUrl()` /
  `unusableBaseUrl()` so a `localhost` invite is refused rather than mailed dead.

**Gate.** An invite to a brand-new Google account works end to end. A replayed link is refused. An
invite accepted from the wrong email is refused.

---

## 5. Phase 4 — Role changes and revocation

`ef-api`, `ef-ui`.

Change a member's role; revoke a membership (`revokedAt`, never a delete).

**The one guard that matters: an organization may never lose its last `OWNER`.** Refuse the demotion
and the revocation, in the route, with a message saying why. It is a cross-row invariant Postgres
cannot express — the same class as "a `UPI_VPA` event whose org has no `collectionVpa` cannot be
published" — so it lives in application code and needs a test that inserts the state directly
rather than driving the UI.

**Revoking yourself is allowed** (people leave), **as long as you are not the last owner.**

**Gate.** The last OWNER cannot demote or remove themselves. A revoked member's session stops
resolving on their next request, not on their next login — `getSession()` reads the row every
time, which is the whole reason CLAUDE.md refuses to trust a cached claim.

---

## 6. Phase 5 — Consolidate the ten logins (optional)

A data task, not a feature: give one person memberships across the organizations they actually
run, and retire the extra Google accounts.

**Every one of those accounts keeps its `Admin` row.** Per §0.2 the rows are the audit identity —
retiring a *login* means revoking a membership and adding a new one for the surviving user, never
repointing an id.

Worth doing only after Phase 2 exists, or the person doing it has no way to see the result.

**Gate.** One login reaches every organization it should, and no historical check-in, verification
or refund has changed who it is attributed to.

---

## 7. Deliberately not in this plan

- **SSO, SAML and SCIM.** Different product, and Clerk would carry most of it.
- **Per-event permissions** ("this MANAGER may only touch these two events"). The role ranking is
  org-wide and the `requireRole()` design leans on that being a single comparison. A per-event
  grid is a different authorization model, not an extension of this one.
- **Organization-level billing separation.** The platform fee is already resolvable per organization
  (a platform rate plus an optional per-org override, `src/lib/platform-fees.ts`); nothing here
  changes who pays what.
- **Transferring ownership of an organization to a different person.** Phase 4 makes it
  expressible — promote them to OWNER, revoke yourself — which is enough. A dedicated one-click
  transfer is a distinct, sharper-edged action deserving its own confirmation flow.
- **Anything about attendee accounts.** BLUEPRINT.md §2 rules them out and nothing here touches it.

---

## 8. Ordering summary

```
Phase 0  decisions, no code     cookie vs URL · who may invite ·      ── shapes everything
                                whether to consolidate
Phase 1  schema + auth.ts       multi-membership, ZERO behaviour      ── the risky one
                                change for existing users
Phase 2  read-only UI           org switcher · team list
Phase 3  invites                token flow, email-bound, single-use
Phase 4  role changes           and the never-lose-the-last-OWNER guard
Phase 5  data, optional         consolidate the ten logins
```

Phase 1 is the one to be careful with: it changes how a session resolves which tenant's data is
read, and §0.1 and §0.3 exist to make its failure modes loud rather than silent. Everything after
it is ordinary CRUD with one sharp guard in Phase 4.
