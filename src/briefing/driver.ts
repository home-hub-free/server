/**
 * Morning-brief driver (docs/BRIEFING_ROUTINE.md) — the always-on, presence-anchored trigger.
 * First charter-governed feature: a seeded default (PHILOSOPHY.md §2) that stays answerable to
 * observation via per-user prefs (`prefs.brief`), never a learned pattern the person must earn.
 *
 * Each tick, for every household member with the brief enabled who hasn't been evaluated today:
 *  - inside their morning window + seen in a visible zone as a CONFIDENT household identity →
 *    assemble (calendar today + weather) and announce in that zone — count-only when the room
 *    is shared (§3.4: never read titles to a room with other people in it);
 *  - window closed and never seen → the brief drops to the quiet surface (a logged note), never
 *    spoken to an empty house.
 *
 * The trigger is FIRST presence: one evaluation latches the person for the day (persisted in
 * kv_config so a hub restart mid-morning doesn't re-brief), even when the calendar was empty —
 * no re-polling all morning, no retro-brief for events added later. Only an assembly FAILURE
 * (calendar read failed) leaves the person unlatched so the next tick retries.
 *
 * Governance: the brief's window + once-per-day latch + calendar self-gate are its governance.
 *
 * Mirrors timers/scheduler.ts: pure decision helpers (clock/rooms/prefs injected) + an interval.
 */
import { liveRooms } from "../ambient/live-rooms";
import type { RoomDigest } from "../ambient/room-digest";
import { usersRepo, PublicUser } from "../db/users.repo";
import { ConfigRepo } from "../db/config.repo";
import { log, EVENT_TYPES } from "../logger";
import type { Announce } from "../timers/scheduler";
import { assembleBrief, buildBriefText, defaultFetchers, BriefFetchers } from "./assemble";

/** Per-user brief prefs, stored under `prefs.brief` on the hub `users` row — tuning never needs
 *  a deploy (§3.5). All optional; the shipped default is ON with the 05:00–11:00 window. */
export interface BriefPrefs {
  enabled?: boolean;
  /** "HH:MM" overrides for the morning window. */
  windowStart?: string;
  windowEnd?: string;
  /** Preferred depth when the room is private; a shared room always degrades to "count". */
  depth?: "full" | "count";
  /** T0 (VISION_CONTEXT_TIERS_PLAN §2): minimum seconds in the room before the brief may
   *  land — the "rushing past" fix. Only applies when the camera reports dwell. */
  briefMinDwellS?: number;
}

// Minimum confidence for a vision identity.
const IDENTITY_CONFIDENCE_MIN = Number(process.env.BRIEF_IDENTITY_CONF_MIN ?? 0.6);
const WINDOW_START = process.env.BRIEF_WINDOW_START ?? "05:00";
const WINDOW_END = process.env.BRIEF_WINDOW_END ?? "11:00";
const MIN_DWELL_S = Number(process.env.BRIEF_MIN_DWELL_S ?? 45);

// One kv_config key holding { [userId]: "YYYY-MM-DD" } — the per-person daily latch (§3.6).
const LATCH_KEY = "briefingLatch";
const configRepo = new ConfigRepo();

export interface LatchStore {
  get(userId: string): string | undefined;
  set(userId: string, date: string): void;
}

const defaultLatch: LatchStore = {
  get(userId) {
    const all = configRepo.get(LATCH_KEY) ?? {};
    return all[userId];
  },
  set(userId, date) {
    const all = configRepo.get(LATCH_KEY) ?? {};
    all[userId] = date;
    configRepo.set(LATCH_KEY, all);
  },
};

/** Local calendar-day key ("2026-07-02") — latch granularity and the calendar `from` param. */
export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** "HH:MM" → minutes-of-day, or null when malformed. */
function parseHM(text: string | undefined): number | null {
  if (!text) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const min = Number(match[2]);
  if (hour > 23 || min > 59) return null;
  return hour * 60 + min;
}

function windowFor(prefs: BriefPrefs): { start: number; end: number } {
  return {
    start: parseHM(prefs.windowStart) ?? parseHM(WINDOW_START) ?? 5 * 60,
    end: parseHM(prefs.windowEnd) ?? parseHM(WINDOW_END) ?? 11 * 60,
  };
}

