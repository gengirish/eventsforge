# D5: move eventsforge.app off Clerk's development instance

**For Girish.** Nothing here has been run. The QA pass saw `excited-sloth-38.clerk.accounts.dev`
and Clerk's "development keys" console warning on every production page. A development instance
also caps its users and is not meant for real traffic.

## What the code needs: nothing

- No Clerk domain is hard-coded anywhere, and there is no Content-Security-Policy to update. The
  app reads `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and optionally
  `NEXT_PUBLIC_CLERK_SIGN_IN_URL`.
- The public header's signed-in hint (QA D13) reads Clerk's `__client_uat` cookie and already
  accepts the suffixed names (`__client_uat_<suffix>`) a production instance uses.

## What changes for people: one database column

A Clerk user id belongs to one instance, so every organizer gets a new `user_…` id on production.
The app stores a Clerk id in exactly one place, **`Admin.clerkUserId`**. It is read by
`getSession()`, `requireRole()`, `requireScannerAccess()` and `bootstrapOrganization()` in
`src/lib/auth.ts`, `loadDashboard()` in `src/components/dashboard/data.ts`, and
`POST /api/org/bootstrap`. Everything else that names a person (check-ins, UPI verifications,
transfers, refunds, Razorpay connections) stores `Admin.id`, which does not change. Attendees and
door volunteers (PIN) have no Clerk account and are unaffected.

If the keys were switched without remapping, every organizer would sign in to production as a
stranger, be offered "create an organization", and lose access to their own.

## Checklist

1. **Clerk dashboard:** create the Production instance and clone the development settings
   (sign-in methods, session lifetime, redirect URLs).
2. **DNS (GoDaddy):** add the records Clerk shows for `eventsforge.app`. These are the `clerk.`
   (Frontend API) and `accounts.` CNAMEs plus the email (`clkmail.`, DKIM) records. Wait until
   Clerk shows them verified and the SSL certificates are issued.
3. **Google sign-in:** create the app's own OAuth client in Google Cloud. Production cannot use
   Clerk's shared dev credentials. Add the redirect URI Clerk gives you, then paste the client
   id and secret into Clerk. Repeat for any other social provider in use.
4. **Create the organizers on production, before anyone signs in there** (see "Order matters"):
   ```
   CLERK_PROD_SECRET_KEY=sk_live_… node --env-file=.env.local scripts/qa-2026-12-06-clerk-admin-map.mjs
   CLERK_PROD_SECRET_KEY=sk_live_… node --env-file=.env.local scripts/qa-2026-12-06-clerk-admin-map.mjs --create-missing --execute
   ```
   - The first command is a dry run. It lists every Admin row and whether a production Clerk user
     with that email exists.
   - The second creates the missing production users: email only, no password, and the old dev id
     kept as `external_id`.
   - It only *reads* the database. Google sign-in then attaches to these users through the
     matching verified email.
5. **Map the ids:**
   ```
   CLERK_PROD_SECRET_KEY=sk_live_… node --env-file=.env.local scripts/qa-2026-12-06-clerk-admin-map.mjs            # dry run
   CLERK_PROD_SECRET_KEY=sk_live_… node --env-file=.env.local scripts/qa-2026-12-06-clerk-admin-map.mjs --execute  # write
   ```
   - The write step refuses while any row is AMBIGUOUS or CONFLICT.
   - It writes a rollback file before changing anything.
   - Each update is conditional on the old id, so a rerun changes nothing.
6. **Vercel, Production environment only:** set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_…` and
   `CLERK_SECRET_KEY=sk_live_…`. Keep the `pk_test_`/`sk_test_` pair on Preview and Development.
   Redeploy production; a publishable key is baked in at build time, so a redeploy is required.
7. **Check:**
   - Sign in on www.eventsforge.app with Google. You should land on your own dashboard, not
     "create an organization".
   - The browser console should no longer show the development-keys warning.
   - The header on a public page should say **Dashboard**.

## Order matters

Steps 4 and 5 must happen **before** step 6. An organizer who signs in to production before
their row is mapped gets the "create an organization" screen. If they use it, their production id
is attached to a new, empty org, and their real Admin row reports CONFLICT in step 5. To clean
that up, delete the empty org and its Admin row, then rerun step 5.

## Rolling back

- Put the `pk_test_`/`sk_test_` pair back on Production and redeploy.
- Then run `node --env-file=.env.local scripts/qa-2026-12-06-clerk-admin-map.mjs --rollback=<file> --execute`
  with the rollback file from step 5. This puts the dev ids back.
- Doing only one of the two leaves every organizer locked out.

## Note on previews

Vercel's `DATABASE_URL` is one Neon variable shared by Production **and Preview**, so a preview
deployment of any branch reads and writes the production database. With the Clerk keys split as
in step 6, a preview signs organizers in through the development instance. After step 5 those
dev ids no longer match any Admin row, so organizers cannot use previews' dashboards until
previews get their own database (a Neon branch per preview) or the pairing is reconsidered.
