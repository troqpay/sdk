import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// End-to-end tests (npm run e2e): the SDK against a running sandbox. The
// global setup starts the offline sandbox of this repository, unless
// TROQPAY_E2E_BASE_URL points to another one.
export default defineConfig({
  resolve: {
    // The examples import the package by name; here that is the source.
    alias: { "@troqpay/sdk": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  test: {
    include: ["tests/e2e/*.e2e.test.ts"],
    globalSetup: ["tests/e2e/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
