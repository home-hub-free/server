/** What the home driver keeps between two readings of the house, and the waits it works with. */
import type { House, Where } from "./home";

export const TICK_MS = 20_000;
/** A sleeping phone may miss the first packet: a second one follows, and the table is read once the kernel has asked. */
export const SECOND_KNOCK_MS = 3_000;
export const READ_AFTER_MS = 9_000;
/** A phone that stays silent may have been given another address: the whole network is knocked this often. */
export const SWEEP_MS = 5 * 60_000;
/** A silence this long is written to the record. */
export const GAP_AFTER_MS = 60_000;
/** Silent this long while its person keeps being seen inside: the phone's address changed, pair it again. */
export const REPAIR_AFTER_MS = 3 * 86_400_000;
export const KEEP_GAPS_MS = 60 * 86_400_000;
/** The key the kept state is stored under in the house settings. */
export const CONFIG_KEY = "home";

export interface MemberState { where: Where; since: number; returnedAt: number; namedAt: number }
export interface Kept { members: Record<string, MemberState>; house: House; houseSince: number; stays: { who: string; since: number } | null; sensedAt: number }

const emptyKept = (): Kept => ({ members: {}, house: "unknown", houseSince: 0, stays: null, sensedAt: 0 });

export const homeState = {
  kept: emptyKept(),
  /** When the hub began watching (epoch ms); 0 = it is not watching. */
  startedAt: 0,
  lastSweep: 0,
  /** When each phone's answer was last written to the database (epoch ms). */
  lastWrite: new Map<string, number>(),
  /** Each phone's last answer, epoch ms: the database copy is written at most once a minute. */
  answered: new Map<string, number>(),
};

/** Forget everything (a test starts clean). */
export function resetHomeState(): void {
  homeState.kept = emptyKept();
  homeState.startedAt = 0;
  homeState.lastSweep = 0;
  homeState.lastWrite.clear();
  homeState.answered.clear();
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const epochMs = (stamp: string | null | undefined) => (stamp ? Date.parse(stamp) || 0 : 0);
export const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();
