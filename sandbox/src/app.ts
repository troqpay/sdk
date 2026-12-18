/** The sandbox API: the contract in openapi/openapi.yaml, on Stellar testnet. */
import { Hono } from "hono";

import { errorResponse, recordRowsWritten, type AppEnv } from "./http";
import { ApiError } from "./lib/errors";
import { Db } from "./lib/db";
import { randomBytes, toHex } from "./lib/util";
import { registerCore } from "./routes/core";
import { registerInternal } from "./routes/internal";
import { registerMoney } from "./routes/money";
import { registerSandbox } from "./routes/sandbox";
import { registerWebhooks } from "./routes/webhooks";

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const requestId = `req_${toHex(randomBytes(8))}`;
    c.set("requestId", requestId);
    c.set("now", Date.now());
    const db = new Db(c.env.DB);
    c.set("db", db);
    c.header("Request-Id", requestId);
    // Open CORS: browser IDEs (StackBlitz) call the sandbox directly. Test keys only.
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    c.header("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key");
    c.header("Access-Control-Expose-Headers", "Request-Id, Idempotent-Replayed, Retry-After");
    c.header("Access-Control-Max-Age", "86400");
    // Answers carry keys and webhook secrets: never cached, never sniffed.
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    try {
      await next();
    } finally {
      // What the request wrote counts toward the sandbox's rows for the day.
      await recordRowsWritten(db, c.get("now"));
    }
  });

  app.options("*", (c) => c.body(null, 204));

  registerCore(app);
  registerMoney(app);
  registerWebhooks(app);
  registerSandbox(app);
  registerInternal(app);

  app.notFound((c) => errorResponse(c, new ApiError(404, "not_found_error", "route_not_found", "No route matches this method and path.")));

  app.onError((error, c) => {
    if (error instanceof ApiError) return errorResponse(c, error);
    console.error("[sandbox] unexpected error", error);
    return errorResponse(c, new ApiError(500, "internal_error", "internal_error", "Something went wrong. Try again later."));
  });

  return app;
}
