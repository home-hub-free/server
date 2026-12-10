import { db } from "./connection";
import type { PatternRow } from "./patterns.repo";

/**
 * Whether something already does what a pattern shows (docs/plans/PATTERNS.md, «handled»), worked out on read:
 *  - device: an enabled effect triggered by time within the window ± 30 min with an arm that sets that node and channel
 *    to the same on/off, or a pending recurring calendar row whose `action` sets that node the same way at such a time.
 *    A sensor rule does not count: the person still does it by hand.
 *  - room: an enabled effect triggered by a sensor in that zone.
 *  - person seen by the cameras: a pending recurring calendar row for that person at such a time.
 *  - talk: never (meaning is not matched in the hub).
 * Times are local to the hub, which runs in the house's timezone.
 */
export type Handled = { by: "rule" | "calendar"; id: number | string } | null;

const MARGIN_MIN = 30;

const timeEffectsStmt = db.prepare("SELECT id, trigger_at FROM effects WHERE enabled = 1 AND trigger_source = 'time' AND trigger_at IS NOT NULL");
const armsStmt = db.prepare("SELECT set_node, set_channel, set_value FROM effect_arms WHERE effect_id = ?");
const zoneEffectsStmt = db.prepare(
  `SELECT e.id FROM effects e JOIN nodes n ON n.id = e.trigger_node
   WHERE e.enabled = 1 AND e.trigger_source = 'sensor' AND n.zone = ? ORDER BY e.id LIMIT 1`,
);
const calendarStmt = db.prepare("SELECT id, fire_at, for_person, action FROM timers WHERE status = 'pending' AND recurrence IS NOT NULL AND fire_at IS NOT NULL");

/** Minutes after midnight of a local `HH:MM`, or null when it is not one. */
function minutes(hhmm: string | null | undefined): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ""));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** True when a time of day is within the pattern's window, widened by the margin (the window may wrap midnight). */
function inWindow(at: number | null, from: number, to: number): boolean {
  if (at === null) return false;
  const lo = from - MARGIN_MIN;
  const span = ((to - from + 1440) % 1440) + 2 * MARGIN_MIN;
  if (span >= 1440) return true;
  return (((at - lo) % 1440) + 1440) % 1440 <= span;
}

const isOn = (value: unknown): boolean => (typeof value === "number" ? value > 0 : !!value);

function parse(json: string | null): any {
  if (json === null || json === undefined) return null;
  try { return JSON.parse(json); } catch { return null; }
}

function localMinutes(iso: string): number | null {
  const date = new Date(iso);
  return Number.isNaN(+date) ? null : date.getHours() * 60 + date.getMinutes();
}

export function handledOf(pattern: PatternRow, personNames: string[] = []): Handled {
  const from = minutes(pattern.from);
  const to = minutes(pattern.to);
  if (pattern.kind === "room") {
    if (!pattern.zone) return null;
    const effect = zoneEffectsStmt.get(pattern.zone) as { id: number } | undefined;
    return effect ? { by: "rule", id: effect.id } : null;
  }
  if (from === null || to === null) return null;

  if (pattern.kind === "device" && pattern.node && pattern.channel) {
    const want = isOn(pattern.value);
    for (const effect of timeEffectsStmt.all() as { id: number; trigger_at: string }[]) {
      if (!inWindow(minutes(effect.trigger_at), from, to)) continue;
      const arms = armsStmt.all(effect.id) as { set_node: string; set_channel: string; set_value: string }[];
      if (arms.some((arm) => arm.set_node === pattern.node && arm.set_channel === pattern.channel && isOn(parse(arm.set_value)) === want)) return { by: "rule", id: effect.id };
    }
    for (const entry of calendarStmt.all() as { id: string; fire_at: string; action: string | null }[]) {
      if (!inWindow(localMinutes(entry.fire_at), from, to)) continue;
      const action = parse(entry.action);
      if (Array.isArray(action) && action.some((change) => change && String(change.id) === pattern.node && (change.channel === undefined || change.channel === null || change.channel === pattern.channel) && isOn(change.value) === want)) return { by: "calendar", id: entry.id };
    }
    return null;
  }

  if (pattern.kind === "person" && pattern.source === "cameras" && pattern.person) {
    const who = [pattern.person, ...personNames].map((name) => name.toLowerCase());
    for (const entry of calendarStmt.all() as { id: string; fire_at: string; for_person: string | null }[]) {
      if (entry.for_person && who.includes(entry.for_person.toLowerCase()) && inWindow(localMinutes(entry.fire_at), from, to)) return { by: "calendar", id: entry.id };
    }
  }
  return null;
}
