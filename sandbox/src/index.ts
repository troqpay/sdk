/**
 * Worker entry: the API, a cron watchdog and the Clock Durable Object, the
 * only part that signs and sends Stellar transactions, owns the timers and
 * delivers webhooks.
 */
import { DurableObject } from "cloudflare:workers";

import { createApp } from "./app";
import type { Env } from "./env";
import { runTick } from "./jobs";

const app = createApp();

type ClockStub = { poke(at: number): Promise<void> };

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  /** Every minute: wakes the clock in case an alarm was lost, and reads outside USDC on testnet. */
  scheduled(_controller, env, ctx) {
    if (env.CLOCK_MODE === "manual") return;
    const stub = env.CLOCK.get(env.CLOCK.idFromName("clock")) as unknown as ClockStub;
    ctx.waitUntil(stub.poke(Date.now()));
  },
} satisfies ExportedHandler<Env>;

export class Clock extends DurableObject<Env> {
  /** Runs a cycle at `at`, or earlier if one is already set sooner. */
  async poke(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(Math.max(at, Date.now()));
  }

  async alarm(): Promise<void> {
    let next: number | null;
    try {
      next = (await runTick(this.env, Date.now())).next;
    } catch (error) {
      console.error("[clock] cycle failed", error);
      next = Date.now() + 10_000;
    }
    if (next !== null) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 250));
  }
}
