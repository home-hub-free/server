/**
 * A board's resting readings read day by day and night by night (see battery-report.ts for why only
 * resting readings are compared).
 */
import { channelSeries } from "../db/history.repo";
import { CELL_FULL_MV, percentOf } from "./cell";
import { sunTimes } from "./sun";
import { HOUR, localDate, round } from "./battery-math";
import type { BatteryDay, BatteryNight, Cycle, Reading } from "./battery-report.types";

/** After sunset the panel still gives a little light and the cell settles: wait this long. */
const AFTER_SUNSET_MS = 45 * 60_000;
/** A board keeps a reading only when it changes, so a resting cell can hold one for hours. */
const MAX_READING_AGE_MS = 6 * HOUR;
const DUSK_WINDOW_MS = 3 * HOUR;

interface Place { now: Date; lat: number; lng: number }

/** Every valid cell reading of a board in a window, oldest first. */
export function cellReadings(node: string, from: Date, to: Date): Reading[] {
  return channelSeries(node, "battery_mv", from.toISOString(), to.toISOString())
    .map((row) => ({ time: Date.parse(row.ts), mv: Number(row.value) }))
    .filter((reading) => Number.isFinite(reading.time) && Number.isFinite(reading.mv) && reading.mv > 0);
}

/** The reading the cell held at a moment: the last one before it, unless that one is too old. */
function valueAt(readings: Reading[], time: number): number | null {
  let found: Reading | null = null;
  for (const reading of readings) { if (reading.time <= time) found = reading; else break; }
  return found && time - found.time <= MAX_READING_AGE_MS ? found.mv : null;
}

/** The first reading within the dusk window after a moment. */
function firstAfter(readings: Reading[], time: number): number | null {
  return readings.find((reading) => reading.time >= time && reading.time <= time + DUSK_WINDOW_MS)?.mv ?? null;
}

/** One day: the cell at dawn, at dusk and at its peak, and what the sun put in. Null for a day with no
 *  sunrise or one that has not begun. `duskAt` is when the dusk reading is taken. */
function measureDay(readings: Reading[], day: Date, place: Place): { day: BatteryDay; duskAt: number } | null {
  const noon = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12);
  const sun = sunTimes(noon, place.lat, place.lng);
  if (!sun) return null;
  const rise = sun.rise.getTime();
  const set = sun.set.getTime();
  if (rise > place.now.getTime()) return null;
  const duskAt = set + AFTER_SUNSET_MS;
  const dusk = duskAt <= place.now.getTime() ? firstAfter(readings, duskAt) : null;
  const dawn = valueAt(readings, rise);
  const lit = readings.filter((reading) => reading.time >= rise && reading.time <= set).map((reading) => reading.mv);
  const complete = dawn !== null && dusk !== null;
  return {
    duskAt,
    day: {
      date: localDate(noon), sunrise: sun.rise.toISOString(), sunset: sun.set.toISOString(),
      dawnMv: dawn, duskMv: dusk, peakMv: lit.length ? Math.max(...lit) : null,
      gainMv: complete ? dusk! - dawn! : null,
      gainPct: complete ? round(percentOf(dusk!) - percentOf(dawn!)) : null,
      endedFull: dusk !== null && dusk >= CELL_FULL_MV - 50,
    },
  };
}

/** Every day of the window, oldest first, with the moment each day's dusk reading is taken. */
export function measureDays(readings: Reading[], windowDays: number, place: Place): { days: BatteryDay[]; duskAt: number[] } {
  const days: BatteryDay[] = [];
  const duskAt: number[] = [];
  for (let daysAgo = windowDays; daysAgo >= 0; daysAgo--) {
    const measured = measureDay(readings, new Date(place.now.getTime() - daysAgo * 24 * HOUR), place);
    if (!measured) continue;
    days.push(measured.day);
    duskAt.push(measured.duskAt);
  }
  return { days, duskAt };
}

/** Every night between two measured days, and each day's gain with the night after it.
 *  Night k runs from day k's dusk reading to day k+1's dawn reading. */
export function measureNights(days: BatteryDay[], duskAt: number[]): { nights: BatteryNight[]; cycles: Cycle[] } {
  const nights: BatteryNight[] = [];
  const cycles: Cycle[] = [];
  for (let index = 0; index + 1 < days.length; index++) {
    const day = days[index];
    const nextDay = days[index + 1];
    if (day.duskMv === null || nextDay.dawnMv === null) continue;
    const hours = (Date.parse(nextDay.sunrise) - duskAt[index]) / HOUR;
    const drainPct = percentOf(day.duskMv) - percentOf(nextDay.dawnMv);
    nights.push({
      from: new Date(duskAt[index]).toISOString(), to: nextDay.sunrise, hours: round(hours),
      drainMv: day.duskMv - nextDay.dawnMv, drainPct: round(drainPct), pctPerHour: round(drainPct / hours, 2),
    });
    if (day.gainPct !== null) cycles.push({ month: day.date.slice(0, 7), gain: day.gainPct, drain: drainPct, full: day.endedFull });
  }
  return { nights, cycles };
}
