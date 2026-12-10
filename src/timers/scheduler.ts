import { TimersRepo, actionsOf } from "../db/timers.repo";
import { TimerRow, TimerAction } from "../db/timers.types";
import { WHEN_SEEN_FROM, WHEN_SEEN_UNTIL } from "../db/timers-notify";
import { liveRooms } from "../ambient/live-rooms";
import { awayNow } from "../home/home-now";
import type { RoomDigest } from "../ambient/room-digest";
import { log, EVENT_TYPES } from "../logger";
import { nextOccurrence, parseRecurrence } from "./recurrence";
import { eventAnnouncement } from "./agenda";
import { notifyAgendaChanged } from "./agenda-events";

/**
 * Timer scheduler — the always-on driver behind user timers/reminders.
 *
 * The reader is event-driven (no internal cron), so a timer set "in ten minutes"
 * has to be fired by something that is always running: the hub. Each tick we pull the
 * timers whose `fire_at` has arrived and announce their message through the injected
 * `announce` sink (in production, the house speaker).
 *
 * PERSON-TARGETED reminders (PERCEPTION_TO_AGENT_PLAN §3.5) are LATE-BOUND: a reminder set
 * "for Ana" at 3pm is delivered to whatever room Ana is in when it fires at 6pm — resolved
 * here, at fire time, from the fused world-model (live-rooms.ts). If Ana isn't reachable we
 * HOLD it (never broadcast a personal line to an empty house) until a bounded window lapses,
 * then drop it to a quiet surface.
 *
 * `fireDue`, `planDelivery`, `personZone` and `resolveFireAt` are pure (clock + repo + rooms
 * + sinks injected) so the firing logic and time math are unit-testable without an interval.
 */
export type Announce = (text: string, zone?: string | null) => void;
/** Fallback for an undeliverable personal line — a quiet, non-spoken surface (logged note today; a
 *  dashboard/phone-note store can replace it). The contract is "never speak it to the wrong room / an
 *  empty house". */
export type QuietSurface = (timer: TimerRow) => void;
/** Says a reminder to a person in the room where they are, with the house's manners (the listen service). */
export type Remind = (text: string, zone: string, person: string) => void;
/** Performs one deferred device write when its row fires; injectable for tests. */
export type Actuate = (action: TimerAction, timer: TimerRow) => void;

// How long a person-targeted reminder is HELD waiting for its target to become reachable before it falls
// back to the quiet surface. Bounded so a reminder for someone who never comes home doesn't linger forever.
const HOLD_WINDOW_MS = Number(process.env.REMINDER_HOLD_WINDOW_MS ?? 30 * 60 * 1000); // 30m

const sharedRepo = new TimersRepo();

/** The zone a target person is currently in, per the fused world-model — matched by id OR display name
 *  (the reader tags a reminder with whichever it knows). undefined when they aren't seen in any zone. */
/** `for_person` for a reminder to the household («recuérdanos», David 2026-12-03): said to the first member seen. */
export const HOUSEHOLD = "casa";

/** Where the reminder's person is now, and who that is: for HOUSEHOLD, the first member seen (not a guest). */
export function personSeen(rooms: Record<string, RoomDigest>, target: string): { zone: string; person: string } | undefined {
  if (target.trim().toLowerCase() === HOUSEHOLD) {
    for (const room of Object.values(rooms)) for (const person of room.people ?? []) if (person.id && !person.id.startsWith("guest:")) return { zone: room.zone, person: person.id };
    return undefined;
  }
  const zone = personZone(rooms, target);
  return zone ? { zone, person: target } : undefined;
}

export function personZone(rooms: Record<string, RoomDigest>, target: string): string | undefined {
  const wanted = target.trim().toLowerCase();
  if (!wanted) return undefined;
  for (const room of Object.values(rooms)) {
    for (const person of room.people ?? []) {
      if ((person.id && person.id.toLowerCase() === wanted) || (person.name && person.name.trim().toLowerCase() === wanted)) return room.zone;
    }
  }
  return undefined;
}

export type DeliveryPlan =
  | { action: "announce"; zone: string | null; person?: string }
  | { action: "hold"; reason: string }
  | { action: "quiet-surface"; reason: string };

/** Decide how a due timer/reminder is delivered. A general timer announces to its stored zone (or
 *  house-wide). A PERSON-TARGETED reminder late-binds to wherever the person is now; if unreachable it
 *  HOLDS within a bounded window (don't blurt to an empty house), then quiet-surfaces. Pure. */
