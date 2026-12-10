import { randomUUID } from "crypto";
import { db } from "./connection";
import { parseRecurrence } from "../timers/recurrence";
import { computeNotifyAt } from "./timers-notify";
import type { CreateTimerInput, TimerAction, TimerRow, TimerStatus, UpdateTimerInput } from "./timers.types";

/**
 * Store for user-facing timers, reminders, calendar events and time-tracking ("stopwatch") entries —
 * the household's ONE agenda table (LOCAL_AGENDA: reminders and calendar entries fall under the same
 * umbrella, owned by the hub).
 *
 * Shapes share one table, discriminated by `kind`:
 *   - 'timer' / 'reminder' — a one-shot (or recurring) that the scheduler ANNOUNCES at `fire_at`
 *     (status: pending → fired, or → cancelled if dropped first).
 *   - 'event'              — a calendar entry: `title`, start = `fire_at`, `end_at`, `all_day`. The
 *     scheduler announces it `remind_min` minutes before the start (`notify_at`); NULL = silent.
 *   - 'stopwatch'          — an open-ended tracked activity; elapsed is `now - started_at`
 *     (status: running → stopped).
 * `recurrence` (see timers/recurrence.ts) makes a timer/reminder/event re-arm after firing: the
 * scheduler advances `fire_at`/`end_at`/`notify_at` to the next occurrence instead of marking fired.
 *
 * The repo keeps no clock of its own: `due()` is parameterised by `nowIso` and the scheduler owns
 * the tick. That keeps the firing logic unit-testable with a fake clock.
 */
/** Parse the row's JSON `action` column; [] when none / unparsable. */
export function actionsOf(row: { action?: string | null }): TimerAction[] {
  if (!row.action) return [];
  try {
    const parsed = JSON.parse(row.action);
    return Array.isArray(parsed) ? parsed.filter((action) => action && typeof action.id === "string") : [];
  } catch {
    return [];
  }
}

const insertStmt = db.prepare(
  `INSERT INTO timers (id, kind, label, message, zone, for_person, fire_at, status,
                       title, end_at, all_day, recurrence, remind_min, notify_at, notes, created_by, action)
   VALUES (@id, @kind, @label, @message, @zone, @for_person, @fire_at, @status,
           @title, @end_at, @all_day, @recurrence, @remind_min, @notify_at, @notes, @created_by, @action)`,
);
const getStmt = db.prepare("SELECT * FROM timers WHERE id = ?");
const dueStmt = db.prepare(
  `SELECT * FROM timers
     WHERE status = 'pending' AND notify_at IS NOT NULL AND notify_at <= ?
     ORDER BY notify_at`,
);
// The spoken "what timers do I have" list — events are agenda entries, not timers, so they stay out.
const activeTimersStmt = db.prepare(
  "SELECT * FROM timers WHERE status = 'pending' AND kind IN ('timer','reminder') ORDER BY fire_at",
);
const runningStmt = db.prepare(
  "SELECT * FROM timers WHERE status = 'running' ORDER BY started_at",
);
const runningByLabelStmt = db.prepare(
  "SELECT * FROM timers WHERE status = 'running' AND label = ? ORDER BY started_at DESC LIMIT 1",
);
// Every agenda row (events + reminders, any status but cancelled). Window filtering happens in
// recurrence expansion (timers/agenda.ts) — a recurring anchor from last year still produces this
// month's occurrences, so a SQL range on fire_at would be wrong.
const agendaRowsStmt = db.prepare(
  "SELECT * FROM timers WHERE kind IN ('event','reminder') AND status != 'cancelled' ORDER BY fire_at",
);
const setStatusStmt = db.prepare("UPDATE timers SET status = ? WHERE id = ?");
const stopStmt = db.prepare(
  "UPDATE timers SET status = 'stopped', stopped_at = ? WHERE id = ?",
);
const advanceStmt = db.prepare(
  "UPDATE timers SET fire_at = @fire_at, end_at = @end_at, notify_at = @notify_at, status = 'pending' WHERE id = @id",
);

/** Short, human-quotable id (the reader reads it from the timer list, then cancels by it). */
function newId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

export class TimersRepo {
  /** Create a timer/reminder/event (with fireAt) or a running stopwatch (kind 'stopwatch'). */
  create(input: CreateTimerInput): TimerRow {
    const id = newId();
    const status: TimerStatus = input.kind === "stopwatch" ? "running" : "pending";
    const fireAt = input.kind === "stopwatch" ? null : input.fireAt ?? null;
    const allDay = (input.kind === "event" || input.kind === "reminder") && !!input.allDay;   // a reminder with no hour is said when its person is seen
    const remindMin = input.kind === "event" ? input.remindMin ?? null : 0;
    insertStmt.run({
      id,
      kind: input.kind,
      label: input.label ?? null,
      message: input.message ?? null,
      zone: input.zone ?? null,
      for_person: input.forPerson ?? null,
      fire_at: fireAt,
      status,
      title: input.title ?? null,
      end_at: input.kind === "event" ? input.endAt ?? null : null,
      all_day: allDay ? 1 : 0,
      recurrence: parseRecurrence(input.recurrence) ? input.recurrence!.trim().toLowerCase() : null,
      remind_min: remindMin,
      notify_at: computeNotifyAt(input.kind, fireAt, remindMin, allDay),
      notes: input.notes ?? null,
      created_by: input.createdBy ?? null,
      action: input.action && input.action.length ? JSON.stringify(input.action) : null,
    });
    return this.get(id)!;
  }

