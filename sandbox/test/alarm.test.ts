/**
 * The clock's alarm only moves earlier. While a cycle runs, a request that
 * wakes the clock sets an alarm; the cycle's own next time must not push it
 * later, and a due alarm is not moved (the runtime would end the dispatched
 * one as "canceled").
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { alarmTime } from "../src/alarm";
import type { Clock } from "../src/index";

describe("the clock's alarm", () => {
  const now = 1_000_000;

  it("moves earlier, never later and never into the past", () => {
    expect(alarmTime(null, now + 5_000, now)).toBe(now + 5_000);
    expect(alarmTime(null, now - 5_000, now)).toBe(now);
    expect(alarmTime(now + 10_000, now + 5_000, now)).toBe(now + 5_000);
    expect(alarmTime(now + 5_000, now + 10_000, now)).toBeNull();
  });

  it("leaves a due alarm alone", () => {
    expect(alarmTime(now - 1_000, now - 5_000, now)).toBeNull();
    expect(alarmTime(now - 1_000, now + 5_000, now)).toBeNull();
  });

  it("keeps a sooner wake-up that was set while the cycle ran", async () => {
    // A deposit due in two hours: the cycle's own next time.
    const dueAt = Date.now() + 7_200_000;
    await env.DB.prepare(
      `INSERT INTO deposits (id, account_id, status, rail, currency, amount, metadata, created_at, due_at)
       VALUES ('dep_alarm', 'acc_alarm', 'awaiting_payment', 'pix', 'BRL', '10.00', '{}', ?, ?)`,
    )
      .bind(Date.now(), dueAt)
      .run();
    const clocks = env.CLOCK as DurableObjectNamespace<Clock>;
    await runInDurableObject(clocks.get(clocks.idFromName("alarm-test")), async (clock, state) => {
      const sooner = Date.now() + 3_600_000;
      await state.storage.setAlarm(sooner);
      await clock.alarm();
      expect(await state.storage.getAlarm()).toBe(sooner);
      await state.storage.deleteAlarm();
      await clock.alarm();
      expect(await state.storage.getAlarm()).toBe(dueAt);
      await state.storage.deleteAlarm();
    });
  });
});