export function planDelivery(timer: TimerRow, rooms: Record<string, RoomDigest>, now: Date, away: (person: string) => boolean = () => false): DeliveryPlan {
  if (!timer.for_person) return { action: "announce", zone: timer.zone };
  // An entry for a person with no hour («cuando te vea», David 2026-12-03): said the first time its person is seen in the
  // house's waking hours, however many days that takes. It is never dropped to the quiet surface. One calendar (David,
  // 2026-12-04): the same for an all-day calendar entry for a person as for the reminders stored before it.
  if ((timer.kind === "reminder" || timer.kind === "event") && timer.all_day === 1) {
    const awake = now.getHours() >= WHEN_SEEN_FROM && now.getHours() < WHEN_SEEN_UNTIL;
    const seen = awake ? personSeen(rooms, timer.for_person) : undefined;
    return seen ? { action: "announce", ...seen } : { action: "hold", reason: awake ? `${timer.for_person} not seen yet` : "outside waking hours" };
  }
  const seen = personSeen(rooms, timer.for_person);
  if (seen) return { action: "announce", ...seen };
  // Known to be out of the house (home/driver.ts): the line waits for them to walk in, however long that takes.
  if (away(timer.for_person)) return { action: "hold", reason: `${timer.for_person} is out` };
  const fireAtMs = timer.fire_at ? Date.parse(timer.fire_at) : now.getTime();
  const waited = now.getTime() - (Number.isNaN(fireAtMs) ? now.getTime() : fireAtMs);
  return waited < HOLD_WINDOW_MS
    ? { action: "hold", reason: `${timer.for_person} not reachable` }
    : { action: "quiet-surface", reason: `${timer.for_person} not reachable after hold window` };
}

interface FireOptions { rooms?: Record<string, RoomDigest>; quietSurface?: QuietSurface; actuate?: Actuate; remind?: Remind; away?: (person: string) => boolean }

/** A deferred command («apaga la luz en diez minutos») performs its device writes now, each one isolated. */
function runActions(timer: TimerRow, actuate: Actuate): void {
  for (const action of actionsOf(timer)) {
    try {
      actuate(action, timer);
    } catch (error) {
      log(EVENT_TYPES.error, [`Timer ${timer.id}: action on ${action.id} failed: ${(error as Error)?.message ?? error}`]);
    }
  }
}

/** What a due row says, if anything. LOCAL_AGENDA: an event with no explicit message speaks its deterministic
 *  reminder line; an entry that changes devices and has no words of its own changes them in silence
 *  («apaga el aire a las 11»). */
function lineOf(timer: TimerRow, now: Date): string | null {
  const silent = actionsOf(timer).length > 0;
  return timer.message ?? (timer.kind === "event" && !silent ? eventAnnouncement(timer, now) : null);
}

/** Says a due row's line where its plan sends it. */
function sayLine(line: string, timer: TimerRow, plan: DeliveryPlan, announce: Announce, opts: FireOptions): void {
  try {
    // A line for a person, in the room where they are, goes with the house's manners (attention first when
    // the room is talking); a timer and a line for the whole house just speak.
    if (plan.action === "announce" && timer.for_person && plan.zone && opts.remind) opts.remind(line, plan.zone, plan.person ?? timer.for_person);
    else if (plan.action === "announce") announce(line, plan.zone);
    else (opts.quietSurface ?? defaultQuietSurface)({ ...timer, message: line }); // undeliverable personal line → quiet surface, never broadcast
  } catch {
    // A failing speaker/surface must not wedge the tick or re-fire the timer.
  }
}

/** Fire every due timer/reminder at `now`. General timers announce immediately; person-targeted reminders
 *  route to the target's current zone, hold while they're away, or quiet-surface once the window lapses.
 *  Held reminders stay pending (re-evaluated next tick); fired/quiet-surfaced ones are marked fired. */
export function fireDue(now: Date, announce: Announce, repo: TimersRepo = sharedRepo, opts: FireOptions = {}): TimerRow[] {
  let rooms = opts.rooms; // resolved lazily — only person-targeted reminders need the world-model
  const getRooms = (): Record<string, RoomDigest> => (rooms ??= liveRooms(now.getTime()));

  const fired: TimerRow[] = [];
  for (const timer of repo.due(now.toISOString())) {
    const plan: DeliveryPlan = timer.for_person
      ? planDelivery(timer, getRooms(), now, opts.away ?? awayNow)
      : { action: "announce", zone: timer.zone };
    if (plan.action === "hold") continue; // leave pending; the next tick re-checks reachability
    runActions(timer, opts.actuate ?? defaultActuate);
    const line = lineOf(timer, now);
    if (line) sayLine(line, timer, plan, announce, opts);
    // A recurring row re-arms onto its next occurrence instead of retiring (LOCAL_AGENDA).
    const advanced = advanceRecurring(timer, now, repo);
    if (!advanced) repo.markFired(timer.id);
    fired.push(timer);
  }
  if (fired.length) notifyAgendaChanged({ reason: "fire" });
  return fired;
}

/** Move a recurring row to its next occurrence after `now` (preserving the event's duration). Returns
 *  false for a one-shot (or a rule that can't advance), so the caller retires it. */
function advanceRecurring(timer: TimerRow, now: Date, repo: TimersRepo): boolean {
  const rule = parseRecurrence(timer.recurrence);
  if (!rule || !timer.fire_at) return false;
  const anchorMs = Date.parse(timer.fire_at);
  if (Number.isNaN(anchorMs)) return false;
  // "after" is the later of now and the current occurrence, so an event announced 30 min early
  // doesn't re-arm onto the same start it just announced.
  const after = new Date(Math.max(now.getTime(), anchorMs));
  const next = nextOccurrence(new Date(anchorMs), rule, after);
  if (!next) return false;
  const duration = timer.end_at ? Math.max(0, Date.parse(timer.end_at) - anchorMs) : null;
  repo.advance(timer.id, next.toISOString(), duration == null ? null : new Date(next.getTime() + duration).toISOString());
  return true;
}

