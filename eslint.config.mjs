import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override the default ignores of eslint-config-next so generated + vendored
  // output never reaches the linter.
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "node_modules/**",
    "playwright-report/**",
    "test-results/**",
    "prisma/migrations/**",
    // Vendored agent tooling, not application source. The ui-ux-pro-max skill ships
    // CommonJS helper scripts that trip no-require-imports, and linting a third-party
    // skill to this project's TypeScript rules tells us nothing about this project.
    ".claude/**",
  ]),
]);

export default eslintConfig;
