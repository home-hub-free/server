/**
 * How often the hub wants a battery sensor's readings: `wakeWant` (seconds) on the
 * sensor's declare response. The board wakes at that or at what its cell can afford,
 * whichever is longer (devices sensor-node `src/power.h`), so this is a wish, never a
 * cost the board can't pay.
 *
 * What a reading is for decides how often it is wanted:
 *  - `running`: a rule reads the sensor (its trigger, or a condition of one of its
 *    arms) and something that rule drives is on now (a cooler, a heater, a fan): the
 *    readings steer it, and other rules may read the room it is changing.
 *  - `wired`: a rule reads it, and nothing it drives is on: a reading has to be fresh
 *    enough to start it in time.
 *  - `free`: no rule reads it: only people and Catalina look, and a room's air changes
 *    slowly.
 * Any rule and any device, not cooling alone: "on" is the target channel's own value.
 */
import type { Effect } from "../automation/effect.model";
import { channelValue, type ChannelSpec } from "../clients/channels";

export const WAKE_WANT_S = { running: 120, wired: 600, free: 1800 } as const;
export type WakeWhy = keyof typeof WAKE_WANT_S;

export interface WantTarget {
  category?: string;
  value: unknown;
  channels?: ChannelSpec[];
}

const isOn = (v: unknown): boolean => (typeof v === "number" ? v > 0 : v === true);

/** Does this rule read the sensor? Its trigger, or a sensor/state condition of an arm. */
function reads(effect: Effect, sensorId: string): boolean {
  if (effect.trigger.source === "sensor" && effect.trigger.nodeId === sensorId) return true;
  return effect.arms.some((arm) =>
    arm.when.some((c) => (c.kind === "sensor" || c.kind === "state") && c.nodeId === sensorId),
  );
}

export function wakeWant(
  sensorId: string,
  effects: Effect[],
  target: (nodeId: string) => WantTarget | undefined,
): { s: number; why: WakeWhy } {
  const readers = effects.filter((e) => e.enabled && !e.firedAt && reads(e, sensorId));
  if (!readers.length) return { s: WAKE_WANT_S.free, why: "free" };
  const running = readers.some((e) =>
    e.arms.some(({ set }) => {
      const t = target(set.nodeId);
      return t !== undefined && isOn(channelValue(t.category, set.channel, t.value, t.channels));
    }),
  );
  const why: WakeWhy = running ? "running" : "wired";
  return { s: WAKE_WANT_S[why], why };
}
