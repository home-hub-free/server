/**
 * How each battery board lives on its sun (`GET /battery-report`): from the cell voltages the board
 * declares on every wake (`node_history` channel `battery_mv`, kept a year), what each day's sun put in
 * and what each night took out, and a flag on a board whose spot does not give it enough.
 *
 * Only resting readings are compared. In the sun the charger lifts the voltage it reads, so a day is
 * measured from the last reading before sunrise to the first one 45 minutes after sunset, and a night
 * from that one to the next day's last reading before sunrise. Sunrise and sunset come from the house's
 * place and the date (`sun.ts`), so the split follows the seasons. A day's gain is already net of what
 * the board used in the day; a cycle's net is that day's gain less the night after it.
 */
import { channelSeries, nodesWithChannel } from "../db/history.repo";
import { CELL_FLOOR_MV, CELL_FULL_MV, percentOf } from "./cell";
import { sunTimes } from "./sun";
import type { WakeWhy } from "./wake-want";

const HOUR = 3_600_000;
/** After sunset the panel still gives a little light and the cell settles: wait this long. */
const AFTER_SUNSET_MS = 45 * 60_000;
/** A board keeps a reading only when it changes, so a resting cell can hold one for hours. */
const MAX_READING_AGE_MS = 6 * HOUR;
const DUSK_WINDOW_MS = 3 * HOUR;
/** The firmware's readings move by a few mV between wakes; in the cell's flat middle 1 mV is ~0.5%. */
const NOISE_PCT = 2;

export interface BatteryLive { zone?: string; batteryAt: number; sleepS: number; wantS?: number; wantWhy?: WakeWhy }

export interface BatteryDay {
  date: string; sunrise: string; sunset: string;
  dawnMv: number | null; duskMv: number | null; peakMv: number | null;
  gainMv: number | null; gainPct: number | null;
  /** It ended the day at rest at 4.1 V or more: the charger stopped, the spot had sun to spare. */
  endedFull: boolean;
}

export interface BatteryNight { from: string; to: string; hours: number; drainMv: number; drainPct: number; pctPerHour: number }

export interface BatteryMonth { month: string; cycles: number; dayGainPct: number; nightDrainPct: number; netPct: number; daysFull: number }

export interface BatteryBoardReport {
  board: string; node: string; zone: string | null;
  now: { mv: number; pct: number; at: string } | null;
  /** How often the board wakes now, in seconds: what the hub wants (`wantS`, why in `wantWhy`, `power/wake-want.ts`)
   * or what its cell affords, whichever is longer; the board decides. */
  wakeS: number | null;
  wantS: number | null;
  wantWhy: WakeWhy | null;
  /** learning: no full day and night yet · ok · watch: one cycle came out short · short: the spot does not keep up · silent: the board stopped reporting. */
  verdict: "learning" | "ok" | "watch" | "short" | "silent";
  flag: boolean;
  note: string;
  cycles: number;
  avg: { dayGainPct: number; nightDrainPct: number; nightPctPerHour: number; netPct: number } | null;
  /** How long the charge it has now lasts with no sun at all, at the nights' measured drain. */
  daysWithoutSun: number | null;
  months: BatteryMonth[];
  days?: BatteryDay[];
  nights?: BatteryNight[];
}

