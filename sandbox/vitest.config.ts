import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        main: "./src/index.ts",
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Tests use the simulated chain and run clock cycles themselves.
            STELLAR_MODE: "offline",
            CLOCK_MODE: "manual",
            ADMIN_TOKEN: "test-admin-token",
            // A test file opens more accounts in an hour than the production
            // caps allow (20 an hour, 50 a day); those defaults are tested on
            // signupCapacity directly.
            SIGNUPS_PER_HOUR: "100",
            SIGNUPS_PER_DAY: "300",
          },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
