/** What a board's cycles add up to: its averages, its months, and the verdict on its spot. */
import { HOUR, mean, round } from "./battery-math";
import type { BatteryAverages, BatteryBoardReport, BatteryLive, BatteryMonth, BatteryNight, Cycle } from "./battery-report.types";

/** The firmware's readings move by a few mV between wakes; in the cell's flat middle 1 mV is ~0.5%. */
const NOISE_PCT = 2;

type Verdict = Pick<BatteryBoardReport, "verdict" | "note">;

/** The mean day and the mean night over every measured cycle; null with none measured. */
export function averages(cycles: Cycle[], nights: BatteryNight[]): BatteryAverages | null {
  if (!cycles.length) return null;
  return {
    dayGainPct: round(mean(cycles.map((cycle) => cycle.gain))),
    nightDrainPct: round(mean(cycles.map((cycle) => cycle.drain))),
    nightPctPerHour: round(mean(nights.map((night) => night.drainPct / night.hours)), 2),
    netPct: round(mean(cycles.map((cycle) => cycle.gain - cycle.drain))),
  };
}

/** The same averages month by month. */
export function monthly(cycles: Cycle[]): BatteryMonth[] {
  const byMonth = new Map<string, Cycle[]>();
  for (const cycle of cycles) byMonth.set(cycle.month, [...(byMonth.get(cycle.month) || []), cycle]);
  return [...byMonth.entries()].map(([month, inMonth]) => ({
    month, cycles: inMonth.length,
    dayGainPct: round(mean(inMonth.map((cycle) => cycle.gain))), nightDrainPct: round(mean(inMonth.map((cycle) => cycle.drain))),
    netPct: round(mean(inMonth.map((cycle) => cycle.gain - cycle.drain))), daysFull: inMonth.filter((cycle) => cycle.full).length,
  }));
}

/** When the board was last heard, when that is too long ago; 0 = it is not silent. Silent: the hub has not
 *  heard the board for three of its sleeps (or, when the hub restarted since and has not heard it yet, the
 *  history's last reading is half a day old). */
export function silentSince(live: BatteryLive | undefined, lastReadingAt: number, now: Date): number {
  const sleepMs = Math.max(live?.sleepS || 600, 600) * 1000;
  const heardAt = live?.batteryAt || lastReadingAt;
  const silent = heardAt > 0 && now.getTime() - heardAt > (live?.batteryAt ? 3 * sleepMs : 12 * HOUR);
  return silent ? heardAt : 0;
}

/** The verdict on a board's spot, and the sentence that says why. */
export function judge(cycles: Cycle[], avg: BatteryAverages | null, silentSinceMs: number): Verdict {
  if (silentSinceMs) {
    return { verdict: "silent", note: `Not heard since ${new Date(silentSinceMs).toISOString()}: the cell may be below its floor or the board lost its link.` };
  }
  if (!avg) {
    return { verdict: "learning", note: "No full day and night measured yet: the first comes after a day's dusk and the next dawn." };
  }
  const full = cycles.filter((cycle) => cycle.full).length;
  if (full * 2 >= cycles.length) {
    return { verdict: "ok", note: `The cell ended ${full} of ${cycles.length} days full: the spot has sun to spare.` };
  }
  if (avg.netPct < -NOISE_PCT) {
    const verdict = cycles.length >= 2 ? "short" : "watch";
    const note = `Each day's sun puts in ${avg.dayGainPct}% and each night takes ${avg.nightDrainPct}%: ${Math.abs(avg.netPct)}% short a day` +
      (verdict === "watch" ? " (one day measured; a cloudy day looks the same)." : `, over ${cycles.length} days.`);
    return { verdict, note };
  }
  return { verdict: "ok", note: `Each day's sun puts in ${avg.dayGainPct}% and each night takes ${avg.nightDrainPct}% (${cycles.length} days).` };
}
