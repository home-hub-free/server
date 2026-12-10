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
import { nodesWithChannel } from "../db/history.repo";
import { CELL_FLOOR_MV, percentOf } from "./cell";
import { HOUR, round } from "./battery-math";
import { cellReadings, measureDays, measureNights } from "./battery-days";
import { averages, judge, monthly, silentSince } from "./battery-verdict";
import type { BatteryAverages, BatteryBoardReport, BatteryLive, Reading } from "./battery-report.types";

export type { BatteryBoardReport, BatteryDay, BatteryLive, BatteryMonth, BatteryNight } from "./battery-report.types";

/** The cell as it is now: the last reading. */
function cellNow(last: Reading | undefined): BatteryBoardReport["now"] {
  return last ? { mv: last.mv, pct: round(percentOf(last.mv)), at: new Date(last.time).toISOString() } : null;
}

/** How long the charge it has now lasts with no sun at all, at the nights' measured drain. */
function daysWithoutSun(avg: BatteryAverages | null, now: BatteryBoardReport["now"]): number | null {
  if (!avg || !now) return null;
  const perDay = Math.max(avg.nightPctPerHour, 0) * 24;
  const above = Math.max(0, now.pct - percentOf(CELL_FLOOR_MV));
  return perDay > 0 ? round(Math.min(above / perDay, 365)) : 365;
}

/** One board's year (or less) of resting readings, read day by day and night by night. */
export function boardReport(
  node: string,
  query: { days: number; now: Date; lat: number; lng: number; live?: BatteryLive; detail?: boolean },
): BatteryBoardReport {
  const from = new Date(query.now.getTime() - (query.days + 1) * 24 * HOUR);
  const readings = cellReadings(node, from, query.now);
  const { days, duskAt } = measureDays(readings, query.days, query);
  const { nights, cycles } = measureNights(days, duskAt);

  const last = readings[readings.length - 1];
  const now = cellNow(last);
  const avg = averages(cycles, nights);
  const { verdict, note } = judge(cycles, avg, silentSince(query.live, last ? last.time : 0, query.now));

  return {
    board: boardOf(node), node, zone: query.live?.zone ?? null, now,
    wakeS: query.live?.sleepS || null, wantS: query.live?.wantS ?? null, wantWhy: query.live?.wantWhy ?? null,
    verdict, flag: verdict === "short" || verdict === "silent",
    note, cycles: cycles.length, avg, daysWithoutSun: daysWithoutSun(avg, now), months: monthly(cycles),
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
