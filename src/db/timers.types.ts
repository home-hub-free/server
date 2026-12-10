/** The shapes of the agenda table's rows and of what creates and edits them (see timers.repo.ts). */

export type TimerKind = "timer" | "reminder" | "event" | "stopwatch";

/** A device write the scheduler performs when the row fires — a deferred spoken command («apaga la luz de la
 *  cocina en diez minutos»). Executed through the same write policy as a live user command (bypasses + latches
 *  the manual lock; a `setting` channel is a setpoint). */
export interface TimerAction {
  id: string;
  value: unknown;
  channel?: string;
}

export type TimerStatus = "pending" | "fired" | "cancelled" | "running" | "stopped";

export interface TimerRow {
  id: string;
  kind: TimerKind;
  label: string | null;
  message: string | null;
  zone: string | null;
  /** Person-targeted reminder/event: their id or display name. The delivery zone is late-bound (resolved
   *  to wherever they are at fire time); null for a general/house-wide item. See PERCEPTION_TO_AGENT_PLAN §3.5. */
  for_person: string | null;
  /** ISO fire time (timer/reminder) or the START of the current occurrence (event). */
  fire_at: string | null;
  started_at: string;
  stopped_at: string | null;
  status: TimerStatus;
  created_at: string;
  // ── agenda columns (LOCAL_AGENDA) ──
  title: string | null;
  end_at: string | null;
  all_day: number; // SQLite boolean (0/1)
  recurrence: string | null;
  remind_min: number | null;
  /** Derived: when the scheduler announces this row (fire_at − remind_min for events; fire_at otherwise). */
  notify_at: string | null;
  notes: string | null;
  created_by: string | null;
  /** JSON-encoded TimerAction[]; null for a plain announcement. */
  action: string | null;
}

export interface CreateTimerInput {
  kind: TimerKind;
  label?: string | null;
  message?: string | null;
  zone?: string | null;
  /** Person-targeted: their id or display name (late-bound zone). Omit for house-wide. */
  forPerson?: string | null;
  /** ISO8601 fire time (timer/reminder) / start (event); required except for stopwatch. */
  fireAt?: string | null;
  title?: string | null;
  endAt?: string | null;
  allDay?: boolean;
  recurrence?: string | null;
  /** Minutes before `fireAt` to announce an event (null = silent). Ignored for timer/reminder (= 0). */
  remindMin?: number | null;
  notes?: string | null;
  createdBy?: string | null;
  /** Device writes performed at fire time (deferred command). */
  action?: TimerAction[] | null;
}

/** The editable subset for PATCH (agenda-routes). `null` clears a nullable field. */
export interface UpdateTimerInput {
  label?: string | null;
  message?: string | null;
  zone?: string | null;
  forPerson?: string | null;
  fireAt?: string | null;
  title?: string | null;
  endAt?: string | null;
  allDay?: boolean;
  recurrence?: string | null;
  remindMin?: number | null;
  notes?: string | null;
}
