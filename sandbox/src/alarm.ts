/**
 * When the clock's alarm should ring for a wake-up at `at`: the time to set,
 * or null to keep the alarm as it is. An alarm only moves earlier, and never
 * into the past.
 *
 * While a cycle runs, the runtime reports no alarm, so a request that wakes
 * the clock then sets one; the cycle's own next time must not push it later.
 * A due alarm is not moved either: the runtime ends an alarm whose time
 * changed after it was dispatched with the outcome "canceled", and the work
 * it was set for waits for the later time.
 */
export function alarmTime(current: number | null, at: number, now: number): number | null {
  const target = Math.max(at, now);
  return current === null || target < current ? target : null;
}
