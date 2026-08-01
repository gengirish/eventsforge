import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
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
