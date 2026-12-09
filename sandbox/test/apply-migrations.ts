import { applyD1Migrations, env } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      CLOCK: DurableObjectNamespace;
      TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
      STELLAR_MODE: string;
      CLOCK_MODE: string;
      ADMIN_TOKEN: string;
    }
  }
}

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
