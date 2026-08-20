import { expect, test } from "@playwright/test";
import { disconnect, hasDatabase, identity, purge, seedAdmin, seedOrg } from "./helpers";

/**
 * The branding upload routes, over HTTP.
 *
 * **`playwright.config.ts` withholds `BLOB_READ_WRITE_TOKEN` from the dev server**, for the same
 * reason it withholds the live Razorpay and AgentMail keys: there is no test-mode token for Blob,
 * a live one writes real billed objects, and nothing in this codebase ever deletes a blob — so an
 * accidental upload from a CI run would persist for ever with no cleanup path.
 *
 * That is not a limitation to work around. The unconfigured path is exactly what CI's *bare* job
 * runs, and it is the behaviour worth pinning: an organizer on a deployment with no token must
 * still be able to save a pasted URL, and must be told why the upload did not work rather than
 * meeting a broken form. **Do not add a spec asserting a successful upload** — it would need a
 * live token and would industrialize the orphan problem PRODUCTION-HARDENING §5 accepts.
 *
 * What is left, and it is the half that matters most: the authorization boundary. The role floors
 * are the property — logo is OWNER because `PUT /api/org` is, banner is MANAGER because the event
 * routes are — and a floor is only really proved over the transport.
 *
 * Note there is no cross-tenant case here, and that is not an omission: neither route takes an id
 * of any kind. The organization comes from the session, so there is nothing for a caller to
 * tamper with, which is BLUEPRINT §3.1's whole argument for routes shaped this way.
 */

const TAG = `upload-${Date.now()}`;

let org: Awaited<ReturnType<typeof seedOrg>>;
let managerClerkUserId: string;

test.describe.configure({ mode: "serial" });
test.skip(!hasDatabase, "DATABASE_URL is not set");

test.beforeAll(async ({ request }) => {
  // A hook inherits the test timeout, and the default 30s does not cover a cold Turbopack compile
  // of the two upload routes plus the seed.
  test.setTimeout(180_000);

  // The hook runs even when every test in the file is skipped, and constructing a PrismaClient
  // without DATABASE_URL throws. Same guard as api-guards.spec.ts.
  if (!hasDatabase) return;

  // Warm both routes here rather than paying for the compile inside the first test.
  // `next dev` compiles a route on first hit, and multipart bodies make these two of the slowest
  // in the suite — the first test timed out at 30s on the compile alone, which reads as "the
  // authorization check hangs" when nothing was ever wrong with it. The responses are ignored;
  // only the compile matters. Same device `refunds.spec.ts` uses, for the same reason.
  await Promise.allSettled([
    request.post("/api/org/logo", pngUpload()),
    request.post("/api/org/event-banner", pngUpload()),
  ]);

  org = await seedOrg({ tag: TAG, orgName: `Upload Org ${TAG}` });

  // `seedOrg` only makes an OWNER, and the whole point here is the gap between the two floors.
  managerClerkUserId = await seedAdmin({ tag: TAG, orgId: org.orgId, role: "MANAGER" });
});

test.afterAll(async () => {
  if (!hasDatabase) return;
  await purge(TAG);
  await disconnect();
});

/** A real 1×1 PNG. Genuine bytes, so nothing here passes for the wrong reason. */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function pngUpload() {
  return {
    multipart: {
      file: { name: "logo.png", mimeType: "image/png", buffer: PNG_1X1 },
    },
  };
}

test("an anonymous upload is refused at the edge with the standard JSON envelope", async ({
  request,
}) => {
  const res = await request.post("/api/org/logo", pngUpload());
  expect(res.status()).toBe(401);
  expect(await res.json()).toEqual({ success: false, error: "Sign in to continue" });
});

test("a MANAGER cannot upload a logo — the floor matches PUT /api/org, which is OWNER", async ({
  request,
}) => {
  const res = await request.post("/api/org/logo", {
    headers: identity(managerClerkUserId),
    ...pngUpload(),
  });
  expect(res.status()).toBe(403);
});

/**
 * The other side of the same rule, and the reason the two routes exist separately. A MANAGER runs
 * events, so the banner floor must let them through — a 503 here means authorization passed and
 * only the missing token stopped it, which is exactly the distinction being asserted.
 */
test("a MANAGER may upload a banner, and is stopped only by the missing token", async ({
  request,
}) => {
  const res = await request.post("/api/org/event-banner", {
    headers: identity(managerClerkUserId),
    ...pngUpload(),
  });
  expect(res.status()).toBe(503);
});

test("an unconfigured deployment says so, and points at the field that still works", async ({
  request,
}) => {
  const res = await request.post("/api/org/logo", {
    headers: identity(org.clerkUserId),
    ...pngUpload(),
  });

  expect(res.status()).toBe(503);
  const body = await res.json();
  expect(body.success).toBe(false);
  // The sentence is the useful part: an organizer who cannot upload has to be told that pasting
  // a URL still works, or they conclude the whole form is broken.
  expect(body.error).toContain("Paste an image URL instead");
});

/**
 * The degradation that actually matters to a person. With no token the upload is unavailable, but
 * the field it fills is ordinary free text and saving one must be completely unaffected — this is
 * the path every organizer used before uploads existed.
 */
test("a pasted logo URL still saves with the integration unset", async ({ request }) => {
  const url = `https://cdn.example.com/${TAG}-logo.png`;
  const res = await request.put("/api/org", {
    headers: identity(org.clerkUserId),
    data: { logoUrl: url },
  });

  expect(res.status()).toBe(200);
  expect((await res.json()).data.logoUrl).toBe(url);
});

/**
 * `optionalUrl` refuses non-http(s) schemes. `z.url()` alone accepts `javascript:`, and this
 * field feeds OpenGraph metadata as well as an `<img>`.
 */
test("a javascript: URL is refused by the same field", async ({ request }) => {
  const res = await request.put("/api/org", {
    headers: identity(org.clerkUserId),
    data: { logoUrl: "javascript:alert(1)" },
  });
  expect(res.status()).toBe(400);
});
