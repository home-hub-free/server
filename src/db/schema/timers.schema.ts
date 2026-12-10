/** Countdowns, reminders, calendar entries and stopwatches. */
export const TIMERS_SCHEMA = `
    -- User-facing timers, reminders and time-tracking ("stopwatch") entries. The hub
    -- owns these because it is the always-on control plane: the reader is event-driven
    -- (no internal cron), so a timer that fires minutes later must be driven by something
    -- that is always running. The scheduler tick (src/timers/scheduler.ts) announces a
    -- due timer/reminder through the hub's announce sink.
    --   kind 'timer'/'reminder' → one-shot at fire_at, status pending → fired|cancelled
    --   kind 'event'            → a calendar entry (LOCAL_AGENDA); announced remind_min before fire_at
    --   kind 'stopwatch'        → open-ended, status running → stopped (elapsed from started_at)
    CREATE TABLE IF NOT EXISTS timers (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL,            -- 'timer' | 'reminder' | 'stopwatch'
      label       TEXT,                     -- activity / human label (stopwatch + optional for timers)
      message     TEXT,                     -- spoken line announced when a timer/reminder fires
      zone        TEXT,                     -- optional zone (routing / context)
      for_person  TEXT,                     -- person-targeted reminder: their id or name; zone is late-bound
      fire_at     TEXT,                     -- ISO8601 fire time (timer/reminder) / START of the current occurrence (event); NULL for stopwatch
      -- LOCAL_AGENDA: the agenda columns. An 'event' is a calendar entry (title, start=fire_at, end_at,
      -- all_day) that the scheduler ANNOUNCES remind_min minutes before its start (NULL = silent);
      -- a 'reminder' keeps using message/fire_at. recurrence ('daily'|'weekdays'|'weekly[:d,d]'|
      -- 'monthly'|'yearly') makes the row re-arm itself after firing (fire_at advances to the next
      -- occurrence). notify_at is the derived moment the scheduler watches (fire_at - remind_min).
      title       TEXT,
      end_at      TEXT,
      all_day     INTEGER NOT NULL DEFAULT 0,
      recurrence  TEXT,
      remind_min  INTEGER,
      notify_at   TEXT,
      notes       TEXT,
      created_by  TEXT,
      action      TEXT,                     -- JSON [{id, value, channel?}]: device writes executed when the row fires (deferred commands)
      started_at  TEXT NOT NULL DEFAULT (datetime('now')),  -- creation / stopwatch start
      stopped_at  TEXT,                     -- stopwatch stop time
      status      TEXT NOT NULL DEFAULT 'pending', -- pending | fired | cancelled | running | stopped
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_timers_status ON timers(status);
    CREATE INDEX IF NOT EXISTS idx_timers_fire   ON timers(fire_at);
    CREATE INDEX IF NOT EXISTS idx_timers_notify ON timers(status, notify_at);
`;
