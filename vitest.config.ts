import { defineConfig } from "vitest/config";

// Unit tests. The sandbox has its own config (sandbox/vitest.config.ts) and
// the end-to-end tests run with vitest.e2e.config.ts (npm run e2e).
export default defineConfig({
  test: {
    include: ["tests/*.test.ts", "openapi/*.test.ts"],
  },
});
