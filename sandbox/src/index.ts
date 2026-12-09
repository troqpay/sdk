/**
 * Worker entry: the API, a cron watchdog and the Clock Durable Object, the
 * only part that signs and sends Stellar transactions, owns the timers and
 * delivers webhooks.
 */
import { DurableObject } from "cloudflare:workers";

import { alarmTime } from "./alarm";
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

/** Sets the alarm for `at` unless it is set sooner (src/alarm.ts). */
async function wake(storage: DurableObjectStorage, at: number): Promise<void> {
  const time = alarmTime(await storage.getAlarm(), at, Date.now());
  if (time !== null) await storage.setAlarm(time);
}

export class Clock extends DurableObject<Env> {
  /** Runs a cycle at `at`, or earlier if one is already set sooner. */
  async poke(at: number): Promise<void> {
    await wake(this.ctx.storage, at);
  }

  async alarm(): Promise<void> {
    let next: number | null;
    try {
      next = (await runTick(this.env, Date.now())).next;
    } catch (error) {
      console.error("[clock] cycle failed", error);
      next = Date.now() + 10_000;
    }
    // A wake-up that a request set during the cycle stays when it is sooner.
    if (next !== null) await wake(this.ctx.storage, Math.max(next, Date.now() + 250));
  }
}
