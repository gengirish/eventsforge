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
    },
  },
});
