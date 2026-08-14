import path from "path";
import { defineConfig } from "vitest/config";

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
      "server-only": path.resolve(__dirname, "./node_modules/server-only/empty.js"),
    },
  },
});
