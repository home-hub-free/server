import { db } from "./connection";
import type { PatternRow } from "./patterns.repo";

/**
 * Whether something already does what a pattern shows (docs/plans/PATTERNS.md, «handled»), worked out on read:
 *  - device: an enabled effect triggered by time within the window ± 30 min with an arm that sets that node and channel
 *    to the same on/off, or a pending recurring calendar row whose `action` sets that node the same way at such a time.
 *    A sensor rule does not count: the person still does it by hand.
 *  - room: an enabled effect triggered by a sensor in that zone.
 *  - person seen by the cameras, or beginning an activity in a room (a stay): a pending recurring calendar row for
 *    that person at such a time.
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
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** True when a time of day is within the pattern's window, widened by the margin (the window may wrap midnight). */
function inWindow(at: number | null, from: number, to: number): boolean {
  if (at === null) return false;
  const lo = from - MARGIN_MIN;
  const span = ((to - from + 1440) % 1440) + 2 * MARGIN_MIN;
  if (span >= 1440) return true;
  return (((at - lo) % 1440) + 1440) % 1440 <= span;
}

const isOn = (v: unknown): boolean => (typeof v === "number" ? v > 0 : !!v);

function parse(json: string | null): any {
  if (json === null || json === undefined) return null;
  try { return JSON.parse(json); } catch { return null; }
}

function localMinutes(iso: string): number | null {
  const d = new Date(iso);
  return Number.isNaN(+d) ? null : d.getHours() * 60 + d.getMinutes();
}

export function handledOf(p: PatternRow, personNames: string[] = []): Handled {
  const from = minutes(p.from);
  const to = minutes(p.to);
  if (p.kind === "room") {
    if (!p.zone) return null;
    const e = zoneEffectsStmt.get(p.zone) as { id: number } | undefined;
    return e ? { by: "rule", id: e.id } : null;
  }
  if (from === null || to === null) return null;

  if (p.kind === "device" && p.node && p.channel) {
    const want = isOn(p.value);
    for (const e of timeEffectsStmt.all() as { id: number; trigger_at: string }[]) {
      if (!inWindow(minutes(e.trigger_at), from, to)) continue;
      const arms = armsStmt.all(e.id) as { set_node: string; set_channel: string; set_value: string }[];
      if (arms.some((a) => a.set_node === p.node && a.set_channel === p.channel && isOn(parse(a.set_value)) === want)) return { by: "rule", id: e.id };
    }
    for (const t of calendarStmt.all() as { id: string; fire_at: string; action: string | null }[]) {
      if (!inWindow(localMinutes(t.fire_at), from, to)) continue;
      const action = parse(t.action);
      if (Array.isArray(action) && action.some((a) => a && String(a.id) === p.node && (a.channel === undefined || a.channel === null || a.channel === p.channel) && isOn(a.value) === want)) return { by: "calendar", id: t.id };
    }
    return null;
  }

  // a member seen coming into a room, or beginning an activity in it (a stay): a calendar row for them at that hour
  if (p.kind === "person" && (p.source === "cameras" || p.source === "stays") && p.person) {
    const who = [p.person, ...personNames].map((s) => s.toLowerCase());
    for (const t of calendarStmt.all() as { id: string; fire_at: string; for_person: string | null }[]) {
      if (t.for_person && who.includes(t.for_person.toLowerCase()) && inWindow(localMinutes(t.fire_at), from, to)) return { by: "calendar", id: t.id };
    }
  }
  return null;
}