/** Where a user is right now per the fused world-model — but unlike the scheduler's personZone,
 *  gated on a CONFIDENT household identity (§3.6: an unknown/low-confidence face at breakfast
 *  gets nothing). `shared` marks a room with anyone else in it (the §3.4 privacy degrade).
 *  Carries the T0 activity snapshot (zone activity + the person's own dwell) for the
 *  defer-while-passing gate + decision logging (VISION_CONTEXT_TIERS_PLAN §2). */
export function confidentZone(
  rooms: Record<string, RoomDigest>,
  user: Pick<PublicUser, "id" | "displayName">,
): { zone: string; shared: boolean; activity?: string; dwellS?: number } | undefined {
  const id = user.id.toLowerCase();
  const name = user.displayName.trim().toLowerCase();
  for (const room of Object.values(rooms)) {
    for (const person of room.people ?? []) {
      const match =
        (person.id && person.id.toLowerCase() === id) ||
        (person.name && person.name.trim().toLowerCase() === name);
      if (!match) continue;
      if (person.cls !== "household" || (person.confidence ?? 0) < IDENTITY_CONFIDENCE_MIN) continue;
      const count = room.count ?? room.people?.length ?? 1;
      return {
        zone: room.zone,
        shared: count > 1,
        ...(room.activity ? { activity: room.activity } : {}),
        ...(person.dwellS !== undefined ? { dwellS: person.dwellS } : {}),
      };
    }
  }
  return undefined;
}

export type BriefDecision =
  | { action: "deliver"; zone: string; shared: boolean; activity?: string; dwellS?: number }
  // T0 defer-while-passing (§2): seen, but rushing past / not settled long enough. NO
  // day-latch — the next tick re-evaluates until the window closes ("quiet" then).
  | { action: "defer"; zone: string; activity?: string; dwellS?: number }
  | { action: "quiet" } // window closed, never seen → quiet surface
  | { action: "wait" } // window not open yet, or open but the person isn't visible yet
  | { action: "skip"; reason: string };

/** Pure per-user decision for one tick. The latch value is today's evaluation marker. */
export function decideBrief(
  user: PublicUser,
  rooms: Record<string, RoomDigest>,
  now: Date,
  latchedDate: string | undefined,
): BriefDecision {
  const prefs = (user.prefs?.brief ?? {}) as BriefPrefs;
  if (prefs.enabled === false) return { action: "skip", reason: "disabled" };
  if (latchedDate === localDateKey(now)) return { action: "skip", reason: "latched" };
  const { start, end } = windowFor(prefs);
  const minutes = now.getHours() * 60 + now.getMinutes();
  if (minutes < start) return { action: "wait" };
  if (minutes > end) return { action: "quiet" };
  const seen = confidentZone(rooms, user);
  if (!seen) return { action: "wait" };
  // T0 gate (§2): "first confident sighting" was exactly the rushing-past failure. While
  // the zone reads `passing`, or the person hasn't dwelled briefMinDwellS yet, DEFER —
  // deliver only once they're actually settled in. Zones without dwell data (no camera
  // activity fields yet) keep the old first-sighting behavior.
  const minDwell = typeof prefs.briefMinDwellS === "number" ? prefs.briefMinDwellS : MIN_DWELL_S;
  const passing = seen.activity?.startsWith("passing") === true;
  const tooFresh = seen.dwellS !== undefined && seen.dwellS < minDwell;
  if (passing || tooFresh) {
    return { action: "defer", zone: seen.zone, activity: seen.activity, dwellS: seen.dwellS };
  }
  return { action: "deliver", zone: seen.zone, shared: seen.shared, activity: seen.activity, dwellS: seen.dwellS };
}

export interface BriefTickDeps {
  users(): PublicUser[];
  rooms(): Record<string, RoomDigest>;
  announce: Announce;
  /** The undeliverable-brief fallback (§3.4): a quiet, never-spoken surface. */
  quietNote(user: PublicUser, text: string): void;
  fetchers: BriefFetchers;
  latch: LatchStore;
}

type BriefFacts = NonNullable<Awaited<ReturnType<typeof assembleBrief>>>;