/** Default quiet surface: a logged note (never spoken). Replace with a dashboard/phone-note store later. */
function defaultQuietSurface(timer: TimerRow): void {
  log(EVENT_TYPES.info, [`reminder for ${timer.for_person} held out (not reachable); kept quiet:`, timer.message ?? ""]);
}

/**
 * Compute an ISO fire time from the caller's loose inputs:
 *   - seconds / minutes → relative to `now`;
 *   - at "HH:MM"        → the next occurrence of that clock time (today, or tomorrow if passed);
 *   - at ISO8601        → used verbatim.
 * Returns null when nothing usable was given.
 */
export function resolveFireAt(
  now: Date,
  opts: { seconds?: number; minutes?: number; at?: string },
): string | null {
  if (typeof opts.seconds === "number" && opts.seconds > 0) {
    return new Date(now.getTime() + opts.seconds * 1000).toISOString();
  }
  if (typeof opts.minutes === "number" && opts.minutes > 0) {
    return new Date(now.getTime() + opts.minutes * 60_000).toISOString();
  }
  if (opts.at && opts.at.trim()) {
    const at = opts.at.trim();
    const hm = /^(\d{1,2}):(\d{2})$/.exec(at);
    if (hm) {
      const hour = Number(hm[1]);
      const minute = Number(hm[2]);
      if (hour > 23 || minute > 59) return null;
      const fire = new Date(now);
      fire.setHours(hour, minute, 0, 0);
      if (fire.getTime() <= now.getTime()) fire.setDate(fire.getDate() + 1);
      return fire.toISOString();
    }
    const parsed = Date.parse(at);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

let handle: NodeJS.Timeout | null = null;

/** Start the periodic tick. `announce` defaults to the house speaker; injectable for tests. */
export function initTimers(announce?: Announce, intervalMs = 5000): void {
  if (handle) return;
  const sink = announce ?? defaultAnnounce;
  handle = setInterval(() => {
    try {
      fireDue(new Date(), sink, undefined, announce ? {} : { remind: defaultRemind });
    } catch {
      // never let a tick error kill the interval
    }
  }, intervalMs);
  // Don't keep the event loop alive solely for the tick.
  handle.unref?.();
}

export function stopTimers(): void {
  if (handle) {
    clearInterval(handle);
    handle = null;
  }
}

/** Speak through the hub's announcement sink — lazily required so tests/CLIs needn't load play-sound. Honors
 *  the `zone` (it routes to that zone's satellite when one is configured, else the box — see
 *  the announcer's say()). */
/** Real write: the same door as a spoken command relayed by the reader — bypasses + latches the manual
 *  lock (a human asked for it, just earlier); a `setting` channel stays a setpoint (decideWritePolicy). */
export function defaultActuate(action: TimerAction, timer: Pick<TimerRow, "id">): void {
  const { findNode } = require("../handlers/node.handler");
  const { decideWritePolicy } = require("../routes/device-write-policy");
  const node = findNode(action.id);
  if (!node) {
    log(EVENT_TYPES.error, [`Timer ${timer.id}: device ${action.id} not found`]);
    return;
  }
  const channelRole = action.channel != null ? (node.channels ?? []).find((declared: { key: string }) => declared.key === action.channel)?.role : undefined;
  const { latch } = decideWritePolicy({ source: "voice", onBehalfOf: "user", nodeManual: node.manual, channelRole });
  const write: Promise<unknown> =
    action.channel != null ? node.setChannel(action.channel, action.value, "voice", latch) : node.manualTrigger(action.value, "voice", undefined, latch);
  write.catch(() => {});
  log(EVENT_TYPES.info, [`Timer ${timer.id} fired: ${node.name} ${action.channel ? action.channel + "=" : ""}${JSON.stringify(action.value)}`]);
}

/** A reminder for a person goes to the listen service (`POST /remind`, nlu/listen `engine.remind`): it says it at
 *  once in a free room and asks for attention first in a room that is talking. A reminder is never lost: when that
 *  service does not take it, the hub says it itself. */
function defaultRemind(text: string, zone: string, person: string): void {
  const axios = require("axios");
  axios
    .post(`${process.env.LISTEN_URL || "http://127.0.0.1:8144"}/remind`, { text, zone, person }, { timeout: 20000 })
    .then((response: { data?: { ok?: boolean } }) => { if (!response.data?.ok) defaultAnnounce(text, zone); })
    .catch(() => defaultAnnounce(text, zone));
}

function defaultAnnounce(text: string, zone?: string | null): void {
  // Lazy import: pulling the assistant singleton at module load would drag in play-sound.
  const { announcer } = require("../announce/announcer");
  announcer.say(text, true, zone ?? undefined).catch(() => {});
}
