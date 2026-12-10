/** When the scheduler should speak an agenda row. */
import type { TimerKind } from "./timers.types";

/** Local midnight of an instant (the box TZ — America/Mexico_City, no DST). */
function localMidnight(ms: number): Date {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date;
}

/**
 * When the scheduler should speak this row:
 *  - timer / reminder → at fire_at (remind_min is meaningless: the reminder IS the announcement);
 *  - timed event      → fire_at − remind_min; null remind_min = a silent calendar entry;
 *  - all-day event    → 08:00 local on the day (remind_min < 1 day) or 08:00 the day before (≥ 1 day),
 *                       since "15 minutes before midnight" is never what anyone means.
 */
/** The hours a reminder «cuando te vea» may be said in: from WHEN_SEEN_FROM (8) to WHEN_SEEN_UNTIL (21), the house's
 *  waking hours. Nobody chose a time for it, so it is never said in the night. */
export const WHEN_SEEN_FROM = Number(process.env.WHEN_SEEN_FROM ?? 8);
export const WHEN_SEEN_UNTIL = Number(process.env.WHEN_SEEN_UNTIL ?? 21);
function whenSeenFrom(day: Date): Date {
  const date = new Date(day);
  date.setHours(WHEN_SEEN_FROM, 0, 0, 0);
  return date;
}

export function computeNotifyAt(
  kind: TimerKind,
  fireAt: string | null,
  remindMin: number | null | undefined,
  allDay: boolean,
): string | null {
  if (!fireAt || kind === "stopwatch") return null;
  const fire = Date.parse(fireAt);
  if (Number.isNaN(fire)) return null;
  // A reminder with no hour («cuando te vea», David 2026-12-03) is due from the start of its day's waking hours; the
  // scheduler then holds it until its person is seen (scheduler.ts planDelivery).
  if (kind === "reminder" && allDay) return whenSeenFrom(localMidnight(fire)).toISOString();
  if (kind !== "event") return new Date(fire).toISOString();
  if (remindMin == null) return null;
  if (allDay) {
    const eight = whenSeenFrom(localMidnight(fire));
    if (remindMin >= 1440) eight.setDate(eight.getDate() - 1);
    return eight.toISOString();
  }
  return new Date(fire - Math.max(0, remindMin) * 60_000).toISOString();
}