const round = (value: number, decimals = 1) => Math.round(value * 10 ** decimals) / 10 ** decimals;
const mean = (xs: number[]) => xs.reduce((sum, value) => sum + value, 0) / xs.length;
const localDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** One board's year (or less) of resting readings, read day by day and night by night. */
export function boardReport(
  node: string,
  query: { days: number; now: Date; lat: number; lng: number; live?: BatteryLive; detail?: boolean },
): BatteryBoardReport {
  const from = new Date(query.now.getTime() - (query.days + 1) * 24 * HOUR);
  const readings = channelSeries(node, "battery_mv", from.toISOString(), query.now.toISOString())
    .map((row) => ({ time: Date.parse(row.ts), mv: Number(row.value) }))
    .filter((reading) => Number.isFinite(reading.time) && Number.isFinite(reading.mv) && reading.mv > 0);

  const valueAt = (time: number): number | null => {
    let found: { time: number; mv: number } | null = null;
    for (const reading of readings) { if (reading.time <= time) found = reading; else break; }
    return found && time - found.time <= MAX_READING_AGE_MS ? found.mv : null;
  };
  const firstAfter = (time: number): number | null => readings.find((reading) => reading.time >= time && reading.time <= time + DUSK_WINDOW_MS)?.mv ?? null;

  const days: BatteryDay[] = [];
  const nights: BatteryNight[] = [];
  const duskAt: number[] = [];
  for (let daysAgo = query.days; daysAgo >= 0; daysAgo--) {
    const day = new Date(query.now.getTime() - daysAgo * 24 * HOUR);
    const noon = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12);
    const sun = sunTimes(noon, query.lat, query.lng);
    if (!sun) continue;
    const rise = sun.rise.getTime();
    const set = sun.set.getTime();
    if (rise > query.now.getTime()) continue;
    const dusk = set + AFTER_SUNSET_MS <= query.now.getTime() ? firstAfter(set + AFTER_SUNSET_MS) : null;
    const dawn = valueAt(rise);
    const lit = readings.filter((reading) => reading.time >= rise && reading.time <= set).map((reading) => reading.mv);
    const peak = lit.length ? Math.max(...lit) : null;
    const complete = dawn !== null && dusk !== null;
    days.push({
      date: localDate(noon), sunrise: sun.rise.toISOString(), sunset: sun.set.toISOString(),
      dawnMv: dawn, duskMv: dusk, peakMv: peak,
      gainMv: complete ? dusk! - dawn! : null,
      gainPct: complete ? round(percentOf(dusk!) - percentOf(dawn!)) : null,
      endedFull: dusk !== null && dusk >= CELL_FULL_MV - 50,
    });
    duskAt.push(set + AFTER_SUNSET_MS);
  }

  // Night k runs from day k's dusk reading to day k+1's dawn reading.
  const cycleNet: { month: string; gain: number; drain: number; full: boolean }[] = [];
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
    if (day.gainPct !== null) cycleNet.push({ month: day.date.slice(0, 7), gain: day.gainPct, drain: drainPct, full: day.endedFull });
  }

  const last = readings[readings.length - 1];
  const now = last ? { mv: last.mv, pct: round(percentOf(last.mv)), at: new Date(last.time).toISOString() } : null;
  const avg = cycleNet.length
    ? {
        dayGainPct: round(mean(cycleNet.map((cycle) => cycle.gain))),
        nightDrainPct: round(mean(cycleNet.map((cycle) => cycle.drain))),
        nightPctPerHour: round(mean(nights.map((night) => night.drainPct / night.hours)), 2),
        netPct: round(mean(cycleNet.map((cycle) => cycle.gain - cycle.drain))),
      }
    : null;
  const perDay = avg ? Math.max(avg.nightPctPerHour, 0) * 24 : 0;
  const above = now ? Math.max(0, now.pct - percentOf(CELL_FLOOR_MV)) : 0;
  const daysWithoutSun = avg && now ? (perDay > 0 ? round(Math.min(above / perDay, 365)) : 365) : null;

  const monthMap = new Map<string, typeof cycleNet>();
  for (const cycle of cycleNet) monthMap.set(cycle.month, [...(monthMap.get(cycle.month) || []), cycle]);
  const months: BatteryMonth[] = [...monthMap.entries()].map(([month, cs]) => ({
    month, cycles: cs.length,
    dayGainPct: round(mean(cs.map((cycle) => cycle.gain))), nightDrainPct: round(mean(cs.map((cycle) => cycle.drain))),
    netPct: round(mean(cs.map((cycle) => cycle.gain - cycle.drain))), daysFull: cs.filter((cycle) => cycle.full).length,
  }));

  // Silent: the hub has not heard the board for three of its sleeps (or, when the hub restarted since
  // and has not heard it yet, the history's last reading is half a day old).
  const sleepMs = Math.max(query.live?.sleepS || 600, 600) * 1000;
  const heardAt = query.live?.batteryAt || (last ? last.time : 0);
  const silent = heardAt > 0 && query.now.getTime() - heardAt > (query.live?.batteryAt ? 3 * sleepMs : 12 * HOUR);
  const full = cycleNet.filter((cycle) => cycle.full).length;

  let verdict: BatteryBoardReport["verdict"];
  let note: string;
  if (silent) {
    verdict = "silent";
    note = `Not heard since ${new Date(heardAt).toISOString()}: the cell may be below its floor or the board lost its link.`;
  } else if (!avg) {
    verdict = "learning";
    note = "No full day and night measured yet: the first comes after a day's dusk and the next dawn.";
  } else if (full * 2 >= cycleNet.length) {
    verdict = "ok";
    note = `The cell ended ${full} of ${cycleNet.length} days full: the spot has sun to spare.`;
  } else if (avg.netPct < -NOISE_PCT) {
    verdict = cycleNet.length >= 2 ? "short" : "watch";
    note = `Each day's sun puts in ${avg.dayGainPct}% and each night takes ${avg.nightDrainPct}%: ${Math.abs(avg.netPct)}% short a day` +
      (verdict === "watch" ? " (one day measured; a cloudy day looks the same)." : `, over ${cycleNet.length} days.`);
  } else {
    verdict = "ok";
    note = `Each day's sun puts in ${avg.dayGainPct}% and each night takes ${avg.nightDrainPct}% (${cycleNet.length} days).`;
  }

  return {
    board: boardOf(node), node, zone: query.live?.zone ?? null, now, wakeS: query.live?.sleepS || null, wantS: query.live?.wantS ?? null, wantWhy: query.live?.wantWhy ?? null, verdict, flag: verdict === "short" || verdict === "silent",
    note, cycles: cycleNet.length, avg, daysWithoutSun, months,
    ...(query.detail ? { days: days.filter((day) => day.dawnMv !== null || day.duskMv !== null || day.peakMv !== null), nights } : {}),
  };
}

/** A sensor node declares one hub sensor per reading (`<mac>-climate`, `-motion`, `-presence`), each
 * carrying the same battery: report the board once. */
export function boardOf(node: string): string {
  const match = /^([0-9a-f]{12})-/i.exec(node);
  return match ? match[1] : node;
}

/** Every board that reported a battery in the window (or the one asked for), flagged first. */
export function batteryReport(query: {
  node?: string; days: number; now: Date; lat: number; lng: number; detail?: boolean;
  live: (node: string) => BatteryLive | undefined;
}): BatteryBoardReport[] {
  const from = new Date(query.now.getTime() - (query.days + 1) * 24 * HOUR).toISOString();
  const nodes = nodesWithChannel("battery_mv", from).sort();
  const picked = new Map<string, string>();
  for (const node of nodes) if (!picked.has(boardOf(node))) picked.set(boardOf(node), node);
  const wanted = query.node ? [...picked.entries()].filter(([board, node]) => board === boardOf(query.node!) || node === query.node) : [...picked.entries()];
  return wanted
    .map(([, node]) => boardReport(node, { ...query, live: query.live(node) }))
    .sort((first, second) => Number(second.flag) - Number(first.flag) || first.board.localeCompare(second.board));
}
