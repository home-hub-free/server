/** What `GET /battery-report` answers with (see battery-report.ts). */
import type { WakeWhy } from "./wake-want";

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

/** One resting reading of a board's cell. */
export interface Reading { time: number; mv: number }

/** One day's gain with the night after it. */
export interface Cycle { month: string; gain: number; drain: number; full: boolean }

export type BatteryAverages = NonNullable<BatteryBoardReport["avg"]>;
