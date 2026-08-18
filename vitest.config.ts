import fs from "fs";
import path from "path";
import { defineConfig } from "vitest/config";

/**
 * Locate the installed `server-only` stub by walking up from this config.
 *
 * It used to be a flat `path.resolve(__dirname, "./node_modules/…")`, which is correct only
 * when the config sits in the same directory as the install. It does not in a `git worktree`
 * (and would not under a pnpm/npm workspace either): the worktree has no `node_modules` of
 * its own and Node resolves upward to the parent checkout's. The flat path then points at a
 * file that does not exist, the alias silently fails to apply, and every module carrying
 * `import "server-only"` — `src/lib/qr-label/font-data.ts`, and so everything downstream of
 * it — dies at import with "Cannot find module 'server-only'". That is 24 tests failing for a
 * reason that has nothing to do with the code under test.
 *
 * Walking up reproduces Node's own resolution, so this finds the same file in a normal
 * checkout (depth 0) as it does from a worktree (wherever the real install lives).
 */
function resolveServerOnlyStub(): string {
  const flat = path.resolve(__dirname, "./node_modules/server-only/empty.js");
  let dir = __dirname;
  for (;;) {
    const candidate = path.join(dir, "node_modules", "server-only", "empty.js");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return flat;
    dir = parent;
  }
}

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
    // Strips live Razorpay credentials before any test file loads. `.env.local` holds a
    // live pair and the test scripts load it wholesale, so this is the control that stops
    // a stray gateway call from reaching a real merchant account. See tests/setup-env.ts.
    setupFiles: ["tests/setup-env.ts"],
    // Tests that need a real dependency (DATABASE_URL, RAZORPAY_KEY_SECRET) skip
    // themselves rather than fail — BLUEPRINT.md §8. Keep the suite green on a fresh clone.
    passWithNoTests: false,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      /**
       * `server-only` is a marker package: under the `react-server` export condition it
       * resolves to an empty module, and under every other condition its main entry point
       * *throws on import*. Vitest resolves with the plain `node` condition, so any module
       * carrying `import "server-only"` — `src/lib/qr-label/font-data.ts`, for one — would
       * blow up at import time in a suite that has no client bundle to protect.
       *
       * Aliased to the same empty module Next resolves it to on the server. This does not
       * weaken the guard it exists for: the guard fires in `next build`, which is where a
       * client component importing server-only code is actually a problem.
       */
      "server-only": resolveServerOnlyStub(),
    },
  },
});