  get(id: string): TimerRow | undefined {
    return getStmt.get(id) as TimerRow | undefined;
  }

  /** Patch an agenda row's editable fields (recomputing notify_at). A one-shot that already fired is
   *  re-armed when its new announce time is in the future (`nowIso`). Returns undefined when missing. */
  update(id: string, patch: UpdateTimerInput, nowIso: string): TimerRow | undefined {
    const row = this.get(id);
    if (!row || row.kind === "stopwatch") return undefined;
    const next = {
      label: patch.label !== undefined ? patch.label : row.label,
      message: patch.message !== undefined ? patch.message : row.message,
      zone: patch.zone !== undefined ? patch.zone : row.zone,
      for_person: patch.forPerson !== undefined ? patch.forPerson : row.for_person,
      fire_at: patch.fireAt !== undefined ? patch.fireAt : row.fire_at,
      title: patch.title !== undefined ? patch.title : row.title,
      end_at: patch.endAt !== undefined ? patch.endAt : row.end_at,
      all_day: patch.allDay !== undefined ? (patch.allDay ? 1 : 0) : row.all_day,
      recurrence:
        patch.recurrence !== undefined
          ? parseRecurrence(patch.recurrence) ? patch.recurrence!.trim().toLowerCase() : null
          : row.recurrence,
      remind_min: row.kind === "event" ? (patch.remindMin !== undefined ? patch.remindMin : row.remind_min) : 0,
      notes: patch.notes !== undefined ? patch.notes : row.notes,
    };
    const notifyAt = computeNotifyAt(row.kind, next.fire_at, next.remind_min, next.all_day === 1);
    let status = row.status;
    if (status === "fired" && notifyAt && notifyAt > nowIso) status = "pending";
    if (status === "pending" && row.kind === "event" && !notifyAt) status = "pending"; // silent events stay pending (they're agenda entries)
    db.prepare(
      `UPDATE timers SET label=@label, message=@message, zone=@zone, for_person=@for_person, fire_at=@fire_at,
         title=@title, end_at=@end_at, all_day=@all_day, recurrence=@recurrence, remind_min=@remind_min,
         notify_at=@notify_at, notes=@notes, status=@status WHERE id=@id`,
    ).run({ ...next, notify_at: notifyAt, status, id });
    return this.get(id);
  }

  /** Pending rows whose announce moment (notify_at) has arrived at `nowIso`. */
  due(nowIso: string): TimerRow[] {
    return dueStmt.all(nowIso) as TimerRow[];
  }

  /** Everything the user would consider an "active timer": pending timers/reminders + running stopwatches. */
  active(): TimerRow[] {
    return [...(activeTimersStmt.all() as TimerRow[]), ...(runningStmt.all() as TimerRow[])];
  }

  /** All agenda rows (events + reminders; pending or fired, never cancelled) for occurrence expansion. */
  agendaRows(): TimerRow[] {
    return agendaRowsStmt.all() as TimerRow[];
  }

  markFired(id: string): void {
    setStatusStmt.run("fired", id);
  }

  /** Re-arm a recurring row onto its next occurrence (status back to pending). */
  advance(id: string, fireAt: string, endAt: string | null): void {
    const row = this.get(id);
    if (!row) return;
    advanceStmt.run({
      id,
      fire_at: fireAt,
      end_at: endAt,
      notify_at: computeNotifyAt(row.kind, fireAt, row.remind_min, row.all_day === 1),
    });
  }

  /** Cancel a pending timer/reminder (no-op message). Returns the row if one was cancelled. */
  cancel(id: string): TimerRow | undefined {
    const row = this.get(id);
    if (!row || (row.status !== "pending" && row.status !== "running")) return undefined;
    setStatusStmt.run("cancelled", id);
    return this.get(id);
  }

  /** Remove an agenda entry whatever its status (a fired one-shot still shows in the past). */
  remove(id: string): TimerRow | undefined {
    const row = this.get(id);
    if (!row || row.kind === "stopwatch" || row.status === "cancelled") return undefined;
    setStatusStmt.run("cancelled", id);
    return this.get(id);
  }

  /** Find a running stopwatch by id or (newest) by label/activity. */
  findRunning(idOrLabel: string): TimerRow | undefined {
    const byId = this.get(idOrLabel);
    if (byId && byId.status === "running") return byId;
    return runningByLabelStmt.get(idOrLabel) as TimerRow | undefined;
  }

  /** Stop a running stopwatch and return it (with stopped_at set). */
  stop(id: string, nowIso: string): TimerRow | undefined {
    const row = this.get(id);
    if (!row || row.status !== "running") return undefined;
    stopStmt.run(nowIso, id);
    return this.get(id);
  }
}

/**
 * Parse a stored timestamp to epoch ms. SQLite's `datetime('now')` yields
 * "YYYY-MM-DD HH:MM:SS" (UTC, no zone), which Date.parse would misread as LOCAL time — so we
 * normalise that form to UTC ISO. Values we wrote ourselves are already ISO-with-Z and pass through.
 */
function parseStoredTime(stored: string): number {
  const sqlForm = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stored);
  return Date.parse(sqlForm ? stored.replace(" ", "T") + "Z" : stored);
}

/** Elapsed seconds for a stopwatch row, measured to `nowIso` (or its stopped_at). */
export function elapsedSeconds(row: TimerRow, nowIso: string): number {
  const end = row.stopped_at ?? nowIso;
  return Math.max(0, Math.round((parseStoredTime(end) - parseStoredTime(row.started_at)) / 1000));
}