/** The day's brief for a member, said in their room or left as a quiet note when they were never seen. */
function deliverBrief(user: PublicUser, facts: BriefFacts, decision: BriefDecision, deps: BriefTickDeps): void {
  if (decision.action !== "deliver") {
    try {
      deps.quietNote(user, buildBriefText(user.displayName, facts, "full"));
    } catch {}
    return;
  }
  const prefs = (user.prefs?.brief ?? {}) as BriefPrefs;
  const depth = decision.shared ? "count" : prefs.depth === "count" ? "count" : "full";
  // §2 acceptance: the deliver log carries the activity snapshot the gate saw.
  log(EVENT_TYPES.info, [
    `[brief] deliver for ${user.id} @${decision.zone}`,
    `activity=${decision.activity ?? "n/a"} dwellS=${decision.dwellS ?? "n/a"} depth=${depth}`,
  ]);
  try {
    deps.announce(buildBriefText(user.displayName, facts, depth), decision.zone);
  } catch {
    // A failing speaker must not wedge the tick; the latch still applies (a brief
    // that errored at the speaker is not worth re-firing into the same broken sink).
  }
}

/** One member's pass. Returns true when their brief is settled for today (said, kept quiet, or nothing to say). */
async function briefMember(user: PublicUser, decision: BriefDecision, today: string, deps: BriefTickDeps): Promise<boolean> {
  if (decision.action === "skip" || decision.action === "wait") return false;
  if (decision.action === "defer") {
    // §2 acceptance: log every defer with the activity snapshot; NO latch — re-evaluated
    // next tick until they settle or the window closes.
    log(EVENT_TYPES.info, [
      `[brief] defer for ${user.id} @${decision.zone}`,
      `activity=${decision.activity ?? "n/a"} dwellS=${decision.dwellS ?? "n/a"}`,
    ]);
    return false;
  }
  let facts;
  try {
    facts = await assembleBrief(user.id, today, deps.fetchers);
  } catch (err: any) {
    // calendar read failed — leave unlatched; the next tick retries.
    log(EVENT_TYPES.error, [`[brief] assembly failed for ${user.id}:`, err?.message ?? String(err)]);
    return false;
  }
  // null = no personal calendar linked; [] = nothing today (the self-gate). Both latch silently.
  if (facts && facts.events.length > 0) deliverBrief(user, facts, decision, deps);
  return true;
}

/** One scheduler pass over every household member. Exposed (with deps injected) for tests. */
export async function runBriefTick(now: Date, deps: BriefTickDeps): Promise<void> {
  const today = localDateKey(now);
  let rooms: Record<string, RoomDigest> | undefined; // lazy — only resolved when someone needs it
  for (const user of deps.users()) {
    const decision = decideBrief(user, (rooms ??= deps.rooms()), now, deps.latch.get(user.id));
    if (await briefMember(user, decision, today, deps)) deps.latch.set(user.id, today);
  }
}

/** Default quiet surface: a logged note, same contract as the scheduler's (never spoken). */
function defaultQuietNote(user: PublicUser, text: string): void {
  log(EVENT_TYPES.info, [`[brief] ${user.id} never seen in a visible zone this morning; kept quiet:`, text]);
}

/** Speak through the hub's zone-aware announce sink — lazily required so tests/CLIs needn't load
 *  play-sound (same pattern as the timer scheduler's defaultAnnounce). */
function defaultAnnounce(text: string, zone?: string | null): void {
  const { announcer } = require("../announce/announcer");
  announcer.say(text, true, zone ?? undefined).catch(() => {});
}

let handle: NodeJS.Timeout | null = null;
let ticking = false;

/** Start the periodic tick (presence within a 6-hour window doesn't need sub-minute latency). */
export function initBriefing(intervalMs = 60_000): void {
  if (handle) return;
  const deps: BriefTickDeps = {
    users: () => usersRepo.list(),
    rooms: () => liveRooms(),
    announce: defaultAnnounce,
    quietNote: defaultQuietNote,
    fetchers: defaultFetchers,
    latch: defaultLatch,
  };
  handle = setInterval(() => {
    if (ticking) return; // a slow calendar call must not stack ticks
    ticking = true;
    runBriefTick(new Date(), deps)
      .catch(() => {}) // never let a tick error kill the interval
      .finally(() => {
        ticking = false;
      });
  }, intervalMs);
  handle.unref?.();
}

export function stopBriefing(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}
