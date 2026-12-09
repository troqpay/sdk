/** Later-phase operations (x-troqpay-phase: later): authenticated, then 501 not_available_yet. */
import type { Hono } from "hono";

import { auth, type AppEnv } from "../http";
import { notAvailableYet } from "../lib/errors";

export function registerLater(app: Hono<AppEnv>): void {
  const later = () => {
    throw notAvailableYet();
  };
  app.post("/v1/collections", auth("collections:write"), later);
  app.get("/v1/collections", auth("read"), later);
  app.get("/v1/collections/:collectionId", auth("read"), later);
  app.post("/v1/collections/:collectionId/cancel", auth("collections:write"), later);
  app.get("/v1/earnings", auth("read"), later);
  app.post("/v1/earnings/enable", auth("earnings:write"), later);
  app.post("/v1/earnings/disable", auth("earnings:write"), later);
}
